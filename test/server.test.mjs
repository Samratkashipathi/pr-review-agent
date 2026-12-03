import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDiff } from '../lib/diff.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

let home;
let server;
let base;
let token;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'pr-review-server-'));
  // A fresh update check result keeps the server off the network.
  await writeFile(join(home, 'update-check.json'), JSON.stringify({ at: Date.now(), repoUrl: PKG.repository.url, latest: PKG.version }));
  // A loaded review answered by a fake `claude` that records the prompt it gets.
  await mkdir(join(home, 'reviews'));
  const diff = parseDiff('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+b\n');
  const review = { id: 'r1', rev: 1, createdAt: 1, updatedAt: 1, status: 'ready', log: [], input: { source: 'x', repoPath: '', engine: 'claude', model: '' }, meta: { title: 't' }, workspace: null, diff, sections: {}, terms: {}, blocks: {}, selections: {}, chats: {} };
  await writeFile(join(home, 'reviews', 'r1.json'), JSON.stringify(review));
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), `#!/bin/sh\ncat > "${home}/prompt.txt"\necho '{"total_cost_usd":0,"structured_output":{"answer":"seen","related":[]}}'\n`);
  await chmod(join(bin, 'claude'), 0o755);
  const port = 20000 + Math.floor(Math.random() * 20000);
  server = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: home, PR_REVIEW_HOME: home, PR_REVIEW_REPOS_ROOT: home, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    server.stdout.on('data', (d) => {
      out += d;
      const m = /→ (http:\/\/\S+)/.exec(out);
      if (m) resolve(m[1]);
    });
    server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  const u = new URL(url);
  base = u.origin;
  token = u.searchParams.get('token');
});

after(async () => {
  server?.kill();
  await rm(home, { recursive: true, force: true });
});

test('the server advertises 127.0.0.1, never localhost', () => {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
});

test('the API refuses a request without the sign-in token', async () => {
  for (const path of ['/api/config', '/api/reviews']) assert.equal((await fetch(base + path)).status, 401, path);
  const post = await fetch(`${base}/api/reviews`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":"o/r#1"}' });
  assert.equal(post.status, 401);
  assert.equal((await fetch(`${base}/api/config`, { headers: { 'x-pr-review-token': 'nope' } })).status, 401);
  // A cookie is not a sign-in: browsers send cookies to every 127.0.0.1 port.
  assert.equal((await fetch(`${base}/api/config`, { headers: { cookie: `pr_review_token=${token}` } })).status, 401);
});

test('the token in the x-pr-review-token header opens the API', async () => {
  assert.equal((await fetch(`${base}/api/config`, { headers: { 'x-pr-review-token': token } })).status, 200);
  // The page itself needs no sign-in; it is the same for everyone and reads ?token.
  assert.equal((await fetch(`${base}/?token=${token}`)).status, 200);
});

test('the token file is readable only by its owner', async () => {
  assert.equal((await stat(join(home, 'token'))).mode & 0o077, 0);
  assert.equal((await readFile(join(home, 'token'), 'utf8')).trim(), token);
});

// The smallest valid PNG: a 1×1 transparent pixel.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (body) =>
  fetch(`${base}/api/reviews/r1/chats`, { method: 'POST', headers: { 'x-pr-review-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = (path) => fetch(`${base}/api/reviews/r1${path}`, { headers: { 'x-pr-review-token': token } });

test('a pasted image must really be the image type it claims', async () => {
  const fake = Buffer.from('<svg onload=alert(1)>').toString('base64');
  assert.equal((await post({ question: 'q', images: [{ type: 'image/png', data: fake }] })).status, 400);
  assert.equal((await post({ question: 'q', images: [{ type: 'image/svg+xml', data: fake }] })).status, 400);
  assert.equal((await post({ question: 'q', images: Array(4).fill({ type: 'image/png', data: PNG }) })).status, 400);
});

test('a pasted image is stored, shown back, and handed to the agent as a file to read', async () => {
  const res = await post({ question: 'What is this?', images: [{ type: 'image/png', data: PNG }] });
  assert.equal(res.status, 201);
  const { thread } = await res.json();
  let msgs;
  for (let i = 0; i < 50; i++) {
    msgs = (await (await get('')).json()).chats[thread].messages;
    if (msgs[1].status === 'done' || msgs[1].status === 'error') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(msgs[1].status, 'done', msgs[1].error);
  const [name] = msgs[0].images;
  assert.match(name, /^[a-f0-9]{16}\.png$/);
  assert.equal((await (await get(`/images/${name}`)).json()).url, `data:image/png;base64,${PNG}`);
  assert.ok((await readFile(join(home, 'prompt.txt'), 'utf8')).includes(join(home, 'uploads', 'r1', name)));
  assert.equal((await stat(join(home, 'uploads', 'r1', name))).mode & 0o077, 0);
  // Only stored image names resolve; nothing else under the data folder does.
  assert.equal((await get('/images/..%2F..%2Ftoken')).status, 404);
});
