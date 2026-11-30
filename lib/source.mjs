// Resolves user input (PR URL, owner/repo#N, bare number, or raw diff) into
// PR metadata, diff text, and a read-only workspace checked out at the PR head.
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run } from './proc.mjs';

const PR_FIELDS = [
  'number', 'title', 'body', 'url', 'author', 'state', 'baseRefName', 'headRefName',
  'baseRefOid', 'headRefOid', 'additions', 'deletions', 'changedFiles', 'createdAt', 'labels',
].join(',');

export function looksLikeDiff(s) {
  return /^(diff --git |--- \S|Index: )/m.test(s) && /^@@ -\d/m.test(s);
}

export function parsePrRef(input) {
  const s = input.trim();
  let m = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(s);
  if (m) return { owner: m[1], repo: m[2], number: Number(m[3]) };
  m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(s);
  if (m) return { owner: m[1], repo: m[2], number: Number(m[3]) };
  m = /^#?(\d+)$/.exec(s);
  if (m) return { owner: null, repo: null, number: Number(m[1]) };
  return null;
}

async function isGitRepo(dir) {
  try {
    await run('git', ['-C', dir, 'rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

// Name of the remote in `gitDir` pointing at github.com/owner/repo, or null.
async function findRemote(gitDir, owner, repo) {
  const out = await run('git', ['-C', gitDir, 'remote', '-v']);
  const want = `${owner}/${repo}`.toLowerCase();
  for (const line of out.split('\n')) {
    const [name, url] = line.split(/\s+/);
    if (!url) continue;
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    if (m && m[1].toLowerCase() === want) return name;
  }
  return null;
}

// Finds a clone of owner/repo among the direct children of `root`. Checks
// `root/<repo>` first since that is the usual layout.
async function findLocalClone(root, owner, repo) {
  let names;
  try {
    names = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return null;
  }
  names.sort((a, b) => (b.toLowerCase() === repo.toLowerCase()) - (a.toLowerCase() === repo.toLowerCase()));
  for (const name of names) {
    const dir = join(root, name);
    if (!existsSync(join(dir, '.git'))) continue;
    const remote = await findRemote(dir, owner, repo).catch(() => null);
    if (remote) return { dir, remote };
  }
  return null;
}

async function fetchPrMeta(ref, repoPath) {
  const args = ['pr', 'view', String(ref.number), '--json', PR_FIELDS];
  if (ref.owner) args.push('-R', `${ref.owner}/${ref.repo}`);
  const meta = JSON.parse(await run('gh', args, { cwd: repoPath || undefined }));
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(meta.url);
  return {
    owner: m[1],
    repo: m[2],
    number: meta.number,
    title: meta.title,
    body: meta.body ?? '',
    url: meta.url,
    author: meta.author?.login ?? '',
    state: meta.state,
    baseRef: meta.baseRefName,
    headRef: meta.headRefName,
    baseOid: meta.baseRefOid,
    headOid: meta.headRefOid,
    additions: meta.additions,
    deletions: meta.deletions,
    changedFiles: meta.changedFiles,
    createdAt: meta.createdAt,
    labels: (meta.labels ?? []).map((l) => l.name),
  };
}

// Checks out the PR head as a detached worktree under `home/worktrees/<id>`,
// leaving the user's own checkout untouched. Prefers the user's clone (fast,
// shares objects); falls back to a blobless cache clone.
async function prepareWorktree(meta, repoPath, reposRoot, home, id, log) {
  let gitDir = null;
  let remote = null;
  if (repoPath && (await isGitRepo(repoPath))) {
    remote = await findRemote(repoPath, meta.owner, meta.repo);
    if (remote) gitDir = repoPath;
    else log(`${repoPath} has no remote for ${meta.owner}/${meta.repo}`);
  }
  if (!gitDir && reposRoot) {
    const found = await findLocalClone(reposRoot, meta.owner, meta.repo);
    if (found) {
      ({ dir: gitDir, remote } = found);
      log(`using local clone ${gitDir}`);
    }
  }
  if (!gitDir) {
    gitDir = join(home, 'repos', `${meta.owner}__${meta.repo}`);
    if (!existsSync(gitDir)) {
      log(`cloning ${meta.owner}/${meta.repo} (blobless)…`);
      await mkdir(join(home, 'repos'), { recursive: true });
      await run('gh', ['repo', 'clone', `${meta.owner}/${meta.repo}`, gitDir, '--', '--filter=blob:none', '--no-checkout'], {
        timeoutMs: 15 * 60_000,
      });
    }
    remote = 'origin';
  }
  log('fetching PR head and base…');
  await run('git', ['-C', gitDir, 'fetch', '--quiet', remote, `pull/${meta.number}/head`, meta.baseRef], {
    timeoutMs: 10 * 60_000,
  });
  const mergeBase = (await run('git', ['-C', gitDir, 'merge-base', meta.baseOid, meta.headOid])).trim();
  const wt = join(home, 'worktrees', id);
  await mkdir(join(home, 'worktrees'), { recursive: true });
  log('checking out worktree…');
  await run('git', ['-C', gitDir, 'worktree', 'add', '--detach', '--force', wt, meta.headOid], { timeoutMs: 10 * 60_000 });
  return { path: wt, gitDir, kind: 'worktree', mergeBase };
}

export async function removeWorkspace(ws) {
  if (ws?.kind !== 'worktree') return;
  try {
    await run('git', ['-C', ws.gitDir, 'worktree', 'remove', '--force', ws.path]);
  } catch {
    await rm(ws.path, { recursive: true, force: true });
  }
}

// Returns { meta, diffText, workspace }. `workspace` is null when there is no
// code to explore (raw diff without a repo path, or checkout failed).
export async function resolveSource({ input, repoPath, reposRoot, home, id, log }) {
  const text = input.trim();
  const repo = repoPath ? resolve(repoPath.replace(/^~(?=\/|$)/, process.env.HOME)) : '';
  if (repo && !existsSync(repo)) throw new Error(`repo path does not exist: ${repo}`);

  if (looksLikeDiff(text)) {
    const meta = { title: 'Pasted diff', body: '', url: '', author: '', number: null };
    const workspace = repo ? { path: repo, kind: 'local', note: 'Local repo as-is; it may not match the diff exactly.' } : null;
    return { meta, diffText: text, workspace };
  }

  const ref = parsePrRef(text);
  if (!ref) throw new Error('Input is neither a GitHub PR reference (URL, owner/repo#N, #N) nor a unified diff.');
  if (!ref.owner && !repo) throw new Error('A bare PR number needs a repo path to resolve the GitHub repository.');

  log('fetching PR metadata…');
  const meta = await fetchPrMeta(ref, repo);

  let workspace = null;
  try {
    workspace = await prepareWorktree(meta, repo, reposRoot, home, id, log);
    meta.mergeBase = workspace.mergeBase;
  } catch (e) {
    log(`workspace unavailable: ${e.message}`);
  }

  let diffText;
  try {
    log('fetching diff…');
    diffText = await run('gh', ['pr', 'diff', String(meta.number), '-R', `${meta.owner}/${meta.repo}`], { timeoutMs: 5 * 60_000 });
  } catch (e) {
    // GitHub refuses diffs over ~20k lines; compute it locally instead.
    if (!workspace) throw e;
    log('gh pr diff failed; computing diff locally');
    diffText = await run('git', ['-C', workspace.path, 'diff', '--no-color', `${workspace.mergeBase}..${meta.headOid}`], {
      timeoutMs: 5 * 60_000,
    });
  }
  return { meta, diffText, workspace };
}
