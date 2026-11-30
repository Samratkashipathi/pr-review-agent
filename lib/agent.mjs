// Runs a headless coding agent (Claude Code or omp) read-only inside the PR
// workspace and returns JSON matching a schema.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './proc.mjs';

export const ENGINES = ['claude', 'omp'];

const CLAUDE_ALLOWED = [
  'Read', 'Grep', 'Glob', 'LS',
  'Bash(git show:*)', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git grep:*)', 'Bash(git blame:*)',
];
const CLAUDE_DENIED = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'];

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

async function runClaude({ cwd, prompt, schema, model, timeoutMs, signal }) {
  const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema)];
  args.push('--allowedTools', ...CLAUDE_ALLOWED, '--disallowedTools', ...CLAUDE_DENIED);
  if (model) args.push('--model', model);
  const out = await run('claude', args, { cwd, input: prompt, timeoutMs, env: agentEnv(), signal });
  const res = JSON.parse(out);
  if (res.is_error) throw new Error(`claude: ${res.result || res.subtype}`);
  return { data: res.structured_output ?? extractJson(res.result ?? ''), costUsd: res.total_cost_usd ?? null };
}

async function runOmp({ cwd, prompt, schema, model, timeoutMs, signal }) {
  const dir = await mkdtemp(join(tmpdir(), 'pr-review-'));
  try {
    const file = join(dir, 'prompt.md');
    await writeFile(
      file,
      `${prompt}\n\n# Output\nReply with ONLY one JSON object (no prose, no code fence) that validates against this JSON Schema:\n${JSON.stringify(schema)}\n`,
    );
    const args = ['-p', '--no-session', '--cwd', cwd, '--tools', 'read,grep,glob', '--thinking', 'medium'];
    if (model) args.push('--model', model);
    args.push(`@${file}`);
    const out = await run('omp', args, { cwd, timeoutMs, env: agentEnv(), signal });
    return { data: extractJson(out), costUsd: null };
  } finally {
    await rm(dir, { recursive: true, force: true });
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

// `onStart` fires once a concurrency slot is free and the agent process is about to spawn.
export function runAgent({ engine = 'claude', model, cwd, prompt, schema, timeoutMs = 20 * 60_000, signal, onStart }) {
  if (!ENGINES.includes(engine)) throw new Error(`unknown engine ${engine}`);
  return slot(async () => {
    signal?.throwIfAborted();
    onStart?.();
    const res = await (engine === 'omp' ? runOmp : runClaude)({ cwd, prompt, schema, model, timeoutMs, signal });
    checkRequired(schema, res.data);
    return res;
  });
}
