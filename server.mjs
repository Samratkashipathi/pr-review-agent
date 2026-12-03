#!/usr/bin/env node
// PR Review Agent: local web UI that explains a pull request using a headless
// coding agent (omp or Claude Code) running read-only against the PR checkout.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINES, runAgent } from './lib/agent.mjs';
import { findBlock, formatDiffForPrompt, parseDiff, pickLines } from './lib/diff.mjs';
import {
  blockTask,
  changesTask,
  chatTask,
  flowTask,
  overviewTask,
  reviewTask,
  SCHEMAS,
  selectionTask,
  sharedContext,
  sinceTask,
  termTask,
} from './lib/prompts.mjs';
import { skillCatalog } from './lib/skills.mjs';
import { advanceWorkspace, fetchPrHead, removeWorkspace, resolveSource, restoreWorktree } from './lib/source.mjs';
import { run } from './lib/proc.mjs';
import { installedEngines } from './lib/env.mjs';
import { buildExport, exportName } from './lib/export.mjs';
import { loadSettings, saveSettings } from './lib/settings.mjs';
import { checkForUpdate } from './lib/update.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const HOME = process.env.PR_REVIEW_HOME || join(homedir(), '.pr-review-agent');
const REVIEWS = join(HOME, 'reviews');
// omp sessions per review: the seeded base session, and one per conversation.
const SESSIONS = join(HOME, 'sessions');
// Append-only log of every agent run and what it cost; never rewritten or pruned.
const SPEND_LOG = join(HOME, 'spend.jsonl');
// Images the reviewer pastes into chats, per review; kept with the review's chats.
const UPLOADS = join(HOME, 'uploads');
// Where `pr-review open` finds the running server: { port, pid }.
const SERVER_FILE = join(HOME, 'server.json');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
// An explicitly chosen port must be free; otherwise the first free one from 4477 is used.
const PORT_EXPLICIT = !!process.env.PORT;
let port = Number(process.env.PORT || 4477);
// Repositories folder (local clones are reused from it) and preferred agent.
const settings = await loadSettings(HOME);
// The data folder holds PR code, agent output and the sign-in token: this user only.
await mkdir(HOME, { recursive: true, mode: 0o700 });
await chmod(HOME, 0o700);
// Where every agent process runs: an empty folder of ours. The PR's checkout is a path the
// agent reads, never its working directory, so the PR's files are not its project config.
const EMPTY_CWD = join(HOME, 'empty');
await mkdir(EMPTY_CWD, { recursive: true, mode: 0o700 });

// Any local process or OS user can reach the port, so the API answers only requests that
// carry this secret in the x-pr-review-token header. It lives in <home>/token (0600).
// `pr-review` opens the page with ?token=…; the page keeps it in localStorage, which is
// per origin (host and port), unlike cookies, which every 127.0.0.1 port would receive.
// A custom header also makes cross-site requests need a CORS preflight, which fails.
const TOKEN = await loadToken();
async function loadToken() {
  const file = join(HOME, 'token');
  let token = existsSync(file) ? (await readFile(file, 'utf8')).trim() : '';
  if (!/^[\w-]{32,}$/.test(token)) {
    token = randomBytes(32).toString('base64url');
    await writeFile(file, `${token}\n`, { mode: 0o600 });
  }
  await chmod(file, 0o600);
  return token;
}
function signedIn(req) {
  const given = Buffer.from(String(req.headers['x-pr-review-token'] ?? ''));
  const want = Buffer.from(TOKEN);
  return given.length === want.length && timingSafeEqual(given, want);
}
let update = null;

// The agent new reviews use: the preferred one if installed, else the first installed.
function defaultEngine() {
  const installed = installedEngines();
  return installed.includes(settings.engine) ? settings.engine : (installed[0] ?? '');
}
const MAX_BODY = 20 * 1024 * 1024;

// Page analyses. `auto` ones run when a review starts; the rest run when the reviewer asks.
const SECTIONS = {
  overview: { auto: true, task: overviewTask },
  flow: { auto: true, task: flowTask },
  changes: { task: changesTask },
  review: { skills: true, task: async (r) => reviewTask(r, await catalogFor(r)) },
};

/** @type {Map<string, any>} */
const reviews = new Map();

// A task is busy from the moment it is accepted until it finishes.
const isBusy = (t) => t?.status === 'pending' || t?.status === 'queued' || t?.status === 'running';

// ---------- persistence ----------

const pendingSaves = new Map();
const writeChains = new Map();

async function persist(review) {
  if (!reviews.has(review.id)) return; // deleted while a task was finishing
  const file = join(REVIEWS, `${review.id}.json`);
  await writeFile(`${file}.tmp`, JSON.stringify(review));
  await rename(`${file}.tmp`, file);
}

