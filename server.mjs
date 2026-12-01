#!/usr/bin/env node
// PR Review Agent: local web UI that explains a pull request using a headless
// coding agent (omp or Claude Code) running read-only against the PR checkout.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINES, runAgent } from './lib/agent.mjs';
import { findBlock, parseDiff, pickLines } from './lib/diff.mjs';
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
import { advanceWorkspace, fetchPrHead, removeWorkspace, resolveSource } from './lib/source.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const HOME = process.env.PR_REVIEW_HOME || join(homedir(), '.pr-review-agent');
const REVIEWS = join(HOME, 'reviews');
// omp sessions per review: the seeded base session, and one per conversation.
const SESSIONS = join(HOME, 'sessions');
const PORT = Number(process.env.PORT || 4477);
const DEFAULT_ENGINE = process.env.PR_REVIEW_ENGINE || 'omp';
// Local clones under this folder are reused automatically when no repo path is given.
const REPOS_ROOT = process.env.PR_REVIEW_REPOS_ROOT || join(homedir(), 'Desktop', 'repos');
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
      if (r.status === 'preparing') {
        r.status = 'error';
        r.error = 'The server restarted while the PR was loading. Start a new review.';
      }
      if (r.workspace && !existsSync(r.workspace.path)) r.workspace.missing = true;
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

function agentCwd(review) {
  const p = review.workspace?.path;
  return p && !review.workspace.missing && existsSync(p) ? p : tmpdir();
}

// Per-review abort handles; deleting a review kills its running agents.
const aborts = new Map();
function abortSignal(review) {
  if (!aborts.has(review.id)) aborts.set(review.id, new AbortController());
  return aborts.get(review.id).signal;
}

const sessionDir = (review) => join(SESSIONS, review.id);
const threadSession = (review, key) => join(sessionDir(review), `thread-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.jsonl`);

const catalogFor = (review) => skillCatalog({ cwd: agentCwd(review), changedPaths: review.diff.files.map((f) => f.path) });

// Runs one agent task and records its lifecycle in `slot` (a task object
// living inside `review`): queued → running → done | error. `thread` is the session
// file a conversation keeps across follow-ups.
async function runTask(review, slot, { task, schema, skills = false, thread }) {
  Object.assign(slot, { status: 'queued', queuedAt: Date.now(), startedAt: null, finishedAt: null, error: null, data: null });
  save(review);
  try {
    const res = await runAgent({
      engine: review.input.engine,
      model: review.input.model,
      cwd: agentCwd(review),
      context: sharedContext(review),
      task: await task,
      schema,
      skills,
      sessions: { dir: sessionDir(review), thread },
      signal: abortSignal(review),
      onStart: () => {
        Object.assign(slot, { status: 'running', startedAt: Date.now() });
        save(review);
      },
    });
    Object.assign(slot, { status: 'done', data: res.data, costUsd: res.costUsd, usage: res.usage });
    if (res.seed) {
      // The one-off run that writes the review's shared context to the prompt cache.
      const o = (review.overhead ??= { costUsd: 0, usage: {} });
      o.costUsd += res.seed.costUsd;
      for (const [k, v] of Object.entries(res.seed.usage)) o.usage[k] = (o.usage[k] ?? 0) + v;
    }
  } catch (e) {
    Object.assign(slot, { status: 'error', error: e.message });
  }
  slot.finishedAt = Date.now();
  save(review);
}

// Each section records the PR head it was written for, so the UI can flag it once new
// commits are reviewed.
function runSection(review, name) {
  const s = SECTIONS[name];
  const slot = (review.sections[name] = { headOid: review.meta.headOid });
  return runTask(review, slot, { task: s.task(review), schema: SCHEMAS[name], skills: !!s.skills });
}

const usageTokens = (u) => (u ? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0);

// What a review has cost so far, by kind of run. Runs from before cost tracking existed
// are counted in `untracked`.
function costOf(review) {
  const parts = { pages: 0, review: 0, terms: 0, lines: 0, questions: 0, chats: 0, updates: 0, setup: review.overhead?.costUsd ?? 0 };
  let tokens = usageTokens(review.overhead?.usage);
  let untracked = 0;
  const add = (part, t) => {
    if (!t || t.status !== 'done') return;
    if (typeof t.costUsd !== 'number') return void untracked++;
    parts[part] += t.costUsd;
    tokens += usageTokens(t.usage);
  };
  for (const [name, t] of Object.entries(review.sections ?? {})) add(name === 'review' ? 'review' : 'pages', t);
  Object.values(review.terms ?? {}).forEach((t) => add('terms', t));
  Object.values(review.blocks ?? {}).forEach((t) => add('lines', t));
  Object.values(review.selections ?? {}).forEach((t) => add('questions', t));
  for (const th of Object.values(review.chats ?? {})) th.messages.forEach((m) => m.role === 'assistant' && add('chats', m));
  add('updates', review.since?.analysis);
  const totalUsd = Object.values(parts).reduce((a, b) => a + b, 0);
  return { totalUsd, parts, tokens, untracked };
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
    log(review, `Updated to ${next.meta.headOid.slice(0, 7)}: ${sinceDiff.files.length} files changed since ${fromOid.slice(0, 7)}.`);
    if (sinceDiff.files.length) runTask(review, review.since.analysis, { task: sinceTask(review), schema: SCHEMAS.since });
  } catch (e) {
    review.update = { status: 'error', error: e.message, finishedAt: Date.now() };
  } finally {
    save(review);
  }
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const MODEL_RE = /^[\w.:/@-]{1,100}$/;

