// `pr-review doctor`: checks what this machine needs and prints how to fix what is missing.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_SKILL_DIRS } from './agent.mjs';
import { onPath } from './env.mjs';

const version = (cmd, args = ['--version']) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0] : null;
};
// The flag each agent needs to run locked down (see lib/agent.mjs); older versions lack it.
const LOCKDOWN = { omp: '--no-tools', claude: '--restricted' };
const supports = (cmd, flag) => (spawnSync(cmd, ['--help'], { encoding: 'utf8', timeout: 15_000 }).stdout ?? '').includes(flag);

// [{ ok, required, label, detail, fix }]
export function runChecks({ reposRoot }) {
  const checks = [];
  const add = (ok, required, label, detail, fix) => checks.push({ ok, required, label, detail, fix });

  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20, true, 'Node.js', `v${process.versions.node}`, 'Install Node.js 20 or newer.');

  const git = onPath('git') && version('git');
  add(!!git, true, 'git', git || 'not found', 'Install git.');

  const gh = onPath('gh') && version('gh');
  // --active: another stored account with a stale token should not fail the check.
  const ghAuth = gh && spawnSync('gh', ['auth', 'status', '--active'], { encoding: 'utf8', timeout: 15_000 }).status === 0;
  add(
    !!ghAuth,
    false,
    'GitHub CLI',
    gh ? (ghAuth ? `${gh}, signed in` : `${gh}, not signed in`) : 'not found',
    gh ? 'Run: gh auth login' : 'Install gh (https://cli.github.com) and run: gh auth login. Needed for PR links; pasted diffs work without it.',
  );

  const agents = ['omp', 'claude'].map((e) => {
    const exe = onPath(e);
    const v = exe && version(exe);
    return { e, v, usable: !!v && supports(exe, LOCKDOWN[e]) };
  });
  for (const { e, v, usable } of agents) {
    const name = e === 'omp' ? 'omp' : 'Claude Code';
    if (v && !usable) {
      add(false, false, name, `${v}, too old: it has no ${LOCKDOWN[e]}, so reviews with it fail`, `Update ${name} to a version with ${LOCKDOWN[e]}.`);
      continue;
    }
    add(!!v, false, name, v || 'not found', e === 'omp' ? 'Install omp and run it once to sign in.' : 'Install Claude Code and run `claude` once to sign in.');
  }
  const anyAgent = agents.some((a) => a.usable);
  add(anyAgent, true, 'Agent', anyAgent ? 'at least one agent is installed (sign-in is checked on first use)' : 'none installed that is recent enough', 'Install or update omp or Claude Code.');

  const repos = existsSync(reposRoot) ? readdirSync(reposRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(reposRoot, d.name, '.git'))).length : -1;
  add(
    repos > 0,
    false,
    'Repositories folder',
    repos < 0 ? `${reposRoot} does not exist` : `${reposRoot} (${repos} git ${repos === 1 ? 'repo' : 'repos'})`,
    'Start pr-review with --repos-root <folder>, or set the folder on the home page. Without local clones the tool makes its own clone.',
  );

  const skillDirs = GLOBAL_SKILL_DIRS.filter((d) => existsSync(d));
  add(true, false, 'Local skills', skillDirs.length ? skillDirs.join(', ') : 'none', '');
  return checks;
}

export function printChecks(checks) {
  for (const c of checks) {
    const mark = c.ok ? '✓' : c.required ? '✗' : '!';
    console.log(`${mark} ${c.label.padEnd(20)} ${c.detail}`);
    if (!c.ok && c.fix) console.log(`  ${''.padEnd(20)} ${c.fix}`);
  }
  const failed = checks.filter((c) => !c.ok && c.required);
  console.log(failed.length ? `\n${failed.length} required check(s) failed.` : '\nReady. Run: pr-review');
  return failed.length === 0;
}
