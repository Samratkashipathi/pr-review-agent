// What this machine has: agent CLIs on PATH and a sensible default folder of repositories.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { ENGINES } from './agent.mjs';

const EXTS = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];

// Full path of `cmd` on PATH, or null.
export function onPath(cmd) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of EXTS) {
      const p = join(dir, cmd + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

// Agent CLIs that are installed, in order of preference.
export const installedEngines = () => ENGINES.filter((e) => onPath(e));

// Where local clones probably live: the folder holding the git repo pr-review was started
// in, or the start folder itself.
export function guessReposRoot(cwd = process.cwd()) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? dirname(r.stdout.trim()) : cwd;
}