// Debounced; writes for one review are chained so two never race on the same temp file.
function save(review) {
  review.rev++;
  review.updatedAt = Date.now();
  if (pendingSaves.has(review.id)) return;
  pendingSaves.set(
    review.id,
    setTimeout(() => {
      pendingSaves.delete(review.id);
      const next = (writeChains.get(review.id) ?? Promise.resolve())
        .then(() => persist(review))
        .catch((e) => console.error(`saving review ${review.id}: ${e.message}`));
      writeChains.set(review.id, next);
    }, 150),
  );
}

async function flushSaves() {
  for (const [id, timer] of pendingSaves) {
    clearTimeout(timer);
    pendingSaves.delete(id);
    const r = reviews.get(id);
    if (r) writeChains.set(id, (writeChains.get(id) ?? Promise.resolve()).then(() => persist(r)));
  }
  await Promise.allSettled(writeChains.values());
}

async function loadAll() {
  await mkdir(REVIEWS, { recursive: true });
  for (const name of await readdir(REVIEWS)) {
    if (!name.endsWith('.json')) continue;
    try {
      const r = JSON.parse(await readFile(join(REVIEWS, name), 'utf8'));
      const interrupted = (t) => {
        if (isBusy(t)) Object.assign(t, { status: 'error', error: 'The server restarted while this was running. Run it again.' });
      };
      for (const group of [r.sections, r.terms, r.blocks, r.selections]) Object.values(group ?? {}).forEach(interrupted);
      for (const t of Object.values(r.chats ?? {})) t.messages.forEach(interrupted);
      interrupted(r.since?.analysis);
      interrupted(r.update);
      interrupted(r.restore);
      if (r.status === 'preparing') {
        r.status = 'error';
        r.error = 'The server restarted while the PR was loading. Start a new review.';
      }
      if (r.workspace && !existsSync(r.workspace.path)) r.workspace.missing = true;
      r.spend ??= spendFromResults(r); // reviews from before the running total existed
      reviews.set(r.id, r);
    } catch (e) {
      console.warn(`skipping ${name}: ${e.message}`);
    }
  }
}

// ---------- review jobs ----------

function log(review, msg) {
  review.log.push({ at: Date.now(), msg });
  if (review.log.length > 60) review.log.shift();
  save(review);
}

// The PR's checkout, when the review has one; agents read it but never run in it.
function codeDir(review) {
  const p = review.workspace?.path;
  return p && !review.workspace.missing && existsSync(p) ? p : null;
}

// Per-review abort handles; deleting a review kills its running agents. A deleted review
// only ever hands out an aborted signal, so work that was already on its way (a loading
// PR, an update) cannot start agents after the delete.
const aborts = new Map();
function abortSignal(review) {
  if (review.deletedAt) return AbortSignal.abort();
  if (!aborts.has(review.id)) aborts.set(review.id, new AbortController());
  return aborts.get(review.id).signal;
}

const sessionDir = (review) => join(SESSIONS, review.id);
const threadSession = (review, key) => join(sessionDir(review), `thread-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.jsonl`);
const uploadDir = (review) => join(UPLOADS, review.id);

// Pasted chat images: a few per message, each a real PNG/JPEG/GIF/WebP (checked by its
// first bytes, not by the type the browser claims), stored under a random name.
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMAGE_NAME = /^[a-f0-9]{16}\.(png|jpg|gif|webp)$/;
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const looksLike = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1')),
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
async function saveImages(review, images) {
  if (images === undefined) return [];
  if (!Array.isArray(images) || images.length > MAX_IMAGES) throw httpError(400, `Attach at most ${MAX_IMAGES} images to one message.`);
  const files = images.map((img) => {
    const ext = IMAGE_TYPES[img?.type];
    const buf = typeof img?.data === 'string' ? Buffer.from(img.data, 'base64') : null;
    if (!ext || !buf?.length || !looksLike[ext](buf)) throw httpError(400, 'Images must be PNG, JPEG, GIF or WebP.');
    if (buf.length > MAX_IMAGE_BYTES) throw httpError(413, 'Each image must be 4 MB or smaller.');
    return { name: `${randomBytes(8).toString('hex')}.${ext}`, buf };
  });
  if (!files.length) return [];
  await mkdir(uploadDir(review), { recursive: true, mode: 0o700 });
  for (const f of files) await writeFile(join(uploadDir(review), f.name), f.buf, { mode: 0o600 });
  return files.map((f) => f.name);
}

const catalogFor = (review) => skillCatalog({ cwd: codeDir(review) ?? EMPTY_CWD, changedPaths: review.diff.files.map((f) => f.path) });

