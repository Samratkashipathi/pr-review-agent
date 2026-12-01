import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  await writeFile(join(dir, 'omp'), `#!/bin/sh\ncat >/dev/null\necho '${turn}'\nexit ${code}\n`);
  await chmod(join(dir, 'omp'), 0o755);
}
const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const run = () => runAgent({ engine: 'omp', cwd: dir, context: 'ctx', task: 'task', schema });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pr-review-agent-test-'));
  process.env.PATH = `${dir}:${savedPath}`;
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
