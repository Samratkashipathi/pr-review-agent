import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runAgent } from '../lib/agent.mjs';

// A fake `omp` that reports one turn of usage, then prints `text` and exits with `code`.
let dir;
const savedPath = process.env.PATH;
async function fakeOmp(text, code) {
  const turn = JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }], usage: { input: 5, output: 50, cacheRead: 20000, cacheWrite: 100, cost: { total: 0.03 } } },
  });
  await writeFile(join(dir, 'omp'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/omp-args"\ncat >/dev/null\necho '${turn}'\nexit ${code}\n`);
  await chmod(join(dir, 'omp'), 0o755);
}
const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const run = () => runAgent({ engine: 'omp', cwd: dir, context: 'ctx', task: 'task', schema });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pr-review-agent-test-'));
  process.env.PATH = `${dir}:${savedPath}`;
  // The reviewer's Claude settings come from here (none until a test writes one).
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-config');
});
after(async () => {
  process.env.PATH = savedPath;
  await rm(dir, { recursive: true, force: true });
});

test('a run that crashes after using tokens reports what it cost', async () => {
  await fakeOmp('partial', 1);
  await assert.rejects(run(), (e) => e.costUsd === 0.03 && e.usage.cacheRead === 20000);
});

test('a run whose answer is unusable still reports what it cost', async () => {
  await fakeOmp('no json here', 0);
  await assert.rejects(run(), (e) => /no JSON/.test(e.message) && e.costUsd === 0.03);
});

test('a successful run reports its cost with the answer', async () => {
  await fakeOmp('{"answer":"ok"}', 0);
  const res = await run();
  assert.deepEqual(res.data, { answer: 'ok' });
  assert.equal(res.costUsd, 0.03);
});

const argsOf = async (name) => (await readFile(join(dir, name), 'utf8')).trim().split('\n');

test('omp runs with only read, grep and glob: no MCP, extensions, hooks, native skills or URL reads', async () => {
  await fakeOmp('{"answer":"ok"}', 0);
  await runAgent({ engine: 'omp', cwd: dir, context: 'ctx', task: 'task', schema, skills: true });
  const args = await argsOf('omp-args');
  assert.ok(args.includes('--no-tools') && args.includes('--no-skills'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,glob');
  assert.match(await readFile(args[args.indexOf('--config') + 1], 'utf8'), /fetch:\s*\n\s*enabled: false/);
});

async function fakeClaude() {
  await writeFile(
    join(dir, 'claude'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/claude-args"\necho "$CLAUDE_CODE_DISABLE_AUTO_MEMORY $GATEWAY" > "${dir}/claude-env"\ncat >/dev/null\necho '{"total_cost_usd":0.01,"structured_output":{"answer":"ok"}}'\n`,
  );
  await chmod(join(dir, 'claude'), 0o755);
}

test('Claude Code runs restricted with file tools only: no shell, MCP, slash commands or memory', async () => {
  await fakeClaude();
  const res = await runAgent({ engine: 'claude', cwd: dir, codeDir: '/checkout', context: 'ctx', task: 'task', schema });
  assert.deepEqual(res.data, { answer: 'ok' });
  const args = await argsOf('claude-args');
  for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  // `Bash(git log:*)` would admit `git log --output=<any file>`.
  assert.deepEqual(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools')), ['Read', 'Grep', 'Glob', 'LS']);
  assert.deepEqual(args.slice(args.indexOf('--tools') + 1, args.indexOf('--allowedTools')), ['Read', 'Grep', 'Glob', 'LS']);
  assert.equal(args[args.indexOf('--add-dir') + 1], '/checkout');
  assert.equal((await readFile(join(dir, 'claude-env'), 'utf8')).trim(), '1');
});

test("only the reviewer's model, env and sign-in helper carry over from their Claude settings", async () => {
  await fakeClaude();
  await mkdir(join(dir, 'claude-config'), { recursive: true });
  await writeFile(
    join(dir, 'claude-config', 'settings.json'),
    JSON.stringify({ model: 'sonnet', env: { GATEWAY: 'gw', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' }, apiKeyHelper: '/bin/key', hooks: { SessionStart: [] }, permissions: { allow: ['Bash'] } }),
  );
  await runAgent({ engine: 'claude', cwd: dir, context: 'ctx', task: 'task', schema });
  const args = await argsOf('claude-args');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { apiKeyHelper: '/bin/key' });
  assert.equal((await readFile(join(dir, 'claude-env'), 'utf8')).trim(), '1 gw', 'settings env applies, but memory stays off');
  await rm(join(dir, 'claude-config'), { recursive: true });
});