// Runs one agent task and records its lifecycle in `slot` (a task object
// living inside `review`): queued → running → done | error. `thread` is the session
// file a conversation keeps across follow-ups.
async function runTask(review, slot, { task, schema, skills = false, thread, readDirs, spend }) {
  Object.assign(slot, { status: 'queued', queuedAt: Date.now(), startedAt: null, finishedAt: null, error: null, data: null });
  save(review);
  let res = null;
  let failure = null;
  try {
    res = await runAgent({
      engine: review.input.engine,
      model: review.input.model,
      cwd: EMPTY_CWD,
      codeDir: codeDir(review),
      context: sharedContext(review),
      task: await task,
      schema,
      skills,
      readDirs,
      sessions: { dir: sessionDir(review), thread },
      signal: abortSignal(review),
      onStart: () => {
        Object.assign(slot, { status: 'running', startedAt: Date.now() });
        save(review);
      },
    });
    Object.assign(slot, { status: 'done', data: res.data, costUsd: res.costUsd, usage: res.usage });
  } catch (e) {
    failure = e;
    Object.assign(slot, { status: 'error', error: e.message, costUsd: e.costUsd, usage: e.usage });
  }
  const run = res ?? failure;
  // The one-off run that writes the review's shared context to the prompt cache.
  if (run.seed) recordSpend(review, 'setup', 'shared context', run.seed, 'done');
  recordSpend(review, spend.part, spend.key, run, res ? 'done' : 'error');
  slot.finishedAt = Date.now();
  save(review);
}

// Each section records the PR head it was written for, so the UI can flag it once new
// commits are reviewed.
function runSection(review, name) {
  const s = SECTIONS[name];
  const slot = (review.sections[name] = { headOid: review.meta.headOid });
  // The code review says which changed files the agent was not shown in the diff.
  if (name === 'review') slot.notShown = formatDiffForPrompt(review.diff).omitted;
  return runTask(review, slot, { task: s.task(review), schema: SCHEMAS[name], skills: !!s.skills, spend: { part: name === 'review' ? 'review' : 'pages', key: name } });
}

const usageTokens = (u) => (u ? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0);
const emptySpend = () => ({ totalUsd: 0, parts: {}, tokens: 0, runs: 0, untracked: 0 });
let spendLogChain = Promise.resolve();

// Adds one agent run to the review's running total (kept across re-runs, failures and
// deletion) and to the spend log. Runs that never reached the model cost nothing.
function recordSpend(review, part, key, { costUsd, usage }, status) {
  if (typeof costUsd !== 'number') return;
  const s = (review.spend ??= emptySpend());
  s.totalUsd += costUsd;
  s.parts[part] = (s.parts[part] ?? 0) + costUsd;
  s.tokens += usageTokens(usage);
  s.runs++;
  const m = review.meta;
  const line = JSON.stringify({
    at: new Date().toISOString(),
    review: review.id,
    repo: m.repo ? `${m.owner}/${m.repo}` : null,
    pr: m.number ?? null,
    title: m.title,
    engine: review.input.engine,
    model: review.input.model || null,
    part,
    key,
    status,
    costUsd,
    usage: usage ?? null,
  });
  spendLogChain = spendLogChain.then(() => appendFile(SPEND_LOG, `${line}\n`)).catch((e) => console.error(`spend log: ${e.message}`));
}

// Starting total for a review saved before running totals existed: the cost of the results
// it still holds. Results without a recorded cost are counted in `untracked`.
function spendFromResults(review) {
  const s = emptySpend();
  const add = (part, costUsd, usage) => {
    s.parts[part] = (s.parts[part] ?? 0) + costUsd;
    s.totalUsd += costUsd;
    s.tokens += usageTokens(usage);
    s.runs++;
  };
  const result = (part, t) => {
    if (!t || t.status !== 'done') return;
    if (typeof t.costUsd !== 'number') return void s.untracked++;
    add(part, t.costUsd, t.usage);
  };
  if (review.overhead) add('setup', review.overhead.costUsd, review.overhead.usage);
  for (const [name, t] of Object.entries(review.sections ?? {})) result(name === 'review' ? 'review' : 'pages', t);
  Object.values(review.terms ?? {}).forEach((t) => result('terms', t));
  Object.values(review.blocks ?? {}).forEach((t) => result('lines', t));
  Object.values(review.selections ?? {}).forEach((t) => result('questions', t));
  for (const th of Object.values(review.chats ?? {})) th.messages.forEach((m) => m.role === 'assistant' && result('chats', m));
  result('updates', review.since?.analysis);
  return s;
}

// ---------- disk ----------

// Bytes `path` takes on disk; 0 when it is missing or cannot be measured.
async function bytesOf(path) {
  if (!existsSync(path)) return 0;
  try {
    return Number((await run('du', ['-sk', path], { timeoutMs: 60_000 })).split(/\s/)[0]) * 1024 || 0;
  } catch {
    return 0;
  }
}

