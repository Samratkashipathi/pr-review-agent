// What this machine has: agent CLIs on PATH and a sensible default folder of repositories.
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { ENGINES } from './agent.mjs';
import { resolveExe } from './proc.mjs';

// Full path of `cmd` on PATH, or null; the same lookup every run uses.
export const onPath = (cmd) => resolveExe(cmd);

// Agent CLIs that are installed, in order of preference.
export const installedEngines = () => ENGINES.filter((e) => onPath(e));

// Where local clones probably live: the folder holding the git repo pr-review was started
// in, or the start folder itself.
export function guessReposRoot(cwd = process.cwd()) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? dirname(r.stdout.trim()) : cwd;
}
