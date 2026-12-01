// User settings in <home>/config.json. Command-line flags and environment variables win
// over the file for the current run; the UI writes the file.
import { existsSync, statSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { guessReposRoot } from './env.mjs';

const file = (home) => join(home, 'config.json');

export async function readSettingsFile(home) {
  try {
    return JSON.parse(await readFile(file(home), 'utf8'));
  } catch {
    return {};
  }
}

// { reposRoot, reposRootSource: 'run' | 'saved' | 'guessed', engine }
export async function loadSettings(home, env = process.env) {
  const saved = await readSettingsFile(home);
  const reposRoot = env.PR_REVIEW_REPOS_ROOT
    ? { reposRoot: env.PR_REVIEW_REPOS_ROOT, reposRootSource: 'run' }
    : saved.reposRoot
      ? { reposRoot: saved.reposRoot, reposRootSource: 'saved' }
      : { reposRoot: guessReposRoot(), reposRootSource: 'guessed' };
  return { ...reposRoot, engine: env.PR_REVIEW_ENGINE || saved.engine || '' };
}

// Validates and saves `patch` ({ reposRoot? }); returns the saved settings.
export async function saveSettings(home, patch) {
  const next = { ...(await readSettingsFile(home)) };
  if (patch.reposRoot !== undefined) {
    const p = String(patch.reposRoot).trim().replace(/^~(?=$|\/)/, process.env.HOME ?? '~');
    if (!isAbsolute(p)) throw new Error('Use a full path, for example /Users/you/code.');
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`${p} is not a folder on this machine.`);
    next.reposRoot = resolve(p);
  }
  await writeFile(`${file(home)}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  await rename(`${file(home)}.tmp`, file(home));
  return next;
}
