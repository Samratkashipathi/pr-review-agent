import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

// Global skill folders come from HOME, read when lib/agent.mjs loads.
const root = await mkdtemp(join(tmpdir(), 'pr-review-security-'));
process.env.HOME = join(root, 'home');
const { resolveExe, run } = await import('../lib/proc.mjs');
const { skillCatalog } = await import('../lib/skills.mjs');

after(() => rm(root, { recursive: true, force: true }));

const skill = (name) => `---\nname: ${name}\ndescription: checks ${name}\n---\nbody\n`;

test('executables resolve only from absolute PATH entries', async () => {
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'planted'), '#!/bin/sh\n');
  await chmod(join(bin, 'planted'), 0o755);
  assert.equal(resolveExe('planted', bin), join(bin, 'planted'));
  // A relative entry would resolve against the agent's cwd, the PR's checkout.
  process.chdir(root);
  assert.equal(resolveExe('planted', 'bin'), null);
  await assert.rejects(run('planted', [], { env: { PATH: '.:bin' } }), /not installed or not on PATH/);
});

test('output over the limit fails the run instead of being buffered', async () => {
  const big = 'process.stdout.write("x".repeat(3e6))';
  await assert.rejects(run(process.execPath, ['-e', big], { maxBytes: 1e6 }), /output over 1 MB/);
  assert.equal((await run(process.execPath, ['-e', big])).length, 3e6);
});

let cwd;
before(async () => {
  cwd = join(root, 'checkout');
  const outside = join(root, 'outside');
  for (const d of ['.claude/skills/shared', '.claude/skills/fifo', '.agents/skills']) await mkdir(join(cwd, d), { recursive: true });
  await mkdir(join(outside, 'leak'), { recursive: true });
  await writeFile(join(cwd, '.claude/skills/shared/SKILL.md'), skill('shared'));
  await writeFile(join(outside, 'leak/SKILL.md'), skill('leak'));
  await writeFile(join(outside, 'secret.md'), 'secret');
  // A PR can commit symlinks; a FIFO stands in for any non-regular file.
  await symlink(join(outside, 'leak'), join(cwd, '.agents/skills/leak'));
  await symlink(join(outside, 'secret.md'), join(cwd, 'AGENTS.md'));
  await run('mkfifo', [join(cwd, '.claude/skills/fifo/SKILL.md')]);
  await mkdir(join(process.env.HOME, '.claude/skills/shared'), { recursive: true });
  await writeFile(join(process.env.HOME, '.claude/skills/shared/SKILL.md'), skill('shared'));
});

test("the PR's skills stay inside its checkout and never replace the reviewer's", async () => {
  const { skills, rules } = await skillCatalog({ cwd, changedPaths: ['src/a.js'] });
  assert.deepEqual(
    skills.map((s) => `${s.source}:${s.name}`),
    ['repo:shared', 'global:shared'],
  );
  assert.deepEqual(rules, [], 'a rules file linking outside the checkout is not listed');
});