function createReview({ input, repoPath, engine, model }) {
  if (typeof input !== 'string' || !input.trim()) throw httpError(400, 'Paste a PR link, owner/repo#number, or a diff.');
  if (engine && !ENGINES.includes(engine)) throw httpError(400, `Agent must be one of: ${ENGINES.join(', ')}.`);
  const m = typeof model === 'string' ? model.trim() : '';
  if (m && (!MODEL_RE.test(m) || m.startsWith('-'))) throw httpError(400, 'Model names use letters, digits and . : / @ - _ only.');
  const review = {
    id: newId(),
    rev: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    input: { source: input.trim(), repoPath: typeof repoPath === 'string' ? repoPath.trim() : '', engine: engine || DEFAULT_ENGINE, model: m },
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
  };
  reviews.set(review.id, review);
  save(review);

  (async () => {
    try {
      const { meta, diffText, workspace } = await resolveSource({
        input: review.input.source,
        repoPath: review.input.repoPath,
        reposRoot: REPOS_ROOT,
        home: HOME,
        id: review.id,
        log: (msg) => log(review, msg),
      });
      review.meta = meta;
      review.workspace = workspace;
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
// rebinding, the Origin check blocks other sites posting to localhost.
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
function checkOrigin(req) {
  if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) throw httpError(403, 'Unknown host.');
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) {
    throw httpError(403, 'Cross-site requests are not allowed.');
  }
}

function getReview(id) {
  const r = reviews.get(id);
  if (!r) throw httpError(404, 'This review does not exist. It may have been deleted.');
  return r;
}

function requireReady(review) {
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
function startOnce(review, group, key, retry, task, schema) {
  const existing = group[key];
  if (isBusy(existing) || (existing?.status === 'done' && !retry)) return false;
  runTask(review, (group[key] = {}), { task: task(), schema });
  return true;
}

async function route(req, res) {
  checkOrigin(req);
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'Method not allowed.');
    return serveStatic(res, url.pathname);
  }
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const [, resource, id, sub, arg, action] = parts;
  const method = req.method;

  if (resource === 'config' && method === 'GET') {
    return send(res, 200, { engines: ENGINES, defaultEngine: DEFAULT_ENGINE, home: HOME, reposRoot: REPOS_ROOT });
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
        cost: costOf(r),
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
    return send(res, 200, { ...review, cost: costOf(review) });
  }
  if (!sub && method === 'DELETE') {
    reviews.delete(id);
    aborts.get(id)?.abort();
    aborts.delete(id);
    await removeWorkspace(review.workspace);
    await rm(sessionDir(review), { recursive: true, force: true });
    await rm(join(REVIEWS, `${id}.json`), { force: true });
    return send(res, 200, { ok: true });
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
    startOnce(review, review.terms, key, retry, () => termTask(review, key), SCHEMAS.term);
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/blocks/:blockId {retry}
  if (sub === 'blocks' && method === 'POST' && arg) {
    requireReady(review);
    if (!findBlock(review.diff, arg)) throw httpError(404, 'Unknown change block.');
    const { retry } = await readBody(req);
    startOnce(review, review.blocks, arg, retry, () => blockTask(review, arg), SCHEMAS.block);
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
    runTask(review, slot, { task: selectionTask(review, slot), schema: SCHEMAS.selection });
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
    runTask(review, review.since.analysis, { task: sinceTask(review), schema: SCHEMAS.since });
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/selections/:sid/retry
  if (sub === 'selections' && method === 'POST' && action === 'retry') {
    requireReady(review);
    const slot = review.selections?.[arg];
    if (!slot) throw httpError(404, 'Unknown question.');
    if (isBusy(slot)) return send(res, 200, { ok: true });
    runTask(review, slot, { task: selectionTask(review, slot), schema: SCHEMAS.selection });
    return send(res, 202, { ok: true });
  }

  // POST /api/reviews/:id/chats {thread?, question, quote?, where?, surrounding?}
  // `thread` is an existing key, "term:<term>" or "sel:<id>"; without it a new chat starts.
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
    if (!msg.text && !msg.quote) throw httpError(400, 'Type a question or select some text to ask about.');
    const thread = getThread(review, typeof body.thread === 'string' ? body.thread : '');
    const last = thread.messages[thread.messages.length - 1];
    if (isBusy(last)) throw httpError(409, 'Wait for the current answer before asking the next question.');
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

  throw httpError(404, 'Unknown endpoint.');
}

// Conversations resume their own omp session, so a follow-up sends only the new message
// and the agent still has the files it read. Without a session the history is replayed.
function runChat(review, thread, slot) {
  const file = threadSession(review, thread.key);
  const resumed = review.input.engine === 'omp' && existsSync(file);
  return runTask(review, slot, { task: chatTask(review, thread, { resumed }), schema: SCHEMAS.chat, thread: file });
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
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Set PORT to another port.` : e.message);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`PR Review Agent → http://localhost:${PORT}  (data: ${HOME}, repos: ${REPOS_ROOT}, engine: ${DEFAULT_ENGINE})`);
});

// Kill running agents and write pending state before exiting.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    server.close();
    for (const c of aborts.values()) c.abort();
    await flushSaves();
    process.exit(0);
  });
}