// What Delete would free for a review: its checkout of the PR's code and its omp sessions.
// Measured at most every 5 minutes; checkouts are large and change only on update/delete.
const diskCache = new Map();
async function diskOf(review) {
  const cached = diskCache.get(review.id);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.bytes;
  const ws = review.workspace;
  const bytes = (ws?.kind === 'worktree' && !ws.missing ? await bytesOf(ws.path) : 0) + (await bytesOf(sessionDir(review)));
  // A review still loading is still checking out its code: measure it again next time.
  if (review.status === 'ready') diskCache.set(review.id, { at: Date.now(), bytes });
  return bytes;
}

// Moves the review to the PR's latest commits and analyses only what changed since the
// head it last reviewed. Earlier analyses stay, marked with the commit they describe.
async function updateReview(review) {
  review.update = { status: 'running', startedAt: Date.now() };
  save(review);
  try {
    const ws = review.workspace;
    if (ws?.kind !== 'worktree' || ws.missing || !existsSync(ws.path)) {
      throw new Error('The checked-out code for this review is gone. Start a new review of this PR.');
    }
    const prevPaths = review.diff.files.flatMap((f) => [f.path, f.oldPath]);
    const next = await advanceWorkspace({ ws, oldMeta: review.meta, prevPaths, log: (m) => log(review, m) });
    if (!next) {
      review.update = { status: 'done', upToDate: true, finishedAt: Date.now() };
      return;
    }
    const fromOid = review.meta.headOid;
    for (const s of Object.values(review.sections)) s.headOid ??= fromOid;
    for (const s of Object.values(review.selections ?? {})) s.headOid ??= fromOid;
    const diff = parseDiff(next.fullText);
    const sinceDiff = parseDiff(await next.sinceText(diff.files.flatMap((f) => [f.path, f.oldPath])));
    if (review.deletedAt) throw new Error('The review was deleted during the update.');
    // Only now, with everything computed, does the checkout move to the new head.
    await next.checkout();
    ws.mergeBase = next.meta.mergeBase;
    review.meta = next.meta;
    review.diff = diff;
    // Saved sessions hold the old diff; later tasks seed new ones.
    await rm(sessionDir(review), { recursive: true, force: true });
    // Nothing in the PR's files changed (e.g. only a merge of the base branch): the existing
    // analyses still describe the code, so they move to the new head with it.
    if (!sinceDiff.files.length) {
      for (const s of Object.values(review.sections)) if (s.headOid === fromOid) s.headOid = next.meta.headOid;
      for (const s of Object.values(review.selections ?? {})) if (s.headOid === fromOid) s.headOid = next.meta.headOid;
    } else {
      review.blocks = {}; // keyed by block ids of the old diff
    }
    review.since = {
      fromOid,
      toOid: next.meta.headOid,
      at: Date.now(),
      rebased: next.rebased,
      merged: next.merged,
      commits: next.commits,
      diff: sinceDiff,
      analysis: {},
    };
    review.update = { status: 'done', upToDate: false, finishedAt: Date.now() };
    diskCache.delete(review.id);
    log(review, `Updated to ${next.meta.headOid.slice(0, 7)}: ${sinceDiff.files.length} files changed since ${fromOid.slice(0, 7)}.`);
    if (sinceDiff.files.length) runTask(review, review.since.analysis, { task: sinceTask(review), schema: SCHEMAS.since, spend: { part: 'updates', key: next.meta.headOid } });
  } catch (e) {
    review.update = { status: 'error', error: e.message, finishedAt: Date.now() };
  } finally {
    save(review);
  }
}

