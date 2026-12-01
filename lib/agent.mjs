// Runs a headless coding agent (Claude Code or omp) read-only inside the PR
// workspace and returns JSON matching a schema, with what the run cost.
//
// omp runs share one prompt cache per review: a base session is seeded once with
// the shared PR context, and every task resumes a copy of it, so the context is a
// cache read instead of a fresh write. Conversations keep their own copy and resume
// it for each follow-up.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { run } from './proc.mjs';

// In order of preference when several are installed.
export const ENGINES = ['omp', 'claude'];

const CLAUDE_ALLOWED = [
  'Read', 'Grep', 'Glob', 'LS',
  'Bash(git show:*)', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git grep:*)', 'Bash(git blame:*)',
];
const CLAUDE_DENIED = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'];
// Global skill folders, readable by the code review.
export const GLOBAL_SKILL_DIRS = [join(homedir(), '.agents', 'skills'), join(homedir(), '.claude', 'skills'), join(homedir(), '.omp', 'agent', 'skills')];

function agentEnv() {
  const env = { ...process.env };
  // Claude Code refuses to start when it thinks it is nested in another session.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

// Pulls the last JSON object out of free-form agent output.
export function extractJson(text) {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fences[i][1]);
    } catch {}
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
  throw new Error(`agent returned no JSON:\n${text.slice(-800)}`);
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// Final answer, summed token usage and cost of an `omp --mode json` event stream.
export function parseOmpStream(stdout) {
  const usage = emptyUsage();
  let costUsd = 0;
  let text = '';
  let sessionId = null;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'session') sessionId = ev.id;
    if (ev.type !== 'message_end' || ev.message?.role !== 'assistant') continue;
    const u = ev.message.usage ?? {};
    for (const k of Object.keys(usage)) usage[k] += u[k] ?? 0;
    costUsd += u.cost?.total ?? 0;
    const t = (ev.message.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (t.trim()) text = t;
  }
  return { text, usage, costUsd, sessionId };
}

const outputRules = (schema) =>
  `\n\n# Output\nReply with ONLY one JSON object (no prose, no code fence) that validates against this JSON Schema:\n${JSON.stringify(schema)}\n`;

const claudeCost = (r) => {
  const u = r.usage ?? {};
  return {
    costUsd: r.total_cost_usd ?? 0,
    usage: {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    },
  };
};

// The answer of a finished run. When it cannot be used, the error still carries what the
// run cost (and `extra`, e.g. a seeding cost), so failed runs are counted too.
function answer(cost, parse, extra = {}) {
  try {
    return { data: parse(), ...cost, ...extra };
  } catch (e) {
    throw Object.assign(e, cost, extra);
  }
}

async function runClaude({ cwd, prompt, schema, model, timeoutMs, signal, skills }) {
  const allowed = skills ? [...CLAUDE_ALLOWED, 'Skill'] : CLAUDE_ALLOWED;
  const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema)];
  args.push('--allowedTools', ...allowed, '--disallowedTools', ...CLAUDE_DENIED);
  if (skills) for (const d of GLOBAL_SKILL_DIRS) if (existsSync(d)) args.push('--add-dir', d);
  if (model) args.push('--model', model);
  let out;
  try {
    out = await run('claude', args, { cwd, input: prompt, timeoutMs, env: agentEnv(), signal });
  } catch (e) {
    try {
      const r = JSON.parse(e.stdout);
      if (typeof r.total_cost_usd === 'number') Object.assign(e, claudeCost(r));
    } catch {}
    throw e;
  }
  const res = JSON.parse(out);
  const cost = claudeCost(res);
  if (res.is_error) throw Object.assign(new Error(`claude: ${res.result || res.subtype}`), cost);
  return answer(cost, () => res.structured_output ?? extractJson(res.result ?? ''));
}

function ompArgs({ cwd, model, skills, session }) {
  const args = ['-p', '--mode', 'json', '--cwd', cwd, '--tools', 'read,grep,glob', '--thinking', 'medium'];
  // Explanations do not need skills, and skill-loading detours cost tokens; the review needs them.
  if (!skills) args.push('--no-skills');
  if (session?.resume) args.push('--session-dir', session.dir, '--resume', session.resume);
  else if (session?.dir) args.push('--session-dir', session.dir);
  else args.push('--no-session');
  if (model) args.push('--model', model);
  return args;
}

async function ompOnce({ cwd, input, model, skills, session, timeoutMs, signal }) {
  let out;
  try {
    out = await run('omp', ompArgs({ cwd, model, skills, session }), { cwd, input, timeoutMs, env: agentEnv(), signal });
  } catch (e) {
    // A run that failed, timed out or was stopped still reports what it used before that.
    if (e.stdout) {
      const p = parseOmpStream(e.stdout);
      if (p.costUsd) Object.assign(e, { costUsd: p.costUsd, usage: p.usage });
    }
    throw e;
  }
  return parseOmpStream(out);
}

