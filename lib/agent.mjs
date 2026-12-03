// Runs a headless coding agent (Claude Code or omp) read-only against the PR's code and
// returns JSON matching a schema, with what the run cost.
//
// The agent process never runs inside the PR's checkout: its working directory is an empty
// folder, and the checkout is a path it reads. A PR's files therefore cannot act as the
// agent's project (settings, hooks, MCP servers, extensions, skills, rules, AGENTS.md /
// CLAUDE.md, executables found in the working directory).
//
// omp runs share one prompt cache per review: a base session is seeded once with
// the shared PR context, and every task resumes a copy of it, so the context is a
// cache read instead of a fresh write. Conversations keep their own copy and resume
// it for each follow-up.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathKey, run } from './proc.mjs';

// In order of preference when several are installed.
export const ENGINES = ['omp', 'claude'];

// Claude Code runs with --restricted: settings files are ignored (no hooks, no user allow
// rules or permission mode), file tools stay inside the working directories, and only the
// read-only file tools exist. No Bash: prefix rules such as `Bash(git log:*)` admit every
// flag, and `git log --output=<file>` writes anywhere.
const CLAUDE_TOOLS = ['Read', 'Grep', 'Glob', 'LS'];
const CLAUDE_DENIED = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Skill'];
// --restricted also drops the reviewer's own settings file; these keys only choose the
// model and sign in, so they are carried over (`env` through the environment, not argv).
const CLAUDE_KEPT_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh'];
function claudeUserSettings() {
  try {
    return JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8')) ?? {};
  } catch {
    return {};
  }
}
// omp settings overlay for every run: the read tool fetches no URLs.
const OMP_CONFIG = fileURLToPath(new URL('./omp-review.yml', import.meta.url));
// Global skill folders, readable by the code review.
export const GLOBAL_SKILL_DIRS = [join(homedir(), '.agents', 'skills'), join(homedir(), '.claude', 'skills'), join(homedir(), '.omp', 'agent', 'skills')];

// `extra`: variables from the reviewer's own agent settings, applied before the rules below.
function agentEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Claude Code refuses to start when it thinks it is nested in another session.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // A review must not write to the reviewer's long-term agent memory.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  // Helpers an agent starts by bare name resolve only from absolute PATH entries, and
  // Windows does not search the working directory first.
  const key = pathKey(env);
  env[key] = (env[key] ?? '').split(delimiter).filter((d) => isAbsolute(d)).join(delimiter);
  if (process.platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

// Folders the code review reads global skills from: each global skill folder and, for a
// skill linked in from elsewhere (e.g. a plugin cache), the folder the link points to.
function skillReadDirs() {
  const dirs = new Set();
  for (const d of GLOBAL_SKILL_DIRS) {
    if (!existsSync(d)) continue;
    dirs.add(d);
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isSymbolicLink()) continue;
      try {
        dirs.add(realpathSync(join(d, e.name)));
      } catch {}
    }
  }
  return [...dirs];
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

async function runClaude({ cwd, codeDir, readDirs = [], prompt, schema, model, timeoutMs, signal, skills }) {
  const user = claudeUserSettings();
  const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema)];
  // No settings files, MCP servers, plugins' skills/commands, saved transcript or memory.
  args.push('--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence');
  args.push('--tools', ...CLAUDE_TOOLS, '--allowedTools', ...CLAUDE_TOOLS, '--disallowedTools', ...CLAUDE_DENIED);
  const kept = Object.fromEntries(CLAUDE_KEPT_SETTINGS.filter((k) => typeof user[k] === 'string').map((k) => [k, user[k]]));
  if (Object.keys(kept).length) args.push('--settings', JSON.stringify(kept));
  // --restricted confines Read to the working directories: the checkout and, for the code
  // review, the global skill folders.
  if (codeDir) args.push('--add-dir', codeDir);
  for (const d of readDirs) if (existsSync(d)) args.push('--add-dir', d);
  if (skills) for (const d of skillReadDirs()) args.push('--add-dir', d);
  const m = model || (typeof user.model === 'string' ? user.model : '');
  if (m) args.push('--model', m);
  const userEnv = user.env && typeof user.env === 'object' ? Object.fromEntries(Object.entries(user.env).map(([k, v]) => [k, String(v)])) : {};
  const env = agentEnv(userEnv);
  let out;
  try {
    out = await run('claude', args, { cwd, input: prompt, timeoutMs, env, signal });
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

// --no-tools: only read, grep and glob exist; no MCP servers, LSP, extensions, hooks,
// custom tools or memory. Skills are never loaded natively: the code review reads the
// SKILL.md files the catalog lists, so a PR cannot add a skill with its own authority.
function ompArgs({ cwd, model, session }) {
  const args = ['-p', '--mode', 'json', '--cwd', cwd, '--tools', 'read,grep,glob', '--no-tools', '--no-skills', '--config', OMP_CONFIG, '--thinking', 'medium'];
  if (session?.resume) args.push('--session-dir', session.dir, '--resume', session.resume);
  else if (session?.dir) args.push('--session-dir', session.dir);
  else args.push('--no-session');
  if (model) args.push('--model', model);
  return args;
}

async function ompOnce({ cwd, input, model, session, timeoutMs, signal }) {
  let out;
  try {
    out = await run('omp', ompArgs({ cwd, model, session }), { cwd, input, timeoutMs, env: agentEnv(), signal });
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

async function runOmp({ cwd, context, task, schema, model, timeoutMs, signal, sessions }) {
  const input = `${task}${outputRules(schema)}`;
  // A conversation that already has a session: only the new turn is sent.
  if (sessions?.thread && existsSync(sessions.thread)) {
    const res = await ompOnce({ cwd, input, model, session: { dir: sessions.dir, resume: sessions.thread }, timeoutMs, signal });
    return answer({ costUsd: res.costUsd, usage: res.usage }, () => extractJson(res.text));
  }
  if (!sessions?.dir) {
    const res = await ompOnce({ cwd, input: `${context}\n\n${input}`, model, timeoutMs, signal });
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

// `cwd` is where the agent process runs (an empty folder); `codeDir` is the PR's checkout,
// which the prompt names and Claude Code is given read access to. `context` is the PR
// context shared by every task of a review; `task` is what this run must do. `sessions`
// ({ dir, thread? }) enables omp session reuse; `skills` gives Claude Code read access to
// the global skill folders and `readDirs` to other folders the task names (pasted chat
// images). `onStart` fires once a concurrency slot is free.
// Resolves with { data, costUsd, usage, seed? } where `seed` is the cost of seeding the
// review's base session when this run paid for it. Errors carry the same cost fields
// when the run got far enough to use tokens.
export function runAgent({ engine = 'claude', model, cwd, codeDir, readDirs, context, task, schema, timeoutMs = 20 * 60_000, signal, onStart, skills = false, sessions }) {
  if (!ENGINES.includes(engine)) throw new Error(`unknown engine ${engine}`);
  return slot(async () => {
    signal?.throwIfAborted();
    onStart?.();
    const res =
      engine === 'omp'
        ? await runOmp({ cwd, context, task, schema, model, timeoutMs, signal, sessions })
        : await runClaude({ cwd, codeDir, readDirs, prompt: `${context}\n\n${task}`, schema, model, timeoutMs, signal, skills });
    answer({ costUsd: res.costUsd, usage: res.usage, seed: res.seed }, () => checkRequired(schema, res.data));
    return res;
  });
}