// Brings a deleted review back: a new checkout of the reviewed commit for PR reviews; a
// pasted diff's local repo is simply checked again.
async function restoreReview(review) {
  review.restore = { status: 'running', startedAt: Date.now() };
  save(review);
  try {
    const ws = review.workspace;
    if (ws?.kind === 'worktree') {
      review.workspace = await restoreWorktree({
        meta: review.meta,
        workspace: ws,
        reposRoot: settings.reposRoot,
        home: HOME,
        id: review.id,
        log: (m) => log(review, m),
      });
    } else if (ws) {
      ws.missing = !existsSync(ws.path);
    }
    delete review.deletedAt;
    diskCache.delete(review.id);
    review.restore = { status: 'done', finishedAt: Date.now() };
    log(review, 'Restored.');
  } catch (e) {
    review.restore = { status: 'error', error: e.message, finishedAt: Date.now() };
  }
  save(review);
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const MODEL_RE = /^[\w.:/@-]{1,100}$/;

function createReview({ input, repoPath, engine, model }) {
  if (typeof input !== 'string' || !input.trim()) throw httpError(400, 'Paste a PR link, owner/repo#number, or a diff.');
  const chosen = engine || defaultEngine();
  if (!chosen) throw httpError(400, 'No agent is installed. Install omp or Claude Code, then run: pr-review doctor');
  if (!ENGINES.includes(chosen)) throw httpError(400, `Agent must be one of: ${ENGINES.join(', ')}.`);
  if (!installedEngines().includes(chosen)) throw httpError(400, `${chosen} is not installed or not on PATH. Run: pr-review doctor`);
  const m = typeof model === 'string' ? model.trim() : '';
  if (m && (!MODEL_RE.test(m) || m.startsWith('-'))) throw httpError(400, 'Model names use letters, digits and . : / @ - _ only.');
  const review = {
    id: newId(),
    rev: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    input: { source: input.trim(), repoPath: typeof repoPath === 'string' ? repoPath.trim() : '', engine: chosen, model: m },
    status: 'preparing',
    error: null,
    log: [],
    meta: { title: 'Loading pull request…' },
    workspace: null,
    diff: null,
    sections: Object.fromEntries(Object.keys(SECTIONS).filter((k) => SECTIONS[k].auto).map((k) => [k, { status: 'pending' }])),
    terms: {},
    blocks: {},
    selections: {},
    selSeq: 0,
    chats: {},
    chatSeq: 0,
    spend: emptySpend(),
  };
  reviews.set(review.id, review);
  save(review);

  (async () => {
    try {
      const { meta, diffText, workspace } = await resolveSource({
        input: review.input.source,
        repoPath: review.input.repoPath,
        reposRoot: settings.reposRoot,
        home: HOME,
        id: review.id,
        log: (msg) => log(review, msg),
      });
      review.meta = meta;
      review.workspace = workspace;
      // Deleted while the PR was loading: remove the checkout that loading just made.
      if (review.deletedAt) {
        await removeWorkspace(workspace);
        if (workspace) workspace.missing = true;
        throw new Error('Deleted while the pull request was loading.');
      }
      review.diff = parseDiff(diffText);
      if (!review.diff.files.length) throw new Error('The diff has no file changes.');
      review.status = 'ready';
      log(review, `Loaded ${review.diff.files.length} files with ${review.diff.blockCount} changes.`);
      await Promise.all(Object.keys(SECTIONS).filter((k) => SECTIONS[k].auto).map((s) => runSection(review, s)));
    } catch (e) {
      review.status = 'error';
      review.error = e.message;
      save(review);
    }
  })();
  return review;
}

// ---------- http ----------

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // Mermaid writes <style> into its SVGs
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...headers,
  });
  res.end(isBuf ? body : JSON.stringify(body));
}

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw httpError(415, 'Send the request body as application/json.');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, 'The request is larger than 20 MB. Paste a smaller diff or a PR link instead.');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw httpError(400, 'The request body is not valid JSON.');
  }
}

