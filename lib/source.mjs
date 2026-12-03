// Resolves user input (PR URL, owner/repo#N, bare number, or raw diff) into
// PR metadata, diff text, and a read-only workspace checked out at the PR head.
import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run } from './proc.mjs';

// Every git call that touches a clone or the PR's checkout:
// - runs no hooks (a PR can ship a hook that a relative core.hooksPath would pick up);
// - reads attributes from the empty tree, not the PR's .gitattributes, so a PR cannot pick
//   a smudge filter for checkout or mark source as binary to hide it from diffs
//   (GIT_ATTR_SOURCE, git 2.40+; older git ignores it);
// - skips Git LFS downloads, which a PR's .lfsconfig would point at its own server (the
//   guard that also holds on older git).
// GitHub repositories use SHA-1, so the empty tree has this id.
const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';
const GIT_ENV = { ...process.env, GIT_ATTR_SOURCE: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', GIT_LFS_SKIP_SMUDGE: '1' };
const git = (args, opts = {}) => run('git', ['-c', `core.hooksPath=${NO_HOOKS}`, ...args], { ...opts, env: GIT_ENV });
// No textconv or external diff driver from any config.
const DIFF_FLAGS = ['--no-color', '--no-textconv', '--no-ext-diff'];
// Text of a PR diff; larger diffs are refused rather than held in memory.
const MAX_DIFF = 32 * 1024 * 1024;

// A clone another OS user created (e.g. in a shared /tmp) is not ours to run git in.
function ownedByUs(dir) {
  if (typeof process.getuid !== 'function') return true;
  try {
    return statSync(dir).uid === process.getuid() && statSync(join(dir, '.git')).uid === process.getuid();
  } catch {
    return false;
  }
}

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
    await git(['-C', dir, 'rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

// Name of the remote in `gitDir` pointing at github.com/owner/repo, or null.
async function findRemote(gitDir, owner, repo) {
  const out = await git(['-C', gitDir, 'remote', '-v']);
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
    if (!existsSync(join(dir, '.git')) || !ownedByUs(dir)) continue;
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
  // refs/heads/<base>: a base branch named like an option (`--upload-pack=…`) stays a ref.
  await git(['-C', gitDir, 'fetch', '--quiet', remote, `pull/${meta.number}/head`, `refs/heads/${meta.baseRef}`], {
    timeoutMs: 10 * 60_000,
  });
  // The PR may have moved on since `meta` was read (always so for a restore): fetch the exact
  // commit when the PR ref no longer brings it in.
  const hasHead = () => git(['-C', gitDir, 'cat-file', '-e', `${meta.headOid}^{commit}`]).then(() => true, () => false);
  if (!(await hasHead())) {
    log(`fetching commit ${meta.headOid.slice(0, 7)}…`);
    await git(['-C', gitDir, 'fetch', '--quiet', remote, meta.headOid], { timeoutMs: 10 * 60_000 }).catch(() => {});
    if (!(await hasHead())) throw new Error(`Commit ${meta.headOid.slice(0, 7)} is no longer available on GitHub or in the local clone.`);
  }
  const mergeBase = (await git(['-C', gitDir, 'merge-base', meta.baseOid, meta.headOid])).trim();
  const wt = join(home, 'worktrees', id);
  await mkdir(join(home, 'worktrees'), { recursive: true });
  log('checking out worktree…');
  await git(['-C', gitDir, 'worktree', 'add', '--detach', '--force', wt, meta.headOid], { timeoutMs: 10 * 60_000 });
  return { path: wt, gitDir, kind: 'worktree', mergeBase };
}

// A deleted review's checkout again, at the commit it reviewed. Prefers the clone it was
// made from, then the repositories folder, then the tool's own clone.
export function restoreWorktree({ meta, workspace, reposRoot, home, id, log }) {
  const clone = workspace?.gitDir && existsSync(workspace.gitDir) && ownedByUs(workspace.gitDir) ? workspace.gitDir : '';
  return prepareWorktree(meta, clone, reposRoot, home, id, log);
}

export async function removeWorkspace(ws) {
  if (ws?.kind !== 'worktree') return;
  try {
    await git(['-C', ws.gitDir, 'worktree', 'remove', '--force', ws.path]);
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

  log('fetching diff…');
  const diffText = await fetchPrDiff(meta, workspace, log);
  return { meta, diffText, workspace };
}

// The PR's full diff. GitHub refuses diffs over ~20k lines; those are computed locally.
async function fetchPrDiff(meta, workspace, log) {
  try {
    return await run('gh', ['pr', 'diff', String(meta.number), '-R', `${meta.owner}/${meta.repo}`], { timeoutMs: 5 * 60_000, maxBytes: MAX_DIFF });
  } catch (e) {
    if (!workspace) throw e;
    log('gh pr diff failed; computing diff locally');
    return git(['-C', workspace.path, 'diff', ...DIFF_FLAGS, `${workspace.mergeBase}..${meta.headOid}`], { timeoutMs: 5 * 60_000, maxBytes: MAX_DIFF });
  }
}

// Current head of the PR compared with `knownOid`. `newCommits` counts PR commits after
// `knownOid`; null when it is not among the last 100 (force-push, rebase, or a very long run).
const HEAD_QUERY = `query($o: String!, $r: String!, $n: Int!) {
  repository(owner: $o, name: $r) { pullRequest(number: $n) { headRefOid state commits(last: 100) { nodes { commit { oid } } } } }
}`;
export async function fetchPrHead(meta, knownOid) {
  const out = JSON.parse(
    await run('gh', ['api', 'graphql', '-f', `query=${HEAD_QUERY}`, '-F', `o=${meta.owner}`, '-F', `r=${meta.repo}`, '-F', `n=${meta.number}`]),
  );
  const pr = out.data.repository.pullRequest;
  const oids = pr.commits.nodes.map((n) => n.commit.oid);
  const at = oids.indexOf(knownOid);
  return { headOid: pr.headRefOid, state: pr.state, newCommits: at < 0 ? null : oids.length - 1 - at };
}

// Prepares moving the review's worktree to the PR's latest head. Returns the new metadata,
// the full PR diff, the diff between the previously reviewed head and the new one (limited
// to files the PR touches so a rebase onto a newer base does not pull in unrelated
// changes), and `checkout()`, which moves the worktree. Everything that can fail runs
// before the checkout (diffs and logs read commits, not the worktree's files), so a failed
// update leaves the worktree at the reviewed head.
export async function advanceWorkspace({ ws, oldMeta, prevPaths, log }) {
  const meta = await fetchPrMeta({ owner: oldMeta.owner, repo: oldMeta.repo, number: oldMeta.number });
  if (meta.headOid === oldMeta.headOid) return null;
  const remote = (await findRemote(ws.gitDir, meta.owner, meta.repo)) ?? 'origin';
  log('fetching the new commits…');
  await git(['-C', ws.gitDir, 'fetch', '--quiet', remote, `pull/${meta.number}/head`, `refs/heads/${meta.baseRef}`], { timeoutMs: 10 * 60_000 });
  meta.mergeBase = (await git(['-C', ws.gitDir, 'merge-base', meta.baseOid, meta.headOid])).trim();
  const rebased = await git(['-C', ws.gitDir, 'merge-base', '--is-ancestor', oldMeta.headOid, meta.headOid]).then(
    () => false,
    () => true,
  );
  // First-parent history: the author's commits, with a merge from another branch as one entry.
  const commits = rebased
    ? []
    : (await git(['-C', ws.gitDir, 'log', '--reverse', '--first-parent', '--format=%H%x09%an%x09%P%x09%s', `${oldMeta.headOid}..${meta.headOid}`]))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [sha, author, parents, title] = l.split('\t');
          return { sha, author, title, merge: parents.includes(' ') };
        });
  log('fetching the updated diff…');
  const fullText = await fetchPrDiff(meta, { path: ws.path, mergeBase: meta.mergeBase }, log);
  return {
    meta,
    fullText,
    rebased,
    commits,
    merged: commits.some((c) => c.merge),
    sinceText: (paths) => diffPaths(ws.path, oldMeta.headOid, meta.headOid, [...prevPaths, ...paths]),
    checkout: () => git(['-C', ws.path, 'checkout', '--quiet', '--detach', '--force', meta.headOid], { timeoutMs: 10 * 60_000 }),
  };
}

// File names come from the PR, so they are matched literally, never as pathspec magic
// (`:!*` would otherwise hide every change).
function diffPaths(cwd, from, to, paths) {
  const unique = [...new Set(paths)].filter(Boolean);
  if (!unique.length) return '';
  return git(['--literal-pathspecs', '-C', cwd, 'diff', ...DIFF_FLAGS, '--find-renames', from, to, '--', ...unique], {
    timeoutMs: 5 * 60_000,
    maxBytes: MAX_DIFF,
  });
}
