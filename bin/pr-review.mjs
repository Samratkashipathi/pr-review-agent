#!/usr/bin/env node
// pr-review: starts the PR Review Agent on this machine with your own omp / Claude Code
// login, and opens it in the browser. `pr-review doctor` checks the machine first.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const HELP = `PR Review Agent ${PKG.version}: explains pull requests with your local omp or Claude Code.

Usage
  pr-review [options]     Start it and open it in the browser (or open the one running)
  pr-review open          Open the running one in the browser, signed in, and print its link
  pr-review doctor        Check git, gh and omp/claude on this machine

Options
  --port <n>              Port to use (default: first free port from 4477)
  --repos-root <folder>   Folder holding your local clones (default: saved setting,
                          else the folder around the repo you start it in)
  --engine <omp|claude>   Preferred agent when both are installed
  --no-open               Do not open the browser
  -v, --version           Print the version
  -h, --help              Print this help

Data: ~/.pr-review-agent (reviews, spend log, settings). Set PR_REVIEW_HOME to move it.`;

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'repos-root': { type: 'string' },
      engine: { type: 'string' },
      'no-open': { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(2);
}
const { values: o, positionals } = args;
if (o.help) {
  console.log(HELP);
  process.exit(0);
}
if (o.version) {
  console.log(PKG.version);
  process.exit(0);
}

if (o.port) {
  if (!/^\d+$/.test(o.port) || Number(o.port) < 1 || Number(o.port) > 65535) {
    console.error('--port must be a number from 1 to 65535.');
    process.exit(2);
  }
  process.env.PORT = o.port;
}
if (o['repos-root']) process.env.PR_REVIEW_REPOS_ROOT = resolve(o['repos-root'].replace(/^~(?=$|\/)/, homedir()));
if (o.engine) {
  if (!['omp', 'claude'].includes(o.engine)) {
    console.error('--engine must be omp or claude.');
    process.exit(2);
  }
  process.env.PR_REVIEW_ENGINE = o.engine;
}

const HOME = process.env.PR_REVIEW_HOME || join(homedir(), '.pr-review-agent');

// The sign-in link of the server running on this data folder, or null. The server writes
// <home>/server.json when it starts listening; the token file is readable only by you.
function runningLink() {
  try {
    const { port, pid } = JSON.parse(readFileSync(join(HOME, 'server.json'), 'utf8'));
    process.kill(pid, 0); // throws when that process is gone
    return `http://127.0.0.1:${port}/?token=${readFileSync(join(HOME, 'token'), 'utf8').trim()}`;
  } catch {
    return null;
  }
}

// The sign-in link carries the token, and a command line is visible to every user on the
// machine: the browser opens a page of ours (0600) that redirects to the link instead.
function openBrowser(url) {
  const page = join(HOME, 'open.html');
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${url}"><title>PR Review Agent</title><a href="${url}">Open PR Review Agent</a>\n`, { mode: 0o600 });
  const [cmd, cmdArgs] =
    process.platform === 'darwin' ? ['open', [page]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', page]] : ['xdg-open', [page]];
  spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true })
    .on('error', () => console.log(`Open ${url} in your browser.`))
    .unref();
}

const [command] = positionals;
if (command === 'doctor') {
  const { runChecks, printChecks } = await import('../lib/doctor.mjs');
  const { loadSettings } = await import('../lib/settings.mjs');
  const { reposRoot } = await loadSettings(HOME);
  process.exit(printChecks(runChecks({ reposRoot })) ? 0 : 1);
}
if (command === 'open') {
  const link = runningLink();
  if (!link) {
    console.error('PR Review Agent is not running. Start it with: pr-review');
    process.exit(1);
  }
  console.log(`PR Review Agent → ${link}`);
  if (!o['no-open']) openBrowser(link);
  process.exit(0);
}
if (command) {
  console.error(`Unknown command: ${command}\n\n${HELP}`);
  process.exit(2);
}

// One server per data folder: two would overwrite each other's review files.
const running = !o.port && runningLink();
if (running) {
  console.log(`PR Review Agent is already running → ${running}`);
  if (!o['no-open']) openBrowser(running);
  process.exit(0);
}

const { ready } = await import('../server.mjs');
const url = await ready;
if (!o['no-open']) openBrowser(url);