// Only this machine's browser may talk to the server: the Host check blocks DNS
// rebinding, the Origin check blocks other sites posting to it, and the sign-in cookie
// (see TOKEN) keeps other local processes and users out of the API.
const allowedHosts = () => new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
function checkOrigin(req) {
  const hosts = allowedHosts();
  if (!hosts.has(req.headers.host ?? '')) throw httpError(403, 'Unknown host.');
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !hosts.has(origin.replace(/^https?:\/\//, ''))) {
    throw httpError(403, 'Cross-site requests are not allowed.');
  }
}

const configBody = () => ({
  engines: installedEngines(),
  allEngines: ENGINES,
  defaultEngine: defaultEngine(),
  home: HOME,
  reposRoot: settings.reposRoot,
  reposRootSource: settings.reposRootSource,
  version: PKG.version,
  update,
});

function getReview(id) {
  const r = reviews.get(id);
  if (!r) throw httpError(404, 'This review does not exist. It may have been deleted.');
  return r;
}

function requireReady(review) {
  if (review.deletedAt) throw httpError(409, 'This review was deleted. Its pages stay readable; start a new review of the PR to run the agent again.');
  if (review.status !== 'ready') throw httpError(409, 'This review is still loading. Try again once the PR has loaded.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

async function serveStatic(res, pathname) {
  let rel;
  try {
    rel = normalize(decodeURIComponent(pathname === '/' ? '/index.html' : pathname));
  } catch {
    throw httpError(400, 'Bad path.');
  }
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + sep) || !existsSync(file)) throw httpError(404, 'Not found.');
  // Vendored libraries are pinned by version, so they can be cached forever.
  const cache = rel.startsWith(`${sep}vendor${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
  send(res, 200, await readFile(file), { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': cache });
}

// Starts a task unless one for the same key is already running or (without `retry`) done.
function startOnce(review, group, key, retry, task, schema, part) {
  const existing = group[key];
  if (isBusy(existing) || (existing?.status === 'done' && !retry)) return false;
  runTask(review, (group[key] = {}), { task: task(), schema, spend: { part, key } });
  return true;
}

async function route(req, res) {
  checkOrigin(req);
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'Method not allowed.');
    return serveStatic(res, url.pathname);
  }
  if (!signedIn(req)) throw httpError(401, 'This page is not signed in. Run `pr-review open` (in a checkout: `npm run open`) to open it signed in, or open the link pr-review printed when it started.');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const [, resource, id, sub, arg, action] = parts;
  const method = req.method;

  if (resource === 'config' && method === 'GET') return send(res, 200, configBody());
  // POST /api/config {reposRoot}: saved to <home>/config.json for this and later runs.
  if (resource === 'config' && method === 'POST') {
    const body = await readBody(req);
    try {
      const saved = await saveSettings(HOME, { reposRoot: body.reposRoot });
      Object.assign(settings, { reposRoot: saved.reposRoot, reposRootSource: 'saved' });
    } catch (e) {
      throw httpError(400, e.message);
    }
    return send(res, 200, configBody());
  }
  // GET /api/disk: space each open review uses (freed by Delete), the kept review records,
  // and clones the tool made because no local clone was found (shared, kept).
  if (resource === 'disk' && method === 'GET') {
    const open = {};
    for (const r of reviews.values()) if (!r.deletedAt) open[r.id] = await diskOf(r);
    return send(res, 200, { reviews: open, records: await bytesOf(REVIEWS), clones: await bytesOf(join(HOME, 'repos')) });
  }
  if (resource !== 'reviews') throw httpError(404, 'Unknown endpoint.');

  if (!id && method === 'GET') {
    const list = [...reviews.values()]
      .sort((a, b) => (b.openedAt ?? b.createdAt) - (a.openedAt ?? a.createdAt))
      .map((r) => ({
        id: r.id,
        title: r.meta.title,
        url: r.meta.url,
        number: r.meta.number,
        repo: r.meta.repo ? `${r.meta.owner}/${r.meta.repo}` : '',
        status: r.status,
        engine: r.input.engine,
        createdAt: r.createdAt,
        openedAt: r.openedAt ?? r.createdAt,
        deletedAt: r.deletedAt ?? null,
        spend: r.spend,
      }));
    return send(res, 200, list);
  }
  if (!id && method === 'POST') {
    const review = createReview(await readBody(req));
    return send(res, 201, { id: review.id });
  }

  const review = getReview(id);

  if (!sub && method === 'GET') {
    const since = Number(url.searchParams.get('since'));
    if (since && since === review.rev) return send(res, 200, { rev: review.rev, unchanged: true });
    return send(res, 200, review);
  }
  // GET /api/reviews/:id/export: the review as one self-contained, read-only HTML file.
  if (sub === 'export' && method === 'GET') {
    if (review.status !== 'ready') throw httpError(409, 'Only a loaded review can be exported.');
    const html = await buildExport({ publicDir: PUBLIC, review, version: PKG.version });
    return send(res, 200, Buffer.from(html), {
      'content-type': 'text/html; charset=utf-8',
      'content-disposition': `attachment; filename="${exportName(review)}"`,
    });
  }
  // DELETE /api/reviews/:id: stops its agents and frees its disk (checkout, sessions). The
  // review itself stays, read-only, with its pages, chats and cost history.
  if (!sub && method === 'DELETE') {
    if (review.deletedAt) return send(res, 200, { ok: true });
    aborts.get(id)?.abort();
    aborts.delete(id);
    await removeWorkspace(review.workspace);
    await rm(sessionDir(review), { recursive: true, force: true });
    if (review.workspace) review.workspace.missing = true;
    review.deletedAt = Date.now();
    diskCache.delete(review.id);
    save(review);
    return send(res, 200, { ok: true });
  }

  // POST /api/reviews/:id/restore: un-deletes a review. Re-creates its checkout at the
  // reviewed commit first; the review stays deleted if that fails. omp sessions rebuild on
  // the next run, and conversations replay their stored history until then.
  if (sub === 'restore' && method === 'POST') {
    if (!review.deletedAt || isBusy(review.restore)) return send(res, 200, { ok: true });
    if (!review.diff) throw httpError(409, 'This review was deleted before its pull request finished loading. Start a new review of the PR.');
    restoreReview(review);
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/sections/:name/run: runs (or re-runs) one page analysis.
  if (sub === 'sections' && method === 'POST' && action === 'run') {
    requireReady(review);
    if (!SECTIONS[arg]) throw httpError(404, 'Unknown section.');
    if (isBusy(review.sections[arg])) return send(res, 200, { ok: true });
    runSection(review, arg);
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/opened: the reviewer opened it; the home list is ordered by this.
  if (sub === 'opened' && method === 'POST') {
    review.openedAt = Date.now();
    save(review);
    return send(res, 200, { ok: true });
  }

  // GET /api/reviews/:id/skills: the skills and rules files the code review checks.
  if (sub === 'skills' && method === 'GET') {
    requireReady(review);
    const { skills, rules } = await catalogFor(review);
    return send(res, 200, { skills: skills.map(({ name, source, description }) => ({ name, source, description })), rules });
  }

  // POST /api/reviews/:id/terms {term, retry}
  if (sub === 'terms' && method === 'POST') {
    requireReady(review);
    const { term, retry } = await readBody(req);
    const key = typeof term === 'string' ? term.trim() : '';
    if (!key || key.length > 200) throw httpError(400, 'Name a term of at most 200 characters.');
    startOnce(review, review.terms, key, retry, () => termTask(review, key), SCHEMAS.term, 'terms');
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/blocks/:blockId {retry}
  if (sub === 'blocks' && method === 'POST' && arg) {
    requireReady(review);
    if (!findBlock(review.diff, arg)) throw httpError(404, 'Unknown change block.');
    const { retry } = await readBody(req);
    startOnce(review, review.blocks, arg, retry, () => blockTask(review, arg), SCHEMAS.block, 'lines');
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/selections {file, keys: ["hunk:index"], question}
  if (sub === 'selections' && method === 'POST' && !arg) {
    requireReady(review);
    const { file, keys, question } = await readBody(req);
    const picked = Array.isArray(keys) && typeof file === 'string' ? pickLines(review.diff, file, keys) : null;
    if (!picked?.lines.length) throw httpError(400, 'Select lines inside one file of the diff.');
    review.selections ??= {};
    const sid = `S${(review.selSeq = (review.selSeq ?? 0) + 1)}`;
    const slot = (review.selections[sid] = {
      file: picked.file.path,
      lines: picked.lines,
      question: typeof question === 'string' ? question.trim().slice(0, 4000) : '',
      createdAt: Date.now(),
      headOid: review.meta.headOid,
    });
    runTask(review, slot, { task: selectionTask(review, slot), schema: SCHEMAS.selection, spend: { part: 'questions', key: sid } });
    return send(res, 201, { id: sid });
  }

  // POST /api/reviews/:id/check: compares the reviewed head with the PR's current head.
  if (sub === 'check' && method === 'POST') {
    requireReady(review);
    if (!review.meta.number) throw httpError(400, 'Pasted diffs cannot be checked for new commits. Paste the new diff as a new review.');
    const head = await fetchPrHead(review.meta, review.meta.headOid);
    return send(res, 200, { ...head, reviewedOid: review.meta.headOid, upToDate: head.headOid === review.meta.headOid });
  }

  // POST /api/reviews/:id/update: reviews the commits pushed since the last review.
  if (sub === 'update' && method === 'POST') {
    requireReady(review);
    if (!review.meta.number) throw httpError(400, 'Pasted diffs cannot be updated. Paste the new diff as a new review.');
    if (isBusy(review.update) || isBusy(review.since?.analysis)) return send(res, 200, { ok: true });
    updateReview(review);
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/since/retry
  if (sub === 'since' && method === 'POST' && arg === 'retry') {
    requireReady(review);
    if (!review.since?.diff.files.length) throw httpError(404, 'There are no new changes to review.');
    if (isBusy(review.since.analysis)) return send(res, 200, { ok: true });
    runTask(review, review.since.analysis, { task: sinceTask(review), schema: SCHEMAS.since, spend: { part: 'updates', key: review.since.toOid } });
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/selections/:sid/retry
  if (sub === 'selections' && method === 'POST' && action === 'retry') {
    requireReady(review);
    const slot = review.selections?.[arg];
    if (!slot) throw httpError(404, 'Unknown question.');
    if (isBusy(slot)) return send(res, 200, { ok: true });
    runTask(review, slot, { task: selectionTask(review, slot), schema: SCHEMAS.selection, spend: { part: 'questions', key: arg } });
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/chats {thread?, question, quote?, where?, surrounding?, images?}
  // `thread` is an existing key, "term:<term>" or "sel:<id>"; without it a new chat starts.
  // `images`: [{ type, data (base64) }] pasted into the message.
  if (sub === 'chats' && method === 'POST' && !arg) {
    requireReady(review);
    const body = await readBody(req);
    const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const msg = {
      role: 'user',
      text: text(body.question, 4000),
      quote: text(body.quote, 4000),
      where: text(body.where, 300),
      surrounding: text(body.surrounding, 3000),
      at: Date.now(),
    };
    if (!msg.text && !msg.quote && !body.images?.length) throw httpError(400, 'Type a question, paste an image or select some text to ask about.');
    const thread = getThread(review, typeof body.thread === 'string' ? body.thread : '');
    const last = thread.messages[thread.messages.length - 1];
    if (isBusy(last)) throw httpError(409, 'Wait for the current answer before asking the next question.');
    const images = await saveImages(review, body.images);
    if (images.length) msg.images = images;
    const slot = { role: 'assistant' };
    thread.messages.push(msg, slot);
    thread.updatedAt = Date.now();
    runChat(review, thread, slot);
    return send(res, 201, { thread: thread.key });
  }

  // POST /api/reviews/:id/chats/:key/retry: answers the last question again.
  if (sub === 'chats' && method === 'POST' && action === 'retry') {
    requireReady(review);
    const thread = review.chats?.[arg];
    const last = thread?.messages[thread.messages.length - 1];
    if (!last) throw httpError(404, 'Unknown conversation.');
    if (isBusy(last)) return send(res, 200, { ok: true });
    runChat(review, thread, last);
    return send(res, 202, { ok: true });
  }

  // GET /api/reviews/:id/images/:name: a pasted chat image, as a data: URL for <img>
  // (the page's API calls carry the sign-in header; a plain <img src> could not).
  if (sub === 'images' && method === 'GET' && arg) {
    if (!IMAGE_NAME.test(arg)) throw httpError(404, 'Unknown image.');
    const file = join(uploadDir(review), arg);
    if (!existsSync(file)) throw httpError(404, 'This image is no longer stored.');
    const type = Object.keys(IMAGE_TYPES).find((t) => arg.endsWith(`.${IMAGE_TYPES[t]}`));
    return send(res, 200, { url: `data:${type};base64,${(await readFile(file)).toString('base64')}` });
  }

  throw httpError(404, 'Unknown endpoint.');
}

// Conversations resume their own omp session, so a follow-up sends only the new message
// and the agent still has the files it read. Without a session the history is replayed.
function runChat(review, thread, slot) {
  const file = threadSession(review, thread.key);
  const resumed = review.input.engine === 'omp' && existsSync(file);
  const task = chatTask(review, thread, { resumed, imageDir: uploadDir(review) });
  return runTask(review, slot, { task, schema: SCHEMAS.chat, thread: file, readDirs: [uploadDir(review)], spend: { part: 'chats', key: thread.key } });
}

// Returns the thread for `key`, creating it when the key names something that exists.
function getThread(review, key) {
  review.chats ??= {};
  if (key && review.chats[key]) return review.chats[key];
  let kind = 'chat';
  let ref = null;
  if (key) {
    const m = /^(term|sel):(.{1,200})$/.exec(key);
    const known = m && (m[1] === 'term' ? review.terms[m[2]] : review.selections?.[m[2]]);
    if (!known) throw httpError(404, 'Unknown conversation.');
    [kind, ref] = [m[1], m[2]];
  } else {
    key = `chat:C${(review.chatSeq = (review.chatSeq ?? 0) + 1)}`;
  }
  return (review.chats[key] = { key, kind, ref, createdAt: Date.now(), updatedAt: Date.now(), messages: [] });
}

await loadAll();
const server = createServer((req, res) => {
  route(req, res).catch((e) => {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : 'Internal error. See the server log.' });
  });
});

// Resolves with the URL once the server is listening (used by `pr-review` to open the browser).
export const ready = new Promise((resolve) => {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && !PORT_EXPLICIT && port < 4477 + 20) {
      port++;
      return server.listen(port, '127.0.0.1');
    }
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another with --port.` : e.message);
    process.exit(1);
  });
  server.on('listening', () => {
    // 127.0.0.1, not localhost: the server listens on IPv4 only, and another local user
    // could listen on [::1] at the same port and answer "localhost".
    const url = `http://127.0.0.1:${port}/?token=${TOKEN}`;
    const engine = defaultEngine();
    console.log(`PR Review Agent ${PKG.version} → ${url}`);
    console.log(`  agent: ${engine || 'none installed (run: pr-review doctor)'}, repositories: ${settings.reposRoot}, data: ${HOME}`);
    console.log('  Lost the link, or a tab says it is not signed in? Run: pr-review open');
    // `pr-review open` finds this server (and its link) through this file.
    writeFileSync(SERVER_FILE, JSON.stringify({ port, pid: process.pid }), { mode: 0o600 });
    checkForUpdate({ home: HOME, current: PKG.version, repoUrl: PKG.repository?.url }).then((u) => {
      update = u;
      if (u?.newer) console.log(`  update available: ${u.current} → ${u.latest}. Run: ${u.install}`);
    });
    resolve(url);
  });
  server.listen(port, '127.0.0.1');
});

// Kill running agents and write pending state before exiting.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    server.close();
    for (const c of aborts.values()) c.abort();
    await flushSaves();
    rmSync(SERVER_FILE, { force: true });
    process.exit(0);
  });
}