// Copies a session under a new session id. omp leases sessions by id: a second process
// resuming the same id moves to a new continuation file, which would lose a
// conversation's turns and leave stray files.
async function forkSession(from, to) {
  const text = await readFile(from, 'utf8');
  await writeFile(to, text.replace(/^(\{"type":"session",[^\n]*?"id":")[^"]+/m, `$1${randomUUID()}`));
}

// One seeding per base file at a time; concurrent tasks wait for the same seed.
const seeding = new Map();

// The review's base session for this context, seeded on first use. Returns its path
// and the seeding cost when this call paid for it.
async function baseSession({ dir, cwd, context, model, timeoutMs, signal }) {
  const hash = createHash('sha1').update(`${model ?? ''}\n${cwd}\n${context}`).digest('hex').slice(0, 16);
  const file = join(dir, `base-${hash}.jsonl`);
  if (existsSync(file)) return { file, seed: null };
  if (!seeding.has(file)) {
    seeding.set(
      file,
      (async () => {
        await mkdir(dir, { recursive: true });
        const res = await ompOnce({
          cwd,
          input: `${context}\n\nThe review tasks that follow all refer to the pull request above. Reply with only: OK`,
          model,
          session: { dir },
          timeoutMs,
          signal,
        });
        // omp also leaves a hidden `.<name>.jsonl.lock.os` file; take the session itself.
        const created = (await readdir(dir)).find((n) => res.sessionId && n.endsWith('.jsonl') && !n.startsWith('.') && n.includes(res.sessionId));
        if (!created) throw new Error('omp did not write the base session file');
        await rename(join(dir, created), file);
        await rm(join(dir, `.${created}.lock.os`), { force: true });
        return { usage: res.usage, costUsd: res.costUsd };
      })().finally(() => seeding.delete(file)),
    );
    return { file, seed: await seeding.get(file) };
  }
  await seeding.get(file);
  return { file, seed: null };
}

async function runOmp({ cwd, context, task, schema, model, timeoutMs, signal, skills, sessions }) {
  const input = `${task}${outputRules(schema)}`;
  // A conversation that already has a session: only the new turn is sent.
  if (sessions?.thread && existsSync(sessions.thread)) {
    const res = await ompOnce({ cwd, input, model, skills, session: { dir: sessions.dir, resume: sessions.thread }, timeoutMs, signal });
    return answer({ costUsd: res.costUsd, usage: res.usage }, () => extractJson(res.text));
  }
  if (!sessions?.dir || skills) {
    const res = await ompOnce({ cwd, input: `${context}\n\n${input}`, model, skills, timeoutMs, signal });
    return answer({ costUsd: res.costUsd, usage: res.usage }, () => extractJson(res.text));
  }
  const base = await baseSession({ dir: sessions.dir, cwd, context, model, timeoutMs, signal });
  const copy = sessions.thread ?? join(sessions.dir, `task-${randomUUID()}.jsonl`);
  await forkSession(base.file, copy);
  let kept = false;
  try {
    const res = await ompOnce({ cwd, input, model, session: { dir: sessions.dir, resume: copy }, timeoutMs, signal });
    const out = answer({ costUsd: res.costUsd, usage: res.usage }, () => extractJson(res.text), { seed: base.seed });
    kept = !!sessions.thread;
    return out;
  } catch (e) {
    e.seed ??= base.seed;
    throw e;
  } finally {
    // Task copies are throwaway; a conversation keeps its copy once its first turn succeeded.
    if (!kept) await Promise.all([rm(copy, { force: true }), rm(join(dirname(copy), `.${basename(copy)}.lock.os`), { force: true })]);
  }
}

function checkRequired(schema, data) {
  const missing = (schema.required ?? []).filter((k) => data?.[k] === undefined);
  if (missing.length) throw new Error(`agent output missing fields: ${missing.join(', ')}`);
}

// Bounded concurrency so a big review does not fork a dozen agents at once.
let active = 0;
const waiting = [];
const LIMIT = Number(process.env.PR_REVIEW_CONCURRENCY || 3);

async function slot(fn) {
  if (active >= LIMIT) await new Promise((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

// `context` is the PR context shared by every task of a review; `task` is what this run
// must do. `sessions` ({ dir, thread? }) enables omp session reuse; `skills` lets the
// agent load skills. `onStart` fires once a concurrency slot is free.
// Resolves with { data, costUsd, usage, seed? } where `seed` is the cost of seeding the
// review's base session when this run paid for it. Errors carry the same cost fields
// when the run got far enough to use tokens.
export function runAgent({ engine = 'claude', model, cwd, context, task, schema, timeoutMs = 20 * 60_000, signal, onStart, skills = false, sessions }) {
  if (!ENGINES.includes(engine)) throw new Error(`unknown engine ${engine}`);
  return slot(async () => {
    signal?.throwIfAborted();
    onStart?.();
    const res =
      engine === 'omp'
        ? await runOmp({ cwd, context, task, schema, model, timeoutMs, signal, skills, sessions })
        : await runClaude({ cwd, prompt: `${context}\n\n${task}`, schema, model, timeoutMs, signal, skills });
    answer({ costUsd: res.costUsd, usage: res.usage, seed: res.seed }, () => checkRequired(schema, res.data));
    return res;
  });
}
