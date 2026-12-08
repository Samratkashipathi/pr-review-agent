// "A newer version is available": compares this install with the newest vX.Y.Z tag of the
// repository it was installed from. Uses the user's own git access (works for private
// repos) and checks at most once a day.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './proc.mjs';

const DAY = 24 * 60 * 60 * 1000;

// -1, 0 or 1 for two "1.2.3" versions.
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0) ? 1 : -1;
  return 0;
}

// Newest version among `git ls-remote --tags` output lines.
export function latestTag(lsRemote) {
  let best = null;
  for (const m of lsRemote.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)) if (!best || compareVersions(m[1], best) > 0) best = m[1];
  return best;
}

// `owner/repo` (npm installs it from GitHub), from a package.json repository URL.
export function installSpec(repoUrl) {
  const m = /github\.com[/:]([^/]+\/[^/.]+)/.exec(repoUrl ?? '');
  return m ? m[1] : null;
}

// { current, latest, newer, install } or null when the check could not run.
export async function checkForUpdate({ home, current, repoUrl }) {
  if (!repoUrl) return null;
  const cache = join(home, 'update-check.json');
  let latest;
  try {
    const c = JSON.parse(await readFile(cache, 'utf8'));
    if (c.repoUrl === repoUrl && Date.now() - c.at < DAY) latest = c.latest;
  } catch {}
  if (latest === undefined) {
    try {
      const url = repoUrl.replace(/^git\+/, '');
      latest = latestTag(await run('git', ['ls-remote', '--tags', '--refs', url], { timeoutMs: 10_000 }));
      await writeFile(cache, JSON.stringify({ at: Date.now(), repoUrl, latest }));
    } catch {
      return null;
    }
  }
  return { current, latest, newer: !!latest && compareVersions(latest, current) > 0, install: `npm install -g ${installSpec(repoUrl) ?? repoUrl}` };
}
