import { marked } from '/vendor/marked.esm.js';
import DOMPurify from '/vendor/purify.es.mjs';
import hljs from '/vendor/highlight.min.js';

const PAGES = [
  { id: 'concepts', label: '1. Before you read', section: 'overview' },
  { id: 'flow', label: '2. How it flows', section: 'flow' },
  { id: 'changes', label: '3. What changed', section: 'changes' },
  { id: 'review', label: '4. Code review', section: 'review' },
  { id: 'since', label: '5. Since last review' },
];
const CATEGORY_LABEL = {
  domain: 'Domain',
  code: 'Code',
  data: 'Data',
  infra: 'Infrastructure',
  library: 'Libraries',
  acronym: 'Acronyms',
  concept: 'Concepts',
};

const S = {
  route: { view: 'home' },
  review: null,
  rev: 0,
  pollTimer: null,
  pollFailures: 0,
  ui: {
    diffMode: matchMedia('(max-width: 800px)').matches ? 'unified' : 'split',
    showNotes: true,
    collapsed: null,
    drawer: null,
    jumpTo: null,
  },
};

const $app = document.getElementById('app');
const $head = document.getElementById('pr-head');
const $tabs = document.getElementById('tabs');
const $drawer = document.getElementById('drawer');
const $toasts = document.getElementById('toasts');
const $update = document.getElementById('update-bar');

// An exported review (one HTML file) carries its own data and has no server behind it.
const EXPORT = (() => {
  const el = document.getElementById('pr-review-export');
  return el ? JSON.parse(el.textContent) : null;
})();
// Deleted and exported reviews can be read but run nothing.
const readOnly = () => !!(EXPORT || S.review?.deletedAt);

// ---------- utils ----------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Agent output is untrusted: a PR can steer it. Rendered markdown keeps formatting only:
// no forms, inputs or buttons, none of the data-*/id attributes the page's own handlers act
// on, nothing that hides or reorders text (style, hidden, font colors and sizes, dir,
// bdo/bdi), and only `language-*` classes.
const PURIFY = {
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'option', 'label', 'style', 'link', 'meta', 'font', 'bdo', 'bdi'],
  FORBID_ATTR: ['style', 'id', 'name', 'hidden', 'tabindex', 'accesskey', 'color', 'bgcolor', 'face', 'size', 'dir'],
};
DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
  if (data.attrName === 'class') data.attrValue = data.attrValue.split(/\s+/).filter((c) => /^language-[\w+#.-]+$/.test(c)).join(' ');
});
const md = (s) => DOMPurify.sanitize(marked.parse(String(s ?? '')), PURIFY);
const mdi = (s) => DOMPurify.sanitize(marked.parseInline(String(s ?? '')), PURIFY);
// Agent markdown for the clipboard (e.g. a PR comment): HTML comments and HTML tags outside
// code are dropped, so nothing the page did not show ends up pasted into GitHub. Only real
// HTML tag names count, so `Map<K, V>` or `a<b and c>d` in prose stay as written.
const HTML_TAG =
  /<\/?(?:a|abbr|audio|b|bdi|bdo|blockquote|br|button|center|code|dd|del|details|div|dl|dt|em|embed|font|form|h[1-6]|hr|i|iframe|img|input|ins|kbd|li|link|mark|meta|object|ol|p|picture|pre|q|s|samp|script|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|tr|tt|u|ul|var|video)\b[^>]*>/gi;
const plainMd = (s) =>
  String(s ?? '')
    .split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/<!--[\s\S]*?(-->|$)/g, '').replace(HTML_TAG, '')))
    .join('');
const h = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content;
};
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const numFmt = new Intl.NumberFormat();
const plural = (n, one, many = `${one}s`) => `${numFmt.format(n)} ${n === 1 ? one : many}`;
const cap = (s) => (s ? String(s)[0].toUpperCase() + String(s).slice(1) : '');
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

const usd = (n) => (n > 0 && n < 0.01 ? 'under $0.01' : `$${(n ?? 0).toFixed(2)}`);
const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const tokensOf = (u) => (u ? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0);
// "$0.31 (61K tokens, 85% read from cache)" for one agent run; empty when it was not tracked.
function costText(t) {
  if (typeof t?.costUsd !== 'number') return '';
  const n = tokensOf(t.usage);
  return `${usd(t.costUsd)}${n ? ` (${compact.format(n)} tokens, ${Math.round(((t.usage.cacheRead ?? 0) / n) * 100)}% read from cache)` : ''}`;
}
function duration(t) {
  const s = Math.max(0, Math.round((t.finishedAt - (t.startedAt ?? t.queuedAt)) / 1000));
  return s >= 90 ? `${Math.floor(s / 60)} min ${s % 60} s` : plural(s, 'second');
}
// Agent-written example output: one-liners may use `code` markdown, multi-line stays preformatted.
function outBlock(s, cls = '') {
  const t = String(s ?? '').trim();
  if (!t) return '';
  if (t.includes('\n')) return `<pre class="out ${esc(cls)}">${esc(t.replace(/^```\w*\n?|\n?```$/g, ''))}</pre>`;
  return `<div class="out ${esc(cls)}">${mdi(t)}</div>`;
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// The sign-in token: `pr-review` opens the page with ?token=…; it is kept in this origin's
// localStorage (per host and port) and sent with every API call.
const TOKEN_KEY = 'pr-review:token';
if (!EXPORT) {
  const t = new URLSearchParams(location.search).get('token');
  if (t) {
    localStorage.setItem(TOKEN_KEY, t);
    history.replaceState(null, '', location.pathname + location.hash);
  }
}

async function api(path, opts = {}) {
  if (EXPORT) return exportApi(path, opts);
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'x-pr-review-token': localStorage.getItem(TOKEN_KEY) ?? '', ...(opts.body ? { 'content-type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the PR Review Agent server. Check that it is running.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `The server answered ${res.status}.`, res.status);
  return data;
}

// The few reads an exported review needs; anything else is refused.
function exportApi(path, opts) {
  const r = EXPORT.review;
  const [p, query] = path.split('?');
  if ((opts.method ?? 'GET') === 'GET') {
    if (p === '/config') return { engines: [], allEngines: [], defaultEngine: '', reposRoot: '', version: EXPORT.version };
    if (p === `/reviews/${r.id}`) return Number(new URLSearchParams(query).get('since')) === r.rev ? { rev: r.rev, unchanged: true } : r;
  }
  throw new ApiError('This is an exported copy of a review. It is read-only.', 405);
}

function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  if (kind === 'error') el.setAttribute('role', 'alert');
  el.innerHTML = `<p>${esc(message)}</p><button type="button" class="quiet" aria-label="Dismiss message">Dismiss</button>`;
  el.querySelector('button').addEventListener('click', () => el.remove());
  $toasts.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 12000 : 5000);
}

function elapsed(since) {
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
setInterval(() => {
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = elapsed(Number(el.dataset.since));
}, 1000);

const isActive = (t) => t?.status === 'pending' || t?.status === 'queued' || t?.status === 'running';
const sigOf = (t) => (t ? `${t.status}:${t.startedAt ?? ''}:${t.finishedAt ?? ''}` : 'none');

// Loading, queued, and failed states for one agent task; null once it is done.
function taskState(task, { label, retry = '' }) {
  if (!task || task.status === 'pending') {
    return `<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Waiting for the pull request to load…</p></div>`;
  }
  if (EXPORT && isActive(task)) return '<div class="state" role="status"><p>Still running when this review was exported.</p></div>';
  if (task.status === 'queued') {
    return `<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Waiting for a free agent. Other explanations are running.</p>
      <span class="timer" data-since="${task.queuedAt}">${elapsed(task.queuedAt)}</span></div>`;
  }
  if (task.status === 'running') {
    return `<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>${esc(label)}</p>
      <span class="timer" data-since="${task.startedAt}">${elapsed(task.startedAt)}</span></div>`;
  }
  if (task.status === 'error') {
    if (readOnly()) return `<div class="state" role="status"><p>Not finished: this review was ${EXPORT ? 'exported' : 'deleted'} while the agent was working on it.</p></div>`;
    return `<div class="state failed" role="alert"><div><p><b>The agent stopped before finishing.</b> Run it again; if it keeps failing, the details below say why.</p>
      <details><summary>Error details</summary><pre class="errtext">${esc(task.error)}</pre></details></div>${retry}</div>`;
  }
  return null;
}

const LANG_BY_EXT = {
  go: 'go', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp',
  hpp: 'cpp', cs: 'csharp', php: 'php', sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', yaml: 'yaml',
  json: 'json', md: 'markdown', html: 'xml', xml: 'xml', vue: 'xml', css: 'css', scss: 'scss', tf: 'hcl', hcl: 'hcl',
  toml: 'ini', ini: 'ini', proto: 'protobuf', graphql: 'graphql', dart: 'dart', lua: 'lua',
};
function langFor(path) {
  const base = String(path).split('/').pop().toLowerCase();
  const lang = base === 'dockerfile' ? 'dockerfile' : base === 'makefile' ? 'makefile' : LANG_BY_EXT[base.split('.').pop()];
  return lang && hljs.getLanguage(lang) ? lang : null;
}
// Bidi controls and invisible characters in code are shown as visible markers, so the code
// the reviewer reads is the code that merges (Trojan Source): format and zero-width
// characters, Hangul fillers (valid in identifiers), and Unicode tag characters.
const INVISIBLE = /[\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
const markInvisible = (html) =>
  html.replace(INVISIBLE, (c) => {
    const code = `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    return `<span class="uc" title="Invisible or text-direction character ${code}">⟦${code}⟧</span>`;
  });
function hl(code, lang) {
  if (!lang || !code) return markInvisible(esc(code));
  try {
    return markInvisible(hljs.highlight(code, { language: lang, ignoreIllegals: true }).value);
  } catch {
    return markInvisible(esc(code));
  }
}

function githubLink(file, line) {
  const m = S.review?.meta;
  if (!m?.url || !m.headOid) return null;
  return `https://github.com/${m.owner}/${m.repo}/blob/${m.headOid}/${file.split('/').map(encodeURIComponent).join('/')}${Number.isInteger(line) && line > 0 ? `#L${line}` : ''}`;
}

const COPY_ICON =
  '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>' +
  '<svg class="ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// A small button that copies `text`; `what` names it for screen readers ("Copy file path").
const copyBtn = (text, what) =>
  `<button type="button" class="copy" data-copy="${esc(text)}" aria-label="Copy ${esc(what)}" title="Copy ${esc(what)}">${COPY_ICON}</button>`;

function fileChip(path, line) {
  const link = githubLink(path, line);
  const ref = `${path}${line ? `:${line}` : ''}`;
  const chip = link
    ? `<a class="file-chip" href="${link}" target="_blank" rel="noreferrer" translate="no">${esc(ref)}<span class="sr-only"> (opens GitHub)</span></a>`
    : `<code class="file-chip" translate="no">${esc(ref)}</code>`;
  return `<span class="chip-group">${chip}${copyBtn(ref, 'file path')}</span>`;
}

// A file-path chip that jumps to the file in the diff, with its copy button.
const jumpChip = (path) =>
  `<span class="chip-group"><button type="button" class="file-chip" data-file-jump="${esc(path)}" aria-label="Show ${esc(path)} in the diff" translate="no">${esc(path)}</button>${copyBtn(path, 'file path')}</span>`;

const $live = Object.assign(document.createElement('div'), { className: 'sr-only' });
$live.setAttribute('aria-live', 'polite');
document.body.append($live);

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return toast('The browser blocked clipboard access. Select the text and copy it instead.', 'error');
  }
  btn.classList.add('copied');
  $live.textContent = 'Copied to the clipboard.';
  clearTimeout(btn.copyTimer);
  btn.copyTimer = setTimeout(() => {
    btn.classList.remove('copied');
    $live.textContent = '';
  }, 1500);
}

// Every code or output block gets a copy button, whichever view rendered it.
function addPreCopy(root) {
  const pres = root.matches('pre') ? [root] : root.querySelectorAll('pre');
  for (const pre of pres) {
    if (pre.parentElement?.classList.contains('pre-wrap') || pre.closest('.diagram')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'pre-wrap';
    pre.replaceWith(wrap);
    wrap.append(pre, h(`<button type="button" class="copy" data-copy-pre aria-label="Copy code" title="Copy code">${COPY_ICON}</button>`));
  }
}
new MutationObserver((muts) => {
  for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) addPreCopy(n);
}).observe(document.body, { childList: true, subtree: true });

// Re-renders a keyed region only when its signature changes, so polling does
// not reset scroll position, open details, focus, or in-flight diagram renders.
function region(parent, key, sig, build) {
  let el = parent.querySelector(`:scope > [data-region="${key}"]`);
  if (!el) {
    el = document.createElement('div');
    el.dataset.region = key;
    parent.appendChild(el);
  }
  if (el.dataset.sig === sig) return el;
  el.dataset.sig = sig;
  el.replaceChildren(h(build()));
  return el;
}

// ---------- glossary term linking ----------

let termRe = null;
let termSig = '';
const glossary = () => S.review?.sections?.overview?.data?.glossary ?? [];

function refreshTermRe() {
  const terms = glossary()
    .map((g) => g.term)
    .filter((t) => t && t.length >= 3)
    .sort((a, b) => b.length - a.length);
  const sig = terms.join('\u0000');
  if (sig === termSig) return;
  termSig = sig;
  termRe = terms.length
    ? new RegExp(`(?<![\\w$])(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w$])`, 'g')
    : null;
}

// Turns glossary terms in prose into buttons that open the term panel.
function linkTerms(root) {
  if (!termRe) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.parentElement.closest('pre, a, button, summary, label, textarea, svg, h1, h2, h3, h4, .no-terms')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    termRe.lastIndex = 0;
    if (!termRe.test(text)) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(termRe)) {
      frag.append(text.slice(last, m.index));
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'term';
      btn.dataset.term = m[1];
      btn.textContent = m[1];
      frag.append(btn);
      last = m.index + m[1].length;
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

function linkOnce(el) {
  const key = `${el.dataset.sig}|${termSig}`;
  if (el.dataset.linked === key) return;
  el.dataset.linked = key;
  linkTerms(el);
}

// ---------- routing & polling ----------

function parseRoute() {
  // Review ids are lowercase letters and digits; anything else in the hash is not a review.
  const m = /^#\/r\/([a-z0-9]+)(?=\/|$)(?:\/([^/]+))?/.exec(location.hash);
  if (m) return { view: 'review', id: m[1], page: PAGES.some((p) => p.id === m[2]) ? m[2] : 'concepts' };
  return { view: 'home' };
}

async function onRoute() {
  const prev = S.route;
  S.route = parseRoute();
  clearTimeout(S.pollTimer);
  hideAsk();
  if (S.route.view === 'home') {
    if (EXPORT) return location.replace(`#/r/${EXPORT.review.id}/concepts`);
    S.review = null;
    S.rev = 0;
    closeDrawer();
    renderUpdateBar();
    return renderHome();
  }
  if (prev.id !== S.route.id) {
    S.review = null;
    S.rev = 0;
    S.ui.collapsed = null;
    S.check = null;
    S.checkedFor = null;
    closeDrawer();
    // Orders the home list by last opened; a failure only affects that order.
    if (!EXPORT) api(`/reviews/${S.route.id}/opened`, { method: 'POST', body: {} }).catch(() => {});
  }
  $app.replaceChildren();
  delete $app.dataset.page;
  window.scrollTo(0, 0);
  if (S.review) renderReview();
  await poll();
}

function anyActive(r) {
  if (!r || r.status === 'preparing') return true;
  if ([r.sections, r.terms, r.blocks, r.selections].some((g) => Object.values(g ?? {}).some(isActive))) return true;
  if (Object.values(r.chats ?? {}).some((t) => t.messages.some(isActive))) return true;
  return isActive(r.update) || isActive(r.since?.analysis) || isActive(r.restore);
}

async function poll() {
  clearTimeout(S.pollTimer);
  const id = S.route.id;
  if (!id) return;
  if (document.hidden) {
    S.pollTimer = setTimeout(poll, 5000);
    return;
  }
  try {
    const data = await api(`/reviews/${id}${S.rev ? `?since=${S.rev}` : ''}`);
    if (S.route.id !== id) return;
    if (S.pollFailures) toast('Connected to the server again.');
    S.pollFailures = 0;
    if (!data.unchanged) {
      S.review = data;
      S.rev = data.rev;
      renderReview();
    }
  } catch (e) {
    if (S.route.id !== id) return;
    if (e.status === 404) return renderMissing();
    if (S.pollFailures++ === 0) toast(`${e.message} Retrying…`, 'error');
  }
  const delay = S.pollFailures ? Math.min(30000, 2000 * 2 ** S.pollFailures) : anyActive(S.review) ? 1500 : 15000;
  S.pollTimer = setTimeout(poll, delay);
}

// Re-fetches immediately after the user starts something.
function refresh() {
  S.rev = 0;
  return poll();
}

window.addEventListener('hashchange', onRoute);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.route.id) poll();
});

function renderMissing() {
  $tabs.hidden = true;
  $head.replaceChildren();
  $app.replaceChildren(
    h(`<section class="page narrow"><h1>This review does not exist</h1>
      <p>It may have been deleted. <a href="#/">Start a new review</a>.</p></section>`),
  );
}

// ---------- home ----------

async function renderHome() {
  $tabs.hidden = true;
  document.body.classList.remove('read-only');
  $head.replaceChildren();
  document.title = 'PR Review Agent';
  $app.replaceChildren(h('<section class="page narrow"><div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Loading…</p></div></section>'));
  let config;
  let list;
  try {
    [config, list] = await Promise.all([api('/config'), api('/reviews')]);
  } catch (e) {
    $app.replaceChildren(
      h(`<section class="page narrow"><h1>Review a pull request</h1>
        <div class="state failed" role="alert"><p>${esc(e.message)}</p><button type="button" data-reload-home>Try again</button></div></section>`),
    );
    return;
  }
  const last = JSON.parse(localStorage.getItem('pr-review:last') || '{}');
  const engine = config.engines.includes(last.engine) ? last.engine : config.defaultEngine;
  const rootHint = {
    run: 'Set for this run with --repos-root.',
    saved: 'Saved in ~/.pr-review-agent/config.json.',
    guessed: 'Guessed from where pr-review was started. Save it to keep it.',
  }[config.reposRootSource] ?? '';
  $app.replaceChildren(
    h(`
    <section class="page narrow home" aria-labelledby="home-title">
      <h1 id="home-title">Review a pull request</h1>
      <p class="lede">Paste a pull request. An agent reads the change and the code around it, then explains what you need to know first, how the flow changes, and what every changed line does, with examples.</p>
      ${
        config.engines.length
          ? ''
          : '<div class="state failed" role="alert"><p><b>No agent found on this machine.</b> Install omp or Claude Code, sign in once, then reload this page. <code>pr-review doctor</code> checks everything this tool needs.</p></div>'
      }
      ${
        config.update?.newer
          ? `<p class="update-note">Version ${esc(config.update.latest)} is available (you have ${esc(config.update.current)}). Update with <code>${esc(config.update.install)}</code>${copyBtn(config.update.install, 'update command')}</p>`
          : ''
      }
      <form id="new-review" class="form">
        <div class="field">
          <label for="f-input">Pull request</label>
          <textarea id="f-input" name="input" rows="3" required spellcheck="false" autocomplete="off" aria-describedby="f-input-hint"></textarea>
          <p id="f-input-hint" class="hint">A GitHub link such as <code>https://github.com/org/repo/pull/123</code>, <code>owner/repo#123</code>, or a pasted unified diff.</p>
        </div>
        <details class="options">
          <summary>Agent and repository options</summary>
          <div class="field">
            <label for="f-root">Repositories folder</label>
            <div class="inline-field">
              <input id="f-root" type="text" spellcheck="false" autocomplete="off" value="${esc(config.reposRoot)}" aria-describedby="f-root-hint" />
              <button type="button" data-save-root>Save</button>
            </div>
            <p id="f-root-hint" class="hint">Local clones in this folder are found automatically. ${esc(rootHint)}</p>
          </div>
          <div class="field">
            <label for="f-repo">Local clone</label>
            <input id="f-repo" name="repoPath" type="text" spellcheck="false" autocomplete="off" aria-describedby="f-repo-hint" />
            <p id="f-repo-hint" class="hint">Only if the clone is somewhere else. Needed for <code>#123</code> and for pasted diffs.</p>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="f-engine">Agent</label>
              <select id="f-engine" name="engine">${config.engines
                .map((e) => `<option value="${esc(e)}" ${e === engine ? 'selected' : ''}>${esc(e)}</option>`)
                .join('')}</select>
            </div>
            <div class="field">
              <label for="f-model">Model</label>
              <input id="f-model" name="model" type="text" spellcheck="false" autocomplete="off" value="${esc(last.model ?? '')}" aria-describedby="f-model-hint" />
              <p id="f-model-hint" class="hint">Empty uses the agent's default.</p>
            </div>
          </div>
        </details>
        <p id="form-error" class="field-error" role="alert" hidden></p>
        <div class="actions"><button type="submit" class="primary" ${config.engines.length ? '' : 'disabled'}>Start review</button></div>
        <p class="hint">Runs on this machine with your own ${config.engines.map(esc).join(' or ') || 'agent'} sign-in, your local clones and your local skills. Version ${esc(config.version)}.</p>
      </form>
    </section>
    <section class="page narrow" aria-labelledby="recent-title">
      <h2 id="recent-title" tabindex="-1">Recent reviews</h2>
      ${recentReviewsHtml(list)}
    </section>`),
  );
  document.getElementById('new-review').addEventListener('submit', submitReview);
  fillDisk();
}

// Disk use is measured after the list renders: a checkout takes a moment to measure.
async function fillDisk() {
  const disk = await api('/disk').catch(() => null);
  if (!disk || S.route.view !== 'home') return;
  for (const [id, bytes] of Object.entries(disk.reviews)) {
    const el = document.querySelector(`[data-disk="${CSS.escape(id)}"]`);
    if (el && bytes) {
      el.textContent = `Uses ${fmtBytes(bytes)}`;
      el.hidden = false;
    }
  }
  const note = document.getElementById('disk-note');
  const total = Object.values(disk.reviews).reduce((a, b) => a + b, 0);
  if (!note || !total) return;
  note.innerHTML = `Open reviews use <b>${fmtBytes(total)}</b> of disk, almost all of it a checkout of each PR's code (<code>~/.pr-review-agent/worktrees</code>) plus agent sessions. <b>Delete a review when you're done with it</b>: that frees its checkout and sessions, and keeps its pages, chats and cost readable under “Deleted reviews” (all review records: ${fmtBytes(disk.records)}).${
    disk.clones ? ` Clones the tool made where no local clone was found take ${fmtBytes(disk.clones)} in <code>~/.pr-review-agent/repos</code>; they are shared by reviews and kept.` : ''
  }`;
  note.hidden = false;
}

// Open reviews, then deleted ones: deleting keeps a review's pages, chats and cost.
function recentReviewsHtml(list) {
  const open = list.filter((r) => !r.deletedAt);
  const deleted = list.filter((r) => r.deletedAt);
  const total = list.reduce((a, r) => a + (r.spend?.totalUsd ?? 0), 0);
  const item = (r) => `<li>
    <div class="recent-main">
      <a href="#/r/${r.id}/concepts">${esc(r.title)}</a>
      <p class="meta">${r.repo ? `<span translate="no">${esc(r.repo)}${r.number ? ` #${r.number}` : ''}</span>` : ''}<span>${esc(r.engine)}</span><span>Opened <time datetime="${new Date(r.openedAt).toISOString()}">${dateTimeFmt.format(r.openedAt)}</time></span>${
        r.deletedAt ? `<span>Deleted <time datetime="${new Date(r.deletedAt).toISOString()}">${dateTimeFmt.format(r.deletedAt)}</time></span>` : ''
      }<span class="cost">${r.spend.totalUsd || !r.spend.untracked ? `Cost ${usd(r.spend.totalUsd)}` : 'Cost not tracked'}</span>${r.deletedAt ? '' : `<span data-disk="${esc(r.id)}" hidden></span>`}</p>
    </div>
    ${
      r.deletedAt
        ? `<span class="pill">Deleted</span>
    <button type="button" class="quiet" data-restore-review="${esc(r.id)}" aria-label="Restore review: ${esc(r.title)}">Restore</button>`
        : `<span class="pill ${r.status}">${{ preparing: 'Loading', ready: 'Ready', error: 'Failed' }[r.status] ?? r.status}</span>
    <button type="button" class="quiet danger" data-delete-review="${r.id}" aria-label="Delete review: ${esc(r.title)}">Delete</button>`
    }
  </li>`;
  if (!list.length) return '<p class="empty">No reviews yet. Paste a pull request above to start one.</p>';
  return `<p class="sub">${usd(total)} estimated across ${plural(list.length, 'review')}${deleted.length ? `, ${deleted.length} of them deleted` : ''}${
    list.some((r) => r.spend.untracked) ? ', not counting runs from before cost tracking' : ''
  }.</p>
    ${open.length ? `<p id="disk-note" class="disk-note" hidden></p><ul class="recent">${open.map(item).join('')}</ul>` : '<p class="empty">No open reviews. Paste a pull request above to start one.</p>'}
    ${
      deleted.length
        ? `<details class="deleted-reviews"><summary>Deleted reviews (${deleted.length})</summary>
      <p class="sub">Kept read-only with their pages, chats and cost. Their checked-out code was removed.</p>
      <ul class="recent">${deleted.map(item).join('')}</ul></details>`
        : ''
    }`;
}

async function submitReview(ev) {
  ev.preventDefault();
  const form = ev.target;
  const err = document.getElementById('form-error');
  const f = Object.fromEntries(new FormData(form));
  if (!f.input.trim()) {
    err.textContent = 'Paste a pull request link or a diff.';
    err.hidden = false;
    form.input.focus();
    return;
  }
  localStorage.setItem('pr-review:last', JSON.stringify({ engine: f.engine, model: f.model }));
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  err.hidden = true;
  try {
    const { id } = await api('/reviews', { method: 'POST', body: f });
    location.hash = `#/r/${id}/concepts`;
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    btn.disabled = false;
    btn.textContent = 'Start review';
  }
}

// ---------- review shell ----------

const COST_PARTS = { pages: 'pages', review: 'code review', terms: 'terms', lines: 'line by line', questions: 'code questions', chats: 'chat', updates: 'new commits', setup: 'shared context' };

function renderHeader() {
  const r = S.review;
  const m = r.meta;
  const d = r.diff;
  document.title = `${m.title} | PR Review Agent`;
  const engine = `${esc(r.input.engine)}${r.input.model ? ` (${esc(r.input.model)})` : ''}`;
  const c = r.spend;
  const breakdown = c
    ? Object.entries(c.parts)
        .filter(([, v]) => v > 0)
        .map(([k, v]) => `${COST_PARTS[k] ?? k} ${usd(v)}`)
        .join(', ')
    : '';
  $head.replaceChildren(
    h(`
    <h1 class="pr-title" title="${esc(m.title)}">${m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noreferrer">${esc(m.title)}</a>` : esc(m.title)}</h1>
    <div class="pr-meta">
      ${m.number ? `<span translate="no">${esc(m.owner)}/${esc(m.repo)} #${m.number}${m.url ? copyBtn(m.url, 'pull request link') : ''}</span>` : ''}
      ${m.author ? `<span>by ${esc(m.author)}</span>` : ''}
      ${
        m.baseRef
          ? `<span><code translate="no">${esc(m.headRef)}</code>${copyBtn(m.headRef, 'branch name')} into <code translate="no">${esc(m.baseRef)}</code>${copyBtn(m.baseRef, 'base branch name')}</span>`
          : ''
      }
      ${d ? `<span><b class="add">+${numFmt.format(d.additions)}</b> <b class="del">−${numFmt.format(d.deletions)}</b> in ${plural(d.files.length, 'file')}</span>` : ''}
      <span>${engine}${r.workspace && !r.workspace.missing ? '' : ', diff only'}</span>
      ${c ? `<span class="cost" title="${esc(`Estimated at API prices. ${breakdown}`)}">Est. cost ${usd(c.totalUsd)}${c.untracked ? `, plus ${plural(c.untracked, 'earlier run')} not tracked` : ''}</span>` : ''}
    </div>`),
  );
}

// Each tab carries its page's agent status, so progress is visible from any page.
// The chat button opens the conversation panel from any page.
function renderTabs() {
  $tabs.hidden = false;
  const panelList = S.ui.drawer?.kind === 'list';
  $tabs.replaceChildren(
    h(
      PAGES.filter((p) => p.id !== 'since' || S.review.since).map((p) => {
        const t = p.id === 'since' ? S.review.since.analysis : S.review.sections[p.section];
        const status = isActive(t)
          ? '<span class="spinner sm" aria-hidden="true"></span><span class="sr-only">(working)</span>'
          : t?.status === 'error'
            ? '<span class="tab-flag">failed</span>'
            : isStale(t)
              ? '<span class="tab-flag outdated">outdated</span>'
              : '';
        return `<a href="#/r/${S.review.id}/${p.id}" ${p.id === S.route.page ? 'aria-current="page"' : ''}>${esc(p.label)} ${status}</a>`;
      }).join('') +
        `${EXPORT ? '' : `<a class="tab-action" href="/api/reviews/${encodeURIComponent(S.review.id)}/export" download>Export</a>`}${
          S.review.meta.number ? '<button type="button" class="quiet tab-action" data-check-updates>Check for new commits</button>' : ''
        }${
          readOnly() ? '' : `<button type="button" class="quiet tab-action danger" data-delete-review="${esc(S.review.id)}" title="Done reviewing? Deleting frees its checkout of the code.">Delete</button>`
        }${EXPORT ? '' : `<button type="button" class="chat-toggle" data-open-panel="list" aria-pressed="${panelList}">Chat</button>`}`,
    ),
  );
}

function renderReview() {
  const r = S.review;
  const ro = String(readOnly());
  document.body.classList.toggle('read-only', readOnly());
  // Restored (or deleted) while open: pages and the panel were drawn for the other mode.
  if (document.body.dataset.ro !== ro) {
    document.body.dataset.ro = ro;
    delete $app.dataset.page;
    delete $drawer.dataset.view;
  }
  if (S.ui.restoring === r.id && !isActive(r.restore)) {
    S.ui.restoring = null;
    if (r.restore?.status === 'done') toast('Restored. The agent can run on this review again.');
  }
  refreshTermRe();
  renderHeader();
  renderUpdateBar();
  if (r.status !== 'ready') {
    $tabs.hidden = true;
    delete $app.dataset.page;
    $app.replaceChildren(
      h(`<section class="page narrow">
        ${
          r.status === 'error'
            ? `<div class="state failed" role="alert"><div><p><b>The pull request could not be loaded.</b></p><pre class="errtext">${esc(r.error)}</pre>
                <p><a href="#/">Start a new review</a></p></div></div>`
            : '<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Loading the pull request and checking out its code…</p></div>'
        }
        <h2>Progress</h2>
        <ol class="log">${r.log.map((l) => `<li><time>${new Date(l.at).toLocaleTimeString()}</time> ${esc(l.msg)}</li>`).join('')}</ol>
      </section>`),
    );
    return;
  }
  handleUpdateResult(r);
  if (S.ui.collapsedFor !== r.meta.headOid) {
    S.ui.collapsed = null;
    S.ui.collapsedFor = r.meta.headOid;
  }
  if (r.meta.number && !readOnly() && S.checkedFor !== r.id) {
    S.checkedFor = r.id;
    checkForUpdates({ quiet: true });
  }
  renderTabs();
  if ($app.dataset.page !== S.route.page || $app.dataset.review !== r.id) {
    $app.replaceChildren();
    $app.dataset.page = S.route.page;
    $app.dataset.review = r.id;
  }
  ({ concepts: renderConcepts, flow: renderFlow, changes: renderChanges, review: renderCodeReview, since: renderSince })[S.route.page]();
  renderDrawer();
}

const runSectionBtn = (name, label = 'Run again', cls = '') => `<button type="button" class="${cls}" data-run-section="${name}">${esc(label)}</button>`;

// "Written in 2 min 10 s for $0.31 (…)" under a page, with a button to run it again.
const sectionMeta = (name, t, verb = 'Written') =>
  t?.status === 'done' && t.finishedAt
    ? `<p class="run-meta">${verb} in ${duration(t)}${costText(t) ? ` for ${costText(t)}` : ''}. ${runSectionBtn(name, 'Run again', 'link')}</p>`
    : '';

// ---------- new commits: check, update, and what changed since the last review ----------

const short = (oid) => String(oid ?? '').slice(0, 7);
// A section written for an older head than the one the review now points at.
const isStale = (t) => !!(t?.headOid && S.review?.meta.headOid && t.headOid !== S.review.meta.headOid);

async function checkForUpdates({ quiet = false } = {}) {
  const id = S.review.id;
  try {
    const res = await api(`/reviews/${id}/check`, { method: 'POST', body: {} });
    if (S.review?.id !== id) return;
    S.check = res;
    renderUpdateBar();
    if (!quiet && res.upToDate) toast('No new commits. This review covers the latest code.');
  } catch (e) {
    if (!quiet) toast(e.message, 'error');
  }
}

function renderUpdateBar() {
  const r = S.review;
  let html = '';
  if (EXPORT && S.route.view === 'review') {
    html = `<p><b>Exported ${esc(dateTimeFmt.format(EXPORT.exportedAt))}</b> from PR Review Agent ${esc(EXPORT.version)}. A read-only copy: it shows what had been explained when it was exported.</p>`;
  } else if (r?.deletedAt && S.route.view === 'review') {
    const rs = r.restore;
    html = isActive(rs)
      ? '<span class="spinner sm" aria-hidden="true"></span><p>Restoring: checking out the reviewed commit again…</p>'
      : `<p><b>Deleted ${esc(dateTimeFmt.format(r.deletedAt))}.</b> Read-only: its checkout of the code was removed, so the agent can't run.${
          rs?.status === 'error'
            ? ` <b>Restore failed:</b> ${esc(rs.error)}`
            : ' Restore checks out the reviewed commit again (this takes disk space again) and makes the review editable.'
        }</p><button type="button" data-restore-review="${esc(r.id)}">${rs?.status === 'error' ? 'Try again' : 'Restore'}</button>`;
  } else if (r?.status === 'ready' && S.route.view === 'review') {
    const u = r.update;
    if (u?.status === 'running') {
      html = '<span class="spinner sm" aria-hidden="true"></span><p>Fetching the new commits and comparing them with the reviewed version…</p>';
    } else if (u?.status === 'error' && S.ui.updateErrorSeen !== u.finishedAt) {
      html = `<p><b>The review could not be updated.</b> ${esc(u.error)}</p>
        <button type="button" data-update-review>Try again</button><button type="button" class="quiet" data-dismiss-update="${u.finishedAt}">Dismiss</button>`;
    } else if (S.check && S.check.reviewedOid === r.meta.headOid && !S.check.upToDate) {
      const n = S.check.newCommits;
      html = `<p>${n === null ? 'New commits were pushed since this review.' : `${plural(n, 'new commit')} pushed since this review.`} Only the new changes are analysed.</p>
        <button type="button" class="primary" data-update-review>Review the new commits</button>`;
    }
  }
  if ($update.dataset.sig === html) return;
  $update.dataset.sig = html;
  $update.hidden = !html;
  $update.replaceChildren(h(html));
}

// After an update the user asked for: open page 4, or say there was nothing new.
function handleUpdateResult(r) {
  const u = r.update;
  if (u?.status !== 'done' || S.ui.updateSeen === u.finishedAt) return;
  S.ui.updateSeen = u.finishedAt;
  S.check = null;
  if (!S.ui.updateRequested) return;
  S.ui.updateRequested = false;
  if (u.upToDate) toast('No new commits. This review covers the latest code.');
  else location.hash = `#/r/${r.id}/since`;
}

// Notice at the top of a page whose analysis describes an older commit.
function staleRegion(name, t) {
  region($app, 'stale', `${t?.headOid}|${S.review.meta.headOid}|${t?.status}`, () =>
    isStale(t)
      ? `<section class="page reading"><div class="stale" role="note">
          <p>This page describes commit <code>${short(t.headOid)}</code>. The PR is now at <code>${short(S.review.meta.headOid)}</code>.${
            S.review.since ? ` <a href="#/r/${S.review.id}/since">5. Since last review</a> explains only the new changes.` : ''
          }</p>
          ${runSectionBtn(name, 'Re-run for the latest commit')}
        </div></section>`
      : '',
  );
}

function renderSince() {
  const r = S.review;
  const s = r.since;
  if (!s) {
    region($app, 'since-none', 'none', () => '<section class="page reading"><p class="empty">No new commits have been reviewed yet. Use “Check for new commits” at the top.</p></section>');
    return;
  }
  const t = s.analysis;
  const sig = `${s.toOid}|${sigOf(t)}`;
  linkOnce(region($app, 'since-summary', sig, () => sinceSummaryHtml(s, t)));
  if (!s.diff.files.length) return;
  const src = diffSource('since');
  const diffEl = region($app, 'since-diff', `${r.id}|${S.ui.diffMode}|${sig}`, () => renderDiffTool(src));
  fillNotes(diffEl, src);
}

function sinceSummaryHtml(s, t) {
  const whatOf = (sha) => t?.data?.commits?.find((c) => c.sha && (sha.startsWith(c.sha) || c.sha.startsWith(sha.slice(0, 7))))?.what;
  const head = `
    <section class="page reading" aria-labelledby="h-since">
      <h2 id="h-since">Since last review</h2>
      <p class="sub">From <code>${short(s.fromOid)}</code> to <code>${short(s.toOid)}</code>, updated ${dateFmt.format(s.at)}.${
        s.diff.files.length ? ` ${plural(s.diff.files.length, 'file')} changed: <b class="add">+${s.diff.additions}</b> <b class="del">−${s.diff.deletions}</b>.` : ''
      }</p>
      ${s.rebased ? '<p class="stale">The branch was rebased or force-pushed. The comparison covers only files this PR touches, so changes that came from the new base are left out.</p>' : ''}
      ${s.merged && s.diff.files.length ? '<p class="stale">A merge from another branch is among the new commits. Its changes to this PR\'s files are included below.</p>' : ''}
      ${
        s.commits.length
          ? `<h3>New commits</h3><ol class="commits">${s.commits
              .map((c) => {
                const what = whatOf(c.sha);
                return `<li><code translate="no">${short(c.sha)}</code>${copyBtn(c.sha, 'commit SHA')} <span>${esc(c.title)}</span> <span class="sub">${esc(c.author)}</span>${what ? `<p class="sub">${mdi(what)}</p>` : ''}</li>`;
              })
              .join('')}</ol>`
          : ''
      }
    </section>`;
  if (!s.diff.files.length) {
    return `${head}<section class="page reading"><p class="empty">The new commits change no file in this PR, for example a merge of the base branch.</p></section>`;
  }
  const pending = taskState(t, { label: 'Reviewing only the new changes…', retry: '<button type="button" data-since-retry>Run again</button>' });
  if (pending) return `${head}<section class="page reading">${pending}</section>`;
  const d = t.data;
  const word = { resolved: 'Resolved', partly: 'Partly', open: 'Still open' };
  const tone = { resolved: 'low', partly: 'medium', open: 'high' };
  return `${head}
    <section class="page reading" aria-labelledby="h-since-what"><h2 id="h-since-what">What the new commits do</h2><div class="md prose">${md(d.summary)}</div></section>
    ${
      d.addressed.length
        ? `<section class="page reading" aria-labelledby="h-addressed"><h2 id="h-addressed">Concerns from the last review</h2><ul class="risks">${d.addressed
            .map(
              (a) => `<li><span class="risk ${tone[a.status] ?? 'medium'}">${word[a.status] ?? esc(a.status)}</span>
                <div><p>${mdi(a.concern)}</p><p class="sub">${mdi(a.evidence)}</p></div></li>`,
            )
            .join('')}</ul></section>`
        : ''
    }
    <section class="page reading" aria-labelledby="h-newrisk"><h2 id="h-newrisk">New risks</h2>${
      d.new_risks.length
        ? `<ul class="risks">${d.new_risks
            .map(
              (x) => `<li><span class="risk ${esc(x.severity)}">${esc(cap(x.severity))}</span>
                <div><p>${mdi(x.risk)}</p><p class="sub">${mdi(x.mitigation)}</p></div></li>`,
            )
            .join('')}</ul>`
        : '<p class="empty">The agent flagged no new risks.</p>'
    }</section>`;
}

// ---------- page 1: before you read ----------

function renderConcepts() {
  const t = S.review.sections.overview;
  staleRegion('overview', t);
  const sig = sigOf(t);
  const pending = taskState(t, { label: 'Reading the PR and the code it touches…', retry: runSectionBtn('overview') });
  if (pending) {
    region($app, 'overview-state', sig, () => `<section class="page reading">${pending}</section>`);
    return;
  }
  $app.querySelector(':scope > [data-region="overview-state"]')?.remove();
  const o = t.data;
  const prereqEl = region($app, 'summary', sig, () => `
    ${
      o.eli5
        ? `<section class="page reading" aria-labelledby="h-eli5">
      <h2 id="h-eli5">In plain words</h2>
      <div class="eli5 md prose">${md(o.eli5)}</div>
    </section>`
        : ''
    }
    <section class="page reading" aria-labelledby="h-what">
      <h2 id="h-what">What this PR does</h2>
      <p class="purpose">${mdi(o.purpose)}</p>
      <div class="md prose">${md(o.summary)}</div>
      <div class="risk-line"><span class="risk ${esc(o.risk_level)}">${esc(cap(o.risk_level))} risk</span><div class="md">${md(o.risk_reason)}</div></div>
    </section>
    <section class="page reading" aria-labelledby="h-pre">
      <h2 id="h-pre">Know this first</h2>
      <p class="sub">Background the diff assumes. Each one ends with a worked example from this codebase.</p>
      ${
        o.prerequisites.length
          ? o.prerequisites
              .map(
                (p, i) => `
        <details class="prereq" ${i === 0 ? 'open' : ''}>
          <summary>${mdi(p.title)}</summary>
          <div class="prereq-body">
            <div class="md prose">${md(p.explanation)}</div>
            ${p.example ? `<div class="example"><p class="example-label">Example</p><div class="md">${md(p.example)}</div></div>` : ''}
            <p class="why"><b>Why it matters here.</b> ${mdi(p.why_it_matters)}</p>
            ${p.related_files?.length ? `<p class="files"><span class="sr-only">Related files:</span>${p.related_files.map((f) => fileChip(f)).join('')}</p>` : ''}
          </div>
        </details>`,
              )
              .join('')
          : '<p class="empty">The agent found no background you need before reading this diff.</p>'
      }
    </section>`);
  const termStates = Object.entries(S.review.terms)
    .map(([k, v]) => `${k}:${v.status}`)
    .join(',');
  const glossEl = region($app, 'glossary', `${sig}|${termStates}`, () => {
    const cats = [...new Set(o.glossary.map((g) => g.category))];
    return `
    <section class="page" aria-labelledby="h-terms">
      <div class="narrow-head">
        <h2 id="h-terms">Words you'll see</h2>
        <p class="sub">Open a term to see what it means here, real examples, and every place the code uses it.</p>
      </div>
      ${
        o.glossary.length
          ? cats
              .map(
                (c) => `
        <h3 class="cat">${esc(CATEGORY_LABEL[c] ?? c)}</h3>
        <ul class="terms">${o.glossary
          .filter((g) => g.category === c)
          .map(
            (g) => `
          <li class="term-card no-terms">
            <h4><button type="button" class="term-open" data-term="${esc(g.term)}" translate="no">${esc(g.term)}</button>${copyBtn(g.term, `term ${g.term}`)}</h4>
            <p>${mdi(g.short_definition)}</p>
            ${g.example ? `<div class="ex md">${md(g.example)}</div>` : ''}
            ${termBadge(g.term)}
          </li>`,
          )
          .join('')}</ul>`,
              )
              .join('')
          : '<p class="empty">The agent listed no unfamiliar terms for this PR.</p>'
      }
    </section>
    ${readingOrderHtml('h-order')}
    <section class="page reading">${sectionMeta('overview', t)}</section>`;
  });
  linkOnce(prereqEl);
  linkOnce(glossEl);
}

// ---------- page 4: code review against the team's skills ----------

const VERDICT = { approve: ['Approve', 'low'], comment: ['Comment', 'medium'], request_changes: ['Request changes', 'high'] };
const FINDING_TONE = { blocker: 'high', major: 'high', minor: 'medium', nit: 'low' };

// A finding as markdown, ready to paste as a PR review comment.
const findingMarkdown = (f) =>
  [
    `**${cap(f.severity)}: ${plainMd(f.title)}**`,
    f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`${f.rule && f.rule !== 'general' ? ` (${f.rule})` : ''}` : '',
    plainMd(f.detail),
    f.suggestion ? `**Suggested fix**\n\n${plainMd(f.suggestion)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

const IMPROVEMENT_KIND = { design: 'Design', simplification: 'Simpler', reuse: 'Reuse', performance: 'Performance', robustness: 'Robustness', testing: 'Tests', api: 'API' };
const EFFORT_TONE = { small: 'low', medium: 'medium', large: 'high' };
// A suggested improvement as markdown, ready to paste as a PR review comment.
const improvementMarkdown = (x) =>
  [
    `**Suggestion (${(IMPROVEMENT_KIND[x.kind] ?? cap(x.kind)).toLowerCase()}): ${plainMd(x.title)}**`,
    x.files?.length ? x.files.map((p) => `\`${p}\``).join(', ') : '',
    x.current ? `**Now:** ${plainMd(x.current)}` : '',
    plainMd(x.proposal),
    x.benefit ? `**Why:** ${plainMd(x.benefit)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

// Better designs and fixes that are not defects.
function improvementsHtml(list) {
  if (!list) return '<p class="empty">This review ran before design suggestions were added; run it again to get them.</p>';
  if (!list.length) return '<p class="empty">No design changes suggested.</p>';
  return `<ul class="risks findings">${list
    .map(
      (x) => `<li><span class="risk ${EFFORT_TONE[x.effort] ?? 'medium'}" title="Size of the change">${esc(cap(x.effort))}</span>
        <div>
          <p class="finding-title"><b>${mdi(x.title)}</b>${copyBtn(improvementMarkdown(x), 'suggestion as a PR comment')}</p>
          <p class="files">${(x.files ?? []).map((p) => fileChip(p)).join('')}<span class="rule" translate="no">${esc(IMPROVEMENT_KIND[x.kind] ?? x.kind)}</span></p>
          ${x.current ? `<div class="md prose"><p class="example-label">Now</p>${md(x.current)}</div>` : ''}
          <div class="example"><p class="example-label">Better</p><div class="md">${md(x.proposal)}</div></div>
          ${x.benefit ? `<div class="md prose"><p class="example-label">Why it is better</p>${md(x.benefit)}</div>` : ''}
        </div></li>`,
    )
    .join('')}</ul>`;
}

function renderCodeReview() {
  const r = S.review;
  const t = r.sections.review;
  staleRegion('review', t);
  if (!t && !readOnly()) loadSkills();
  const k = S.skills?.id === r.id ? S.skills.state : '';
  const el = region($app, 'review', `${sigOf(t)}|${k}`, () => {
    if (!t) return reviewIntroHtml();
    const pending = taskState(t, { label: 'Reading the skills that apply and checking the code against them…', retry: runSectionBtn('review') });
    if (pending) return `<section class="page reading">${pending}</section>`;
    return reviewResultHtml(t);
  });
  linkOnce(el);
}

// The skills and rules files the review would check, shown before it runs.
async function loadSkills() {
  const id = S.review.id;
  if (S.skills?.id === id) return;
  S.skills = { id, state: 'loading' };
  try {
    S.skills = { id, state: 'done', ...(await api(`/reviews/${id}/skills`)) };
  } catch (e) {
    S.skills = { id, state: 'error', error: e.message };
  }
  if (S.review?.id === id && S.route.page === 'review') renderCodeReview();
}

function reviewIntroHtml() {
  if (readOnly()) return '<section class="page reading" aria-labelledby="h-cr"><h2 id="h-cr">Code review</h2><p class="empty">The code review was not run for this review.</p></section>';
  const k = S.skills;
  let found = '<p class="sub">Finding skills…</p>';
  if (k?.state === 'error') found = `<p class="field-error">${esc(k.error)}</p>`;
  if (k?.state === 'done') {
    const repo = k.skills.filter((s) => s.source === 'repo').length;
    found = `<p>Found ${plural(repo, 'skill')} in the repo, ${plural(k.skills.length - repo, 'global skill')} and ${plural(k.rules.length, 'rules file')}.</p>
      <details class="skill-list"><summary>Show them</summary><ul>${k.skills
        .map((s) => `<li><span class="pill">${esc(s.source)}</span> <b translate="no">${esc(s.name)}</b> <span class="sub">${esc(clip(s.description, 180))}</span></li>`)
        .join('')}${k.rules.map((p) => `<li><span class="pill">rules</span> <code translate="no">${esc(p)}</code></li>`).join('')}</ul></details>`;
  }
  return `<section class="page reading" aria-labelledby="h-cr"><div class="cta">
    <h2 id="h-cr">Code review</h2>
    <p>The agent goes through every skill and rules file below, reads the ones that apply to this PR in full, and checks the code against them. It reports each problem with its file, line, the rule it breaks and the code that fixes it, and suggests better designs: code to reuse, simpler or sturdier approaches, missing tests. It runs only when you ask.</p>
    <p class="sub">The skills come from this repo and from this machine (<code>~/.agents/skills</code>, <code>~/.claude/skills</code>, <code>~/.omp/agent/skills</code>), so two people can get different reviews of the same PR.</p>
    ${found}
    ${runSectionBtn('review', 'Run code review', 'primary')}
  </div></section>`;
}

// Changed files whose diff the code review's agent was not shown (generated-looking path,
// binary, or over the size limit). The prompt tells it to read them; this says so here too.
function notShownNote(list) {
  if (!list?.length) return '';
  const WHY = { generated: 'looks generated', binary: 'binary', size: 'too large for the prompt' };
  return `<details class="skill-list"><summary>The agent was not shown the changes of ${plural(list.length, 'file')} in the diff; it was told to read them from the checkout</summary><ul>${list
    .map((o) => `<li><code translate="no">${esc(o.path)}</code> <span class="sub">${esc(WHY[o.why] ?? o.why)}</span></li>`)
    .join('')}</ul></details>`;
}

function reviewResultHtml(t) {
  const d = t.data;
  const [verdict, tone] = VERDICT[d.verdict] ?? [cap(d.verdict), 'medium'];
  const inDiff = new Set(S.review.diff.files.map((f) => f.path));
  const applied = d.skills.filter((s) => s.applies).length;
  return `
    <section class="page reading" aria-labelledby="h-cr">
      <h2 id="h-cr">Code review</h2>
      <div class="risk-line"><span class="risk ${tone}">${esc(verdict)}</span><div class="md">${md(d.summary)}</div></div>
      ${notShownNote(t.notShown)}
    </section>
    <section class="page reading" aria-labelledby="h-find">
      <h2 id="h-find">Findings</h2>
      ${
        d.findings.length
          ? `<ul class="risks findings">${d.findings
              .map(
                (f) => `<li><span class="risk ${FINDING_TONE[f.severity] ?? 'medium'}">${esc(cap(f.severity))}</span>
          <div>
            <p class="finding-title"><b>${mdi(f.title)}</b>${copyBtn(findingMarkdown(f), 'finding as a PR comment')}</p>
            <p class="files">${f.file ? fileChip(f.file, f.line || undefined) : ''}${
              inDiff.has(f.file) ? `<button type="button" class="quiet" data-file-jump="${esc(f.file)}">Show in diff</button>` : ''
            }<span class="rule" translate="no">${esc(f.rule)}</span></p>
            <div class="md prose">${md(f.detail)}</div>
            ${f.suggestion ? `<div class="example"><p class="example-label">Suggested fix</p><div class="md">${md(f.suggestion)}</div></div>` : ''}
          </div></li>`,
              )
              .join('')}</ul>`
          : '<p class="empty">No problems found against the skills and rules checked.</p>'
      }
    </section>
    <section class="page reading" aria-labelledby="h-better">
      <h2 id="h-better">Better design</h2>
      <p class="sub">Not problems: ways the PR could do the same thing better. The badge is the size of the change.</p>
      ${improvementsHtml(d.improvements)}
    </section>
    <section class="page reading" aria-labelledby="h-skills">
      <h2 id="h-skills">Skills checked</h2>
      <p class="sub">${applied} of ${plural(d.skills.length, 'skill and rules file', 'skills and rules files')} applied to this PR. Skills come from the repo and from the machine that ran the review.</p>
      <div class="table-wrap"><table class="grid"><thead><tr><th scope="col">Skill or rules file</th><th scope="col">Source</th><th scope="col">Applies</th><th scope="col">Why</th></tr></thead><tbody>
      ${[...d.skills]
        .sort((a, b) => b.applies - a.applies)
        .map((s) => `<tr><th scope="row" translate="no">${esc(s.name)}</th><td>${esc(s.source)}</td><td>${s.applies ? 'Yes' : 'No'}</td><td>${mdi(s.why)}</td></tr>`)
        .join('')}
      </tbody></table></div>
      ${sectionMeta('review', t, 'Reviewed')}
    </section>`;
}

function termBadge(term) {
  const t = S.review.terms[term];
  if (!t) return '';
  if (isActive(t)) return '<p class="badge working">Exploring the code…</p>';
  return t.status === 'done' ? '<p class="badge done">Explored</p>' : '<p class="badge failed">Exploring failed</p>';
}

// ---------- side panel: term, code question or chat, docked beside the page ----------
// Every view except the list has a conversation underneath for follow-up questions.

const threadKey = (dr) => (dr.kind === 'term' ? `term:${dr.key}` : dr.kind === 'sel' ? `sel:${dr.key}` : dr.kind === 'chat' ? dr.key : null);
const viewForThread = (key) =>
  key.startsWith('term:') ? { kind: 'term', key: key.slice(5) } : key.startsWith('sel:') ? { kind: 'sel', key: key.slice(4) } : { kind: 'chat', key };

async function openTerm(term) {
  openPanel({ kind: 'term', key: term });
  if (readOnly()) return; // show what was explored before
  try {
    await api(`/reviews/${S.review.id}/terms`, { method: 'POST', body: { term } });
  } catch (e) {
    toast(e.message, 'error');
  }
  refresh();
}

function openSelection(sid) {
  openPanel({ kind: 'sel', key: sid });
}

let panelOpener = null;
function openPanel(view, { focus = true, opener = null } = {}) {
  if (!$drawer.open) {
    panelOpener = opener ?? (document.activeElement?.closest('.ask-pop') ? null : document.activeElement);
    $drawer.show();
    document.body.classList.add('panel-open');
  }
  S.ui.drawer = view;
  renderDrawer();
  if (S.review?.status === 'ready') renderTabs();
  if (focus) $drawer.querySelector('#drawer-title')?.focus({ preventScroll: true });
}

function closeDrawer() {
  if (!$drawer.open) return;
  $drawer.close();
}

$drawer.addEventListener('close', () => {
  S.ui.drawer = null;
  delete $drawer.dataset.view;
  document.body.classList.remove('panel-open');
  if (S.review?.status === 'ready' && S.route.view === 'review') renderTabs();
  if (panelOpener?.isConnected) panelOpener.focus({ preventScroll: true });
  panelOpener = null;
});

function panelTitle(dr) {
  if (dr.kind === 'term') return `<code translate="no">${esc(dr.key)}</code>`;
  if (dr.kind === 'sel') {
    const s = S.review.selections?.[dr.key];
    return s ? `<span translate="no">${esc(s.file.split('/').pop())}</span>, ${selRange(s)}` : 'Your question';
  }
  if (dr.kind === 'list') return 'Chat about this PR';
  const first = S.review.chats?.[dr.key]?.messages[0];
  return esc(clip(first?.text || first?.quote || 'Conversation', 90));
}

// Rebuilds the panel frame only when the view changes, so polling never wipes what
// the user is typing; the base content and the conversation re-render independently.
function renderDrawer() {
  const dr = S.ui.drawer;
  if (!dr || !S.review || !$drawer.open) return;
  const key = threadKey(dr);
  const viewId = `${dr.kind}|${dr.key ?? ''}`;
  let fresh = false;
  if ($drawer.dataset.view !== viewId) {
    $drawer.dataset.view = viewId;
    $drawer.replaceChildren(h(`${drawerHead(panelTitle(dr), dr.kind !== 'list' && !EXPORT)}<div class="drawer-body"></div>${EXPORT ? '' : composerHtml(dr, key)}`));
    fresh = true;
  }
  const body = $drawer.querySelector('.drawer-body');
  if (dr.kind === 'list') {
    linkOnce(region(body, 'base', chatListSig(), chatListHtml));
  } else if (dr.kind !== 'chat') {
    const task = dr.kind === 'term' ? S.review.terms[dr.key] : S.review.selections?.[dr.key];
    linkOnce(region(body, 'base', `${sigOf(task)}|${termSig}`, () => (dr.kind === 'term' ? termBaseHtml(dr.key, task) : selectionBaseHtml(dr.key, task))));
  }
  const th = key ? S.review.chats?.[key] : null;
  const msgs = th?.messages ?? [];
  const last = msgs[msgs.length - 1];
  linkOnce(region(body, 'thread', `${msgs.length}|${sigOf(last)}|${termSig}`, () => threadHtml(dr, th)));
  loadChatImages(body);
  const prev = Number(body.dataset.count || 0);
  body.dataset.count = String(msgs.length);
  if ((fresh && dr.kind === 'chat') || (S.ui.scrollThread && msgs.length > prev)) {
    S.ui.scrollThread = false;
    body.scrollTop = body.scrollHeight;
  }
  const send = $drawer.querySelector('form.chat-form button[type="submit"]');
  if (send && !send.dataset.sending) send.disabled = isActive(last);
}

const drawerHead = (title, withList) => `
  <header class="drawer-head">
    <h2 id="drawer-title" tabindex="-1">${title}</h2>
    <div class="head-actions">
      ${withList ? '<button type="button" class="quiet" data-open-panel="list">All chats</button>' : ''}
      <button type="button" class="quiet" data-close-drawer>Close</button>
    </div>
  </header>`;

function composerHtml(dr, key) {
  const label =
    dr.kind === 'list'
      ? 'Ask anything about this PR'
      : dr.kind === 'term'
        ? `Ask about ${dr.key}`
        : dr.kind === 'sel'
          ? 'Ask a follow-up about these lines'
          : 'Ask a follow-up';
  return `<form class="chat-form" data-thread="${esc(key ?? '')}">
    <label for="chat-q">${esc(label)}</label>
    <textarea id="chat-q" name="q" rows="2" required></textarea>
    <div class="chat-images" hidden></div>
    <div class="chat-actions"><p class="hint">Select text to quote it. Paste or drop an image (up to 3). ⌘ Enter sends.</p><button type="submit" class="primary">Send</button></div>
  </form>`;
}

// Images pasted or dropped into a composer, sent with its next message.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
function addImages(form, files) {
  const imgs = (form.images ??= []);
  for (const file of files) {
    if (imgs.length >= MAX_IMAGES) return toast(`Attach at most ${MAX_IMAGES} images to one message.`, 'error');
    if (file.size > MAX_IMAGE_BYTES) {
      toast('Each image must be 4 MB or smaller.', 'error');
      continue;
    }
    const entry = { type: file.type, url: '' };
    imgs.push(entry);
    const reader = new FileReader();
    reader.onload = () => {
      entry.url = reader.result;
      renderComposerImages(form);
    };
    reader.readAsDataURL(file);
  }
}
function renderComposerImages(form) {
  const imgs = form.images ?? [];
  const tray = form.querySelector('.chat-images');
  tray.hidden = !imgs.length;
  tray.replaceChildren(
    h(
      imgs
        .map((img, i) => `<span class="chat-thumb">${img.url ? `<img src="${esc(img.url)}" alt="Pasted image ${i + 1}">` : ''}<button type="button" class="quiet" data-remove-image="${i}" aria-label="Remove image ${i + 1}">×</button></span>`)
        .join(''),
    ),
  );
  // A message may be only images: the text box is then optional.
  form.q.required = !form.replyQuote && !imgs.length;
}
const chatImageFiles = (items) => [...(items ?? [])].filter((i) => i.kind === 'file' && IMAGE_TYPES.includes(i.type)).map((i) => i.getAsFile());
document.addEventListener('paste', (ev) => {
  const form = ev.target.closest?.('form.chat-form');
  const files = form ? chatImageFiles(ev.clipboardData?.items) : [];
  if (!files.length) return;
  ev.preventDefault();
  addImages(form, files);
});
document.addEventListener('dragover', (ev) => {
  if (ev.target.closest?.('form.chat-form') && [...(ev.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) ev.preventDefault();
});
document.addEventListener('drop', (ev) => {
  const form = ev.target.closest?.('form.chat-form');
  const files = form ? chatImageFiles(ev.dataTransfer?.items) : [];
  if (!files.length) return;
  ev.preventDefault();
  addImages(form, files);
});

// Pasted images in a conversation: fetched through the API (it needs the sign-in header)
// and shown as data: URLs, cached per image.
const imageUrls = new Map();
function loadChatImages(root) {
  for (const img of root.querySelectorAll('img[data-chat-image]:not([src])')) {
    const name = img.dataset.chatImage;
    const url = imageUrls.get(name) ?? api(`/reviews/${S.review.id}/images/${encodeURIComponent(name)}`).then((r) => r.url);
    imageUrls.set(name, url);
    Promise.resolve(url).then(
      (u) => img.setAttribute('src', u),
      () => img.replaceWith(h('<span class="sub">(image no longer stored)</span>')),
    );
  }
}

const runMeta = (t, retryAttr) =>
  `<p class="run-meta">Answered in ${duration(t)}${costText(t) ? ` for ${costText(t)}` : ''}. <button type="button" class="link" ${retryAttr}>Run again</button></p>`;

const relatedList = (items) =>
  items?.length ? `<ul class="related">${items.map((r) => `<li>${fileChip(r.file, r.line)} ${mdi(r.why)}</li>`).join('')}</ul>` : '';

function threadHtml(dr, th) {
  const msgs = th?.messages ?? [];
  if (!msgs.length) {
    return dr.kind === 'chat' ? '<p class="empty">No messages yet.</p>' : '';
  }
  const items = msgs.map((m, i) => {
    if (m.role === 'user') {
      return `<li class="msg user"><p class="who">You</p>
        ${m.quote ? `<blockquote class="quote"><p>${esc(m.quote)}</p>${m.where ? `<footer>${esc(m.where)}</footer>` : ''}</blockquote>` : ''}
        ${m.images?.length ? `<div class="msg-images">${m.images.map((n, j) => `<img data-chat-image="${esc(n)}" alt="Pasted image ${j + 1}">`).join('')}</div>` : ''}
        ${m.text ? `<p class="ask">${esc(m.text)}</p>` : ''}</li>`;
    }
    const retry = i === msgs.length - 1 ? `<button type="button" data-chat-retry="${esc(th.key)}">Run again</button>` : '';
    const state = taskState(m, { label: 'Reading the code to answer…', retry });
    return `<li class="msg agent"><p class="who">Agent${m.status === 'done' ? copyBtn(plainMd(m.data.answer), 'answer') : ''}</p>${
      state ?? `<div class="md">${md(m.data.answer)}</div>${relatedList(m.data.related)}${costText(m) ? `<p class="run-meta">${costText(m)}</p>` : ''}`
    }</li>`;
  });
  const heading = dr.kind === 'chat' ? '<h3 id="thread-h" class="sr-only">Conversation</h3>' : '<h3 id="thread-h">Follow-up questions</h3>';
  return `<section class="dsec thread" aria-labelledby="thread-h">${heading}<ol class="msgs">${items.join('')}</ol></section>`;
}

// Every conversation in this review: code questions, term follow-ups and free chats.
function chatEntries() {
  const r = S.review;
  const status = (t) => ({ done: 'Answered', error: 'Failed', running: 'Working', queued: 'Waiting', pending: 'Waiting' })[t?.status] ?? '';
  const out = [];
  for (const [sid, s] of Object.entries(r.selections ?? {})) {
    const th = r.chats?.[`sel:${sid}`];
    out.push({
      view: `sel|${sid}`,
      title: s.question || 'Explain these lines',
      sub: `${s.file.split('/').pop()}, ${selRange(s)}${th ? `, ${plural(th.messages.length / 2, 'follow-up')}` : ''}`,
      status: status(th ? th.messages[th.messages.length - 1] : s),
      at: th?.updatedAt ?? s.createdAt,
    });
  }
  for (const th of Object.values(r.chats ?? {})) {
    if (th.kind === 'sel') continue;
    const first = th.messages[0];
    out.push({
      view: th.kind === 'term' ? `term|${th.ref}` : `chat|${th.key}`,
      title: th.kind === 'term' ? `About ${th.ref}` : clip(first?.text || first?.quote || 'Conversation', 120),
      sub: th.kind === 'term' ? plural(th.messages.length / 2, 'question') : first?.quote ? `Quoted from ${first.where || 'the page'}` : 'Question about the PR',
      status: status(th.messages[th.messages.length - 1]),
      at: th.updatedAt,
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

const chatListSig = () => chatEntries().map((e) => `${e.view}:${e.status}:${e.at}`).join(',');

function chatListHtml() {
  const entries = chatEntries();
  if (!entries.length) {
    return `<p class="empty">No conversations yet. Ask anything below, select text on any page to ask about it, or select code in the diff.</p>`;
  }
  return `<ul class="qlist">${entries
    .map(({ view, title, sub, status }) => {
      const [kind, ...rest] = view.split('|');
      return `<li><button type="button" class="link" data-open-panel="${kind}" data-key="${esc(rest.join('|'))}">${esc(title)}</button>
        <span class="sub">${esc(sub)}</span>${status ? `<span class="pill">${status}</span>` : ''}</li>`;
    })
    .join('')}</ul>`;
}

function termBaseHtml(term, t) {
  const g = glossary().find((x) => x.term === term);
  const state = taskState(t, {
    label: `Searching the codebase for ${term}…`,
    retry: `<button type="button" data-term-retry="${esc(term)}">Run again</button>`,
  });
  const d = t?.data;
  return `
    ${
      g
        ? `<section class="dsec"><div class="md">${md(g.short_definition)}</div>
          ${g.example ? `<div class="example"><p class="example-label">Example</p><div class="md">${md(g.example)}</div></div>` : ''}
          <p><b>In this PR.</b> ${mdi(g.in_this_pr)}</p></section>`
        : ''
    }
    ${
      state ??
      `
      <section class="dsec"><h3>What it means here</h3><div class="md">${md(d.meaning)}</div></section>
      <section class="dsec"><h3>How the code uses it</h3><div class="md">${md(d.how_it_is_used)}</div></section>
      ${
        d.examples?.length
          ? `<section class="dsec"><h3>Examples</h3>${d.examples
              .map(
                (x) => `<div class="example">
                  <p class="example-label">${esc(x.title)}${x.file ? ` ${fileChip(x.file)}` : ''}</p>
                  <pre class="snippet"><code>${hl(x.code, langFor(x.file ?? ''))}</code></pre>
                  <div class="md">${md(x.explanation)}</div>
                </div>`,
              )
              .join('')}</section>`
          : ''
      }
      <section class="dsec"><h3>Where it appears</h3>
        ${
          d.usages.length
            ? `<table class="usages"><caption class="sr-only">Places in the code that use ${esc(term)}</caption>
              <thead><tr><th scope="col">Location</th><th scope="col">Code</th></tr></thead><tbody>${d.usages
                .map(
                  (u) => `<tr><td>${fileChip(u.file, u.line)}<p class="role">${esc(u.role)}</p></td>
                    <td><pre class="snippet"><code>${hl(u.snippet, langFor(u.file))}</code></pre></td></tr>`,
                )
                .join('')}</tbody></table>`
            : '<p class="empty">The agent found no uses outside this PR.</p>'
        }
      </section>
      <section class="dsec"><h3>How values flow</h3><div class="md">${md(d.data_flow)}</div></section>
      <section class="dsec"><h3>In this PR</h3><div class="md">${md(d.in_this_pr)}</div></section>
      ${d.pitfalls?.length ? `<section class="dsec"><h3>Watch out for</h3><ul>${d.pitfalls.map((p) => `<li>${mdi(p)}</li>`).join('')}</ul></section>` : ''}
      ${
        d.related_terms?.length
          ? `<section class="dsec"><h3>Related terms</h3><ul class="chips">${d.related_terms
              .map((x) => `<li><button type="button" class="chip" data-term="${esc(x)}" translate="no">${esc(x)}</button></li>`)
              .join('')}</ul></section>`
          : ''
      }
      ${runMeta(t, `data-term-retry="${esc(term)}"`)}`
    }`;
}

function selRange(s) {
  const nums = s.lines.map((l) => l.n ?? l.o);
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  return lo === hi ? `line ${lo}` : `lines ${lo}–${hi}`;
}

function selCodeHtml(s) {
  const lang = langFor(s.file);
  return `<table class="diff unified mini"><caption class="sr-only">Selected lines</caption><colgroup><col class="ln"><col class="ln"><col></colgroup><tbody>${s.lines
    .map((l) => {
      const cls = l.t === 'ctx' ? '' : l.t;
      return `<tr><td class="ln ${cls}">${l.o ?? ''}</td><td class="ln ${cls}">${l.n ?? ''}</td><td class="code ${cls}">${hl(l.s, lang)}</td></tr>`;
    })
    .join('')}</tbody></table>`;
}

function selectionBaseHtml(sid, s) {
  if (!s) return taskState(null, { label: '' });
  const state = taskState(s, {
    label: 'Reading the code around your selection…',
    retry: `<button type="button" data-sel-retry="${sid}">Run again</button>`,
  });
  const d = s.data;
  return `
    <section class="dsec">
      <p class="path" translate="no">${esc(s.file)}</p>
      ${selCodeHtml(s)}
      <p class="question"><b>You asked:</b> ${esc(s.question || 'Explain these lines.')}</p>
    </section>
    ${
      state ??
      `
      <section class="dsec"><h3>Answer</h3><div class="md">${md(d.answer)}</div></section>
      <section class="dsec"><h3>Line by line</h3>
        <p class="scenario"><b>Example:</b> ${mdi(d.scenario)}</p>
        ${linesTable(d.lines)}
      </section>
      <section class="dsec"><h3>Before and after this PR</h3><div class="md">${md(d.before_after)}</div></section>
      ${d.related?.length ? `<section class="dsec"><h3>Related code</h3>${relatedList(d.related)}</section>` : ''}
      ${runMeta(s, `data-sel-retry="${sid}"`)}`
    }`;
}

function linesTable(lines) {
  const sideLabel = { old: 'Removed', new: 'Added', context: 'Unchanged' };
  if (!lines?.length) return '<p class="empty">No line-level notes.</p>';
  return `<table class="lines"><caption class="sr-only">Each line, what it does, and its example output</caption>
    <thead><tr><th scope="col">Line</th><th scope="col">Code</th><th scope="col">What it does</th><th scope="col">Example output</th></tr></thead><tbody>
    ${lines
      .map(
        (l) => `<tr class="${esc(l.side)}">
          <td class="ln"><span class="sr-only">${sideLabel[l.side] ?? ''} </span><span aria-hidden="true">${l.side === 'old' ? '−' : l.side === 'new' ? '+' : ''}</span>${esc(l.line_no ?? '')}</td>
          <td><code translate="no">${markInvisible(esc(String(l.code ?? '').trim()))}</code></td>
          <td class="explain">${mdi(l.explanation)}</td>
          <td>${outBlock(l.example_output, l.side)}</td></tr>`,
      )
      .join('')}
    </tbody></table>`;
}

// ---------- page 2: flow ----------

const CLASS_DEFS = [
  'classDef added fill:#173325,stroke:#7fcb9a,color:#e7e9ef,stroke-width:2px',
  'classDef changed fill:#3a2c16,stroke:#e8a65a,color:#e7e9ef,stroke-width:2px',
  'classDef removed fill:#3b1d1d,stroke:#ef8a80,color:#e7e9ef,stroke-dasharray:5 3',
];

let mermaidReady = false;
function getMermaid() {
  const m = window.mermaid;
  if (m && !mermaidReady) {
    m.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: {
        fontFamily: 'IBM Plex Sans, system-ui, sans-serif',
        fontSize: '14px',
        primaryColor: '#232937',
        primaryTextColor: '#e7e9ef',
        primaryBorderColor: '#4a5468',
        lineColor: '#7d879b',
        background: '#1e2330',
        mainBkg: '#232937',
        edgeLabelBackground: '#1e2330',
        clusterBkg: '#1a1f2a',
        clusterBorder: '#323a4a',
      },
      flowchart: { htmlLabels: true, curve: 'basis' },
    });
    mermaidReady = true;
  }
  return m;
}

let mermaidSeq = 0;
async function renderMermaid(el, code) {
  let src = String(code ?? '')
    .replace(/^```(?:mermaid)?\s*/m, '')
    .replace(/```\s*$/m, '')
    .trim();
  const lines = src.split('\n');
  if (/^(flowchart|graph)\b/.test(lines[0].trim())) src = [lines[0], ...CLASS_DEFS, ...lines.slice(1)].join('\n');
  const fallback = (why) =>
    el.replaceChildren(h(`<p class="field-error">${esc(why)} The diagram source is below.</p><pre class="code">${esc(src)}</pre>`));
  const mermaid = getMermaid();
  if (!mermaid) return fallback('The diagram library did not load.');
  const id = `mmd${++mermaidSeq}`;
  try {
    const { svg } = await mermaid.render(id, src);
    // securityLevel "strict" already sanitizes labels; a second pass would strip the SVG's <style>.
    el.innerHTML = svg;
  } catch (e) {
    document.getElementById(`d${id}`)?.remove();
    fallback(`The agent's diagram has a syntax error (${e.message?.split('\n')[0] ?? 'unknown'}).`);
  }
}

function renderFlow() {
  const t = S.review.sections.flow;
  staleRegion('flow', t);
  const sig = sigOf(t);
  const el = region($app, 'flow', sig, () => {
    const pending = taskState(t, { label: 'Tracing the flow before and after the change…', retry: runSectionBtn('flow') });
    if (pending) return `<section class="page reading">${pending}</section>`;
    const f = t.data;
    const pane = (key, x) => `
      <section class="flow-pane ${key}" aria-labelledby="h-flow-${key}">
        <div class="pane-head">
          <h2 id="h-flow-${key}">${key === 'before' ? 'Before this PR' : 'With this PR'}</h2>
          <button type="button" class="quiet" data-expand aria-pressed="false">Show wider</button>
        </div>
        <p class="pane-title">${esc(x.title)}</p>
        <figure class="diagram" data-mermaid="${key}" role="img" aria-label="Flow diagram, ${key === 'before' ? 'before this PR' : 'with this PR'}: ${esc(x.title)}">
          <div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Drawing…</p></div>
        </figure>
        <div class="md prose">${md(x.description)}</div>
      </section>`;
    return `
      <section class="page">
        <ul class="legend" aria-label="Diagram legend">
          <li><span class="sw added" aria-hidden="true"></span>Step added by the PR</li>
          <li><span class="sw changed" aria-hidden="true"></span>Step changed</li>
          <li><span class="sw removed" aria-hidden="true"></span>Step removed</li>
        </ul>
        <div class="flow-grid">${pane('before', f.before)}${pane('after', f.after)}</div>
      </section>
      <section class="page" aria-labelledby="h-steps">
        <h2 id="h-steps">Steps that changed</h2>
        ${
          f.steps_changed.length
            ? `<div class="table-wrap"><table class="grid"><thead><tr><th scope="col">Step</th><th scope="col">Before</th><th scope="col">After</th><th scope="col">Impact</th></tr></thead><tbody>
          ${f.steps_changed
            .map((s) => `<tr><th scope="row">${mdi(s.step)}</th><td>${mdi(s.before)}</td><td>${mdi(s.after)}</td><td>${mdi(s.impact)}</td></tr>`)
            .join('')}
          </tbody></table></div>`
            : '<p class="empty">The agent found no step that behaves differently.</p>'
        }
      </section>
      ${f.notes ? `<section class="page reading" aria-labelledby="h-notes"><h2 id="h-notes">Notes</h2><div class="md prose">${md(f.notes)}</div></section>` : ''}
      <section class="page reading">${sectionMeta('flow', t)}</section>`;
  });
  if (t.status === 'done' && el.dataset.drawn !== sig) {
    el.dataset.drawn = sig;
    renderMermaid(el.querySelector('[data-mermaid="before"]'), t.data.before.mermaid);
    renderMermaid(el.querySelector('[data-mermaid="after"]'), t.data.after.mermaid);
  }
  linkOnce(el);
}

// ---------- page 3: what changed + diff ----------

// The overview's reading order matched to the diff's files: [{ file, why, focus, path, index }].
function readingOrder() {
  const files = S.review.diff.files;
  const seen = new Set();
  const out = [];
  for (const r of S.review.sections.overview?.data?.reading_order ?? []) {
    const f = files.find((x) => x.path === r.file) ?? files.find((x) => x.path.endsWith(`/${r.file}`) || r.file.endsWith(`/${x.path}`));
    if (!f || seen.has(f.index)) continue;
    seen.add(f.index);
    out.push({ ...r, path: f.path, index: f.index });
  }
  return out;
}

function readingOrderHtml(hid) {
  const order = readingOrder();
  if (!order.length) return '';
  return `<section class="page reading" aria-labelledby="${hid}">
    <h2 id="${hid}">Review the files in this order</h2>
    <ol class="read-order">${order
      .map(
        (r) => `<li>${jumpChip(r.path)}
          <span>${mdi(r.why)}</span>${r.focus ? `<p class="focus"><b>Check:</b> ${mdi(r.focus)}</p>` : ''}</li>`,
      )
      .join('')}</ol>
  </section>`;
}

function renderChanges() {
  const t = S.review.sections.changes;
  staleRegion('changes', t);
  const sig = sigOf(t);
  const sumEl = region($app, 'changes-summary', sig, () => {
    if (!t && readOnly()) return '<section class="page reading"><p class="empty">The changes were not explained in this review.</p></section>';
    if (!t) {
      return `<section class="page reading" aria-labelledby="h-explain"><div class="cta">
        <h2 id="h-explain">Explain every change</h2>
        <p>The agent compares the code before and after this PR: behaviour, example inputs and outputs, risks, and a note with a worked example under each change in the diff below. It runs only when you ask. For a line-by-line walkthrough, use “Explain line by line” on a change.</p>
        ${runSectionBtn('changes', 'Explain the changes', 'primary')}
      </div></section>`;
    }
    const pending = taskState(t, { label: 'Comparing how the code behaved before and after…', retry: runSectionBtn('changes') });
    if (pending) return `<section class="page reading">${pending}</section>`;
    const c = t.data;
    return `
      <section class="page" aria-labelledby="h-ba">
        <h2 id="h-ba">Before and after</h2>
        <div class="ba-grid">
          <div class="ba old"><h3>Before this PR</h3><div class="md prose">${md(c.before_summary)}</div></div>
          <div class="ba new"><h3>With this PR</h3><div class="md prose">${md(c.after_summary)}</div></div>
        </div>
      </section>
      <section class="page" aria-labelledby="h-key">
        <h2 id="h-key">Key changes</h2>
        ${
          c.key_changes.length
            ? `<ol class="kchanges">${c.key_changes
                .map(
                  (k) => `
          <li class="kchange">
            <h3>${esc(k.title)}</h3>
            <div class="ba-grid tight">
              <div class="ba old"><p class="ba-label">Before</p>${md(k.before)}</div>
              <div class="ba new"><p class="ba-label">After</p>${md(k.after)}</div>
            </div>
            <p class="why"><b>Why.</b> ${mdi(k.why)}</p>
            ${
              k.files?.length
                ? `<p class="files">${k.files
                    .map((f) => jumpChip(f))
                    .join('')}</p>`
                : ''
            }
          </li>`,
                )
                .join('')}</ol>`
            : '<p class="empty">No key changes listed.</p>'
        }
      </section>
      ${
        c.behavior_changes.length
          ? `<section class="page" aria-labelledby="h-io"><h2 id="h-io">Example inputs and outputs</h2>
        <div class="table-wrap"><table class="grid io"><thead><tr><th scope="col">Scenario</th><th scope="col">Input</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>
        ${c.behavior_changes
          .map(
            (b) => `<tr><th scope="row">${mdi(b.scenario)}</th><td>${outBlock(b.input)}</td>
              <td>${outBlock(b.before_output, 'old')}</td><td>${outBlock(b.after_output, 'new')}</td></tr>`,
          )
          .join('')}
        </tbody></table></div></section>`
          : ''
      }
      <section class="page reading" aria-labelledby="h-risk">
        <h2 id="h-risk">Risks</h2>
        ${
          c.risks.length
            ? `<ul class="risks">${c.risks
                .map(
                  (r) => `<li><span class="risk ${esc(r.severity)}">${esc(cap(r.severity))}</span>
                    <div><p>${mdi(r.risk)}</p><p class="sub">${mdi(r.mitigation)}</p></div></li>`,
                )
                .join('')}</ul>`
            : '<p class="empty">The agent flagged no risks.</p>'
        }
      </section>
      <section class="page reading">${sectionMeta('changes', t)}</section>`;
  });
  linkOnce(sumEl);
  const ov = sigOf(S.review.sections.overview);
  linkOnce(region($app, 'order', ov, () => readingOrderHtml('h-order-diff')));
  // Rebuilt once when the changes analysis lands so per-line examples appear under each line.
  const src = diffSource('main');
  const diffEl = region($app, 'diff', `${S.review.id}|${S.ui.diffMode}|${sig}|${ov}|${S.review.meta.headOid}`, () => renderDiffTool(src));
  fillNotes(diffEl, src);
  if (S.ui.jumpTo) {
    const path = S.ui.jumpTo;
    S.ui.jumpTo = null;
    jumpToFile(path, src);
  }
}

// A diff the explorer shows: the whole PR (page 3) or only the commits pushed since the
// last review (page 4). Change notes come from the analysis that read that same diff.
function diffSource(name) {
  const r = S.review;
  if (name === 'since') return { name, diff: r.since.diff, notes: r.since.analysis, main: false };
  const ct = r.sections.changes;
  const stale = isStale(ct);
  return { name, diff: r.diff, notes: stale ? null : ct, stale, main: true };
}

function collapsedSet(src) {
  S.ui.collapsed ??= {};
  S.ui.collapsed[src.name] ??= new Set(
    src.diff.files.filter((f) => f.generated || f.binary || f.additions + f.deletions > 600).map((f) => f.index),
  );
  return S.ui.collapsed[src.name];
}

function renderDiffTool(src) {
  // The PR's own diff follows the review order; files it does not mention come last.
  const rank = new Map(src.main ? readingOrder().map((r, i) => [r.index, i + 1]) : []);
  const files = src.main ? [...src.diff.files].sort((a, b) => (rank.get(a.index) ?? 1e9) - (rank.get(b.index) ?? 1e9)) : src.diff.files;
  const collapsed = collapsedSet(src);
  const hid = `h-diff-${src.name}`;
  const s = S.review.since;
  const ask = readOnly() ? '' : 'Select any code to ask about it. ';
  const sub = src.main
    ? `${ask}Each file starts with a note per change; “Line N” jumps to its code.${
        src.notes || readOnly() ? '' : ' “Explain the changes” above fills those notes with examples.'
      }${rank.size ? ' Files are in review order.' : ''}`
    : `Only what changed between <code>${short(s.fromOid)}</code> and <code>${short(s.toOid)}</code>.${readOnly() ? '' : ' Select any text to ask about it.'}`;
  return `
    <section class="page wide diff-tool" data-src="${src.name}" aria-labelledby="${hid}">
      <div class="diff-head">
        <div>
          <h2 id="${hid}">${src.main ? 'Diff' : 'New changes'}</h2>
          <p class="sub">${sub}</p>
        </div>
        <div class="toolbar" role="group" aria-label="Diff display">
          <div class="seg" role="group" aria-label="Layout">
            <button type="button" data-diff-mode="split" aria-pressed="${S.ui.diffMode === 'split'}">Side by side</button>
            <button type="button" data-diff-mode="unified" aria-pressed="${S.ui.diffMode === 'unified'}">Inline</button>
          </div>
          <label class="check"><input type="checkbox" data-toggle-notes ${S.ui.showNotes ? 'checked' : ''} /> Change notes</label>
          <button type="button" class="quiet" data-collapse-all>Collapse all</button>
          <button type="button" class="quiet" data-expand-all>Expand all</button>
        </div>
      </div>
      <div class="diff-layout ${S.ui.showNotes ? '' : 'hide-notes'}">
        <nav class="filelist" aria-label="Changed files"><ul>${files
          .map(
            (f) => `<li><button type="button" data-file-jump="${esc(f.path)}" title="${esc(f.path)}">
              ${rank.has(f.index) ? `<span class="ord" aria-label="Review step ${rank.get(f.index)}">${rank.get(f.index)}</span>` : ''}<span class="st ${f.status}">${esc(f.status)}</span>
              <span class="fname" translate="no">${esc(f.path.split('/').pop())}<small>${esc(f.path.split('/').slice(0, -1).join('/'))}</small></span>
              <span class="stat"><span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span></span></button></li>`,
          )
          .join('')}</ul></nav>
        <div class="files-col">${files.map((f) => renderFile(f, src, collapsed.has(f.index))).join('')}</div>
      </div>
    </section>`;
}

function renderFile(f, src, collapsed) {
  const link = githubLink(f.path);
  const id = `${src.name}-${f.index}`;
  return `
    <article class="dfile ${collapsed ? 'collapsed' : ''}" data-src="${src.name}" data-file="${f.index}" id="file-${id}" aria-labelledby="fh-${id}">
      <div class="dfile-head">
        <button type="button" class="dfile-toggle" id="fh-${id}" data-toggle-file="${f.index}" aria-expanded="${!collapsed}" aria-controls="fb-${id}">
          <span class="chev" aria-hidden="true"></span>
          <span class="st ${f.status}">${esc(f.status)}</span>
          <code translate="no">${f.status === 'renamed' ? `${esc(f.oldPath)} to ` : ''}${esc(f.path)}</code>
        </button>
        ${copyBtn(f.path, 'file path')}
        <span class="stat"><span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span></span>
        ${f.generated ? '<span class="badge">Generated</span>' : ''}
        ${link ? `<a href="${link}" target="_blank" rel="noreferrer" class="gh">Open on GitHub<span class="sr-only">: ${esc(f.path)}</span></a>` : ''}
      </div>
      <div class="dfile-body" id="fb-${id}">${collapsed ? '' : renderFileBody(f, src)}</div>
    </article>`;
}

function renderFileBody(f, src) {
  if (f.binary) return '<p class="empty pad">Binary file. Nothing to show.</p>';
  if (!f.hunks.length) return '<p class="empty pad">No content changes (rename or mode change only).</p>';
  const lang = langFor(f.path);
  // New and deleted files have only one side, so side-by-side would leave half the width empty.
  const split = S.ui.diffMode === 'split' && f.status !== 'added' && f.status !== 'deleted';
  const cols = split ? 4 : 3;
  const colgroup = split ? '<col class="ln"><col><col class="ln"><col>' : '<col class="ln"><col class="ln"><col>';
  const out = [
    fileTopHtml(f, src),
    `<table class="diff ${split ? 'split' : 'unified'}"><caption class="sr-only">Changes in ${esc(f.path)}</caption><colgroup>${colgroup}</colgroup><tbody>`,
  ];
  // `data-k` ("hunk:index") lets a text selection map back to diff lines.
  const code = (x, cls) => `<td class="code ${cls}" data-k="${x.k}">${hl(x.l.s, lang)}</td>`;
  const lnCell = (n, cls, label) => `<td class="ln ${cls}">${n === undefined ? '' : `<span class="sr-only">${label} </span>${n}`}</td>`;
  f.hunks.forEach((hk, hi) => {
    out.push(`<tr class="hunk"><td colspan="${cols}">${esc(hk.header)}</td></tr>`);
    const lines = hk.lines;
    for (let i = 0; i < lines.length; ) {
      const l = lines[i];
      if (l.t === 'ctx') {
        const x = { l, k: `${hi}:${i}` };
        out.push(
          split
            ? `<tr class="ctx">${lnCell(l.o, '', 'old')}${code(x, '')}${lnCell(l.n, '', 'new')}${code(x, '')}</tr>`
            : `<tr class="ctx">${lnCell(l.o, '', 'old')}${lnCell(l.n, '', 'new')}${code(x, '')}</tr>`,
        );
        i++;
        continue;
      }
      const b = l.b;
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].b === b) {
        (lines[i].t === 'del' ? dels : adds).push({ l: lines[i], k: `${hi}:${i}` });
        i++;
      }
      out.push(`<tbody class="blk" data-blk="${b}">`);
      if (split) {
        for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
          const d = dels[k];
          const a = adds[k];
          out.push(
            `<tr>${d ? `${lnCell(d.l.o, 'del', 'removed')}${code(d, 'del')}` : '<td class="ln empty"></td><td class="code empty"></td>'}${
              a ? `${lnCell(a.l.n, 'add', 'added')}${code(a, 'add')}` : '<td class="ln empty"></td><td class="code empty"></td>'
            }</tr>`,
          );
        }
      } else {
        for (const d of dels) {
          out.push(`<tr>${lnCell(d.l.o, 'del', 'removed')}<td class="ln del"></td>${code(d, 'del')}</tr>`);
        }
        for (const a of adds) {
          out.push(`<tr><td class="ln add"></td>${lnCell(a.l.n, 'add', 'added')}${code(a, 'add')}</tr>`);
        }
      }
      out.push('</tbody><tbody>');
    }
  });
  out.push('</tbody></table>');
  return out.join('');
}

// Top of a file in the diff: where it sits in the review order, then one note per change
// (summary, example, before/after, actions), each linking down to its code.
function fileTopHtml(f, src) {
  const order = src.main ? readingOrder() : [];
  const step = order.findIndex((r) => r.index === f.index);
  const ord = order[step];
  if (!ord && !f.blocks.length) return '';
  return `<div class="file-top">
    ${ord ? `<div class="file-sum"><p><b>Review step ${step + 1}.</b> ${mdi(ord.why)}</p>${ord.focus ? `<p class="focus"><b>Check:</b> ${mdi(ord.focus)}</p>` : ''}</div>` : ''}
    ${f.blocks.map((b) => `<div class="note" data-block="${b.id}"></div>`).join('')}
  </div>`;
}

function blockNote(id, src) {
  return src.notes?.status === 'done' ? src.notes.data.block_notes?.find((n) => n.block_id === id) : null;
}

// Updates each change's note in place; diff rows are not rebuilt by polling.
function fillNotes(root, src) {
  for (const el of root.querySelectorAll('.note[data-block]')) {
    const id = el.dataset.block;
    const deep = src.main ? S.review.blocks[id] : null;
    const sig = `${sigOf(src.notes)}|${src.stale}|${sigOf(deep)}|${termSig}`;
    if (el.dataset.sig === sig) continue;
    el.dataset.sig = sig;
    el.replaceChildren(h(noteHtml(id, src, deep)));
    linkTerms(el);
  }
}

// "file.go line 653": names a change for screen readers and buttons.
function blockLabel(id, diff = S.review.diff) {
  for (const f of diff.files) {
    const b = f.blocks.find((x) => x.id === id);
    if (b) return `${f.path.split('/').pop()} line ${b.additions ? b.newStart : b.oldStart}`;
  }
  return id;
}

function noteHtml(id, src, deep) {
  const ct = src.notes;
  const n = blockNote(id, src);
  const b = src.diff.files.flatMap((f) => f.blocks).find((x) => x.id === id);
  const start = b ? (b.additions ? b.newStart : b.oldStart) : '';
  let head = '';
  if (isActive(ct)) head = '<span class="sub"><span class="spinner sm" aria-hidden="true"></span> Explaining this change…</span>';
  else if (n) head = mdi(n.summary);
  else if (src.stale) head = '<span class="sub">The change notes describe an earlier commit. Re-run this page to explain this version.</span>';
  else if (ct) head = '<span class="sub">No note for this change.</span>';
  const parts = [
    `<div class="note-head"><p class="note-summary"><button type="button" class="link" data-jump-block="${id}" aria-label="Go to the code of the change at line ${start}">Line ${start}</button> ${head}</p>`,
  ];
  if (src.main && !readOnly()) {
    const where = esc(blockLabel(id));
    const deepBtn = !deep
      ? `<button type="button" class="quiet" data-explain-block="${id}" aria-label="Explain line by line: change at ${where}">Explain line by line</button>`
      : isActive(deep)
        ? ''
        : `<button type="button" class="quiet" data-explain-block="${id}" data-retry="1" aria-label="Explain line by line again: change at ${where}">Explain line by line again</button>`;
    parts.push(
      `<div class="note-actions">${deepBtn}<button type="button" class="quiet" data-ask-block="${id}" aria-label="Ask about the change at ${where}">Ask about this change</button></div>`,
    );
  }
  parts.push('</div>');
  if (n?.scenario) parts.push(`<p class="scenario"><b>Example:</b> ${mdi(n.scenario)}</p>`);
  if (n && (n.before || n.after)) {
    parts.push(`<div class="ba-grid tight">
      <div class="ba old"><p class="ba-label">Before</p>${n.before ? md(n.before) : '<p class="sub">Nothing; this code is new.</p>'}
        ${n.example_before ? `<p class="ba-label">Output</p>${outBlock(n.example_before, 'old')}` : ''}</div>
      <div class="ba new"><p class="ba-label">After</p>${n.after ? md(n.after) : '<p class="sub">Nothing; this code is removed.</p>'}
        ${n.example_after ? `<p class="ba-label">Output</p>${outBlock(n.example_after, 'new')}` : ''}</div>
    </div>`);
  }
  if (deep) {
    const state = taskState(deep, {
      label: 'Tracing an example through each line…',
      retry: `<button type="button" data-explain-block="${id}" data-retry="1">Run again</button>`,
    });
    if (state) parts.push(state);
    else {
      const d = deep.data;
      parts.push(`<div class="deep">
        <div class="md">${md(d.overview)}</div>
        <p class="scenario"><b>Example:</b> ${mdi(d.scenario)}</p>
        ${linesTable(d.lines)}
        <div class="ba-grid tight">
          <div class="ba old"><p class="ba-label">Result before</p>${outBlock(d.before_result, 'old')}</div>
          <div class="ba new"><p class="ba-label">Result after</p>${outBlock(d.after_result, 'new')}</div>
        </div>
      </div>`);
    }
  }
  return parts.join('');
}

function jumpToFile(path, src) {
  const f = src.diff.files.find((x) => x.path === path || x.path.endsWith(`/${path}`) || x.path.endsWith(path));
  if (!f) return toast(`${path} is not part of this diff.`, 'error');
  if (collapsedSet(src).has(f.index)) toggleFile(f.index, src);
  const el = document.getElementById(`file-${src.name}-${f.index}`);
  el?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  el?.querySelector('.dfile-toggle')?.focus({ preventScroll: true });
}

function toggleFile(index, src) {
  const el = document.getElementById(`file-${src.name}-${index}`);
  const f = src.diff.files[index];
  const body = el.querySelector('.dfile-body');
  const set = collapsedSet(src);
  const open = set.has(index);
  if (open) {
    set.delete(index);
    body.innerHTML = renderFileBody(f, src);
    fillNotes(body, src);
  } else {
    set.add(index);
    body.replaceChildren();
  }
  el.classList.toggle('collapsed', !open);
  el.querySelector('.dfile-toggle').setAttribute('aria-expanded', String(open));
}

// ---------- select code or text → ask ----------

const $ask = document.createElement('form');
$ask.className = 'ask-pop';
$ask.hidden = true;
$ask.setAttribute('role', 'dialog');
$ask.setAttribute('aria-labelledby', 'ask-title');
document.body.append($ask);
let pendingSel = null;

// Whether `td` is really part of `range`, not just touched at its edge (dragging to the very
// start of the next row should not add that row). Blank lines have no text to measure, so
// they count when the selection passes through them rather than starting or ending there.
function cellSelected(td, range) {
  if (!range.intersectsNode(td)) return false;
  if (!td.textContent) return !td.contains(range.startContainer) && !td.contains(range.endContainer);
  const r = document.createRange();
  r.selectNodeContents(td);
  if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
  return !r.collapsed;
}

// Diff lines covered by the current text selection, if it lies inside one file.
// In side-by-side tables only the column the drag started in counts.
function selectedDiffLines(point) {
  const sel = getSelection();
  if (!sel?.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const anc = range.commonAncestorContainer;
  const fileEl = (anc.nodeType === 1 ? anc : anc.parentElement)?.closest('.dfile');
  if (!fileEl || fileEl.dataset.src !== 'main') return null;
  const side = fileEl.querySelector('table.diff')?.dataset.selSide;
  const col = side === 'old' ? 1 : side === 'new' ? 3 : null;
  const keys = [...fileEl.querySelectorAll('td.code[data-k]')]
    .filter((td) => (col === null || td.cellIndex === col) && cellSelected(td, range))
    .map((td) => td.dataset.k);
  if (!keys.length) return null;
  return { mode: 'code', file: S.review.diff.files[Number(fileEl.dataset.file)].path, keys: [...new Set(keys)], rect: { left: point.x, bottom: point.y + 6 } };
}

// "page "What changed" › Key changes › Retry on missing document": where a quote came from,
// so the agent knows which explanation the reviewer is reading.
function describeWhere(el, inPanel) {
  const parts = [
    inPanel
      ? `side panel "${$drawer.querySelector('#drawer-title')?.textContent.trim()}"`
      : `page "${PAGES.find((p) => p.id === S.route.page)?.label.replace(/^\d+\.\s*/, '')}"`,
  ];
  const sec = el.closest('section[aria-labelledby]');
  const heading = sec && document.getElementById(sec.getAttribute('aria-labelledby'));
  if (heading && !inPanel) parts.push(heading.textContent.trim());
  const item =
    el.closest('details.prereq')?.querySelector('summary') ??
    el.closest('.term-card')?.querySelector('h4') ??
    el.closest('.kchange')?.querySelector('h3') ??
    el.closest('.flow-pane')?.querySelector('h2') ??
    el.closest('.dsec')?.querySelector('h3');
  if (item) parts.push(item.textContent.trim());
  const note = el.closest('.note[data-block]');
  if (note) {
    const since = note.closest('[data-src]')?.dataset.src === 'since';
    parts.push(`note on the change at ${blockLabel(note.dataset.block, since ? S.review.since.diff : S.review.diff)}`);
  }
  return parts.join(' › ');
}

// Any other selected text on a page or in the panel. Text in the panel goes into that
// panel's conversation; text on a page starts a new one.
function selectedText(point) {
  const sel = getSelection();
  if (!sel?.rangeCount || sel.isCollapsed) return null;
  const quote = sel.toString().replace(/[ \t]+\n/g, '\n').trim();
  if (quote.length < 2) return null;
  const anc = sel.getRangeAt(0).commonAncestorContainer;
  const el = anc.nodeType === 1 ? anc : anc.parentElement;
  if (!el || el.closest('textarea, input, .chat-form')) return null;
  const inPanel = !!el.closest('#drawer .drawer-body');
  if (!inPanel && !el.closest('#app')) return null;
  const dr = S.ui.drawer;
  const block = el.closest('p, li, td, th, blockquote, pre, summary, .md, .example, .ba, .note') ?? el;
  return {
    mode: 'text',
    quote: quote.slice(0, 4000),
    where: describeWhere(el, inPanel),
    surrounding: block.textContent.replace(/\s+/g, ' ').trim().slice(0, 1500),
    thread: inPanel && dr && dr.kind !== 'list' ? threadKey(dr) : '',
    // Text selected in the panel is replied to in that panel's composer instead.
    reply: inPanel && !!$drawer.querySelector('form.chat-form'),
    rect: { left: point.x, bottom: point.y + 6 },
  };
}

// Lines of one change block, for asking without a mouse selection.
function blockLines(blockId) {
  for (const f of S.review.diff.files) {
    if (!f.blocks.some((b) => b.id === blockId)) continue;
    const keys = [];
    f.hunks.forEach((hk, hi) => hk.lines.forEach((l, i) => l.b === blockId && keys.push(`${hi}:${i}`)));
    return { mode: 'code', file: f.path, keys };
  }
  return null;
}

function showAsk(s, { focus = false, returnFocus = null } = {}) {
  pendingSel = { ...s, returnFocus };
  const title =
    s.mode === 'code' ? `Ask about ${plural(s.keys.length, 'line')}` : s.thread ? 'Ask about this in the conversation' : 'Ask about this text';
  $ask.innerHTML = `
    <p id="ask-title" class="ask-title">${title}</p>
    ${s.mode === 'text' ? `<blockquote class="quote ask-quote"><p>${esc(clip(s.quote, 240))}</p></blockquote>` : ''}
    <label for="ask-q">Your question <span class="sub">(optional)</span></label>
    <textarea id="ask-q" name="q" rows="2"></textarea>
    <p class="hint">Leave it empty to get a plain explanation. Press ⌘ Enter to send.</p>
    <div class="actions"><button type="button" class="quiet" data-ask-close>Cancel</button><button type="submit" class="primary">Explain</button></div>`;
  const top = s.rect.bottom + scrollY + 8;
  const left = Math.min(Math.max(8, s.rect.left + scrollX), scrollX + document.documentElement.clientWidth - Math.min(400, innerWidth - 16) - 8);
  $ask.style.top = `${top}px`;
  $ask.style.left = `${left}px`;
  $ask.hidden = false;
  if (focus) $ask.querySelector('textarea').focus();
}

function hideAsk({ restoreFocus = false } = {}) {
  hideReply();
  if ($ask.hidden) return;
  const target = pendingSel?.returnFocus;
  $ask.hidden = true;
  pendingSel = null;
  if (restoreFocus) target?.focus();
}

// Text selected inside the panel: one "Reply" button that quotes it in the panel's composer.
const $reply = Object.assign(document.createElement('button'), { type: 'button', className: 'reply-pop', textContent: 'Reply' });
$reply.hidden = true;
document.body.append($reply);
let pendingReply = null;

function showReply(s) {
  hideAsk();
  pendingReply = s;
  $reply.style.top = `${s.rect.bottom + scrollY + 4}px`;
  $reply.style.left = `${Math.min(Math.max(8, s.rect.left + scrollX), scrollX + document.documentElement.clientWidth - 90)}px`;
  $reply.hidden = false;
}

function hideReply() {
  $reply.hidden = true;
  pendingReply = null;
}

$reply.addEventListener('click', () => {
  const s = pendingReply;
  const form = $drawer.querySelector('form.chat-form');
  hideReply();
  if (!s || !form) return;
  setReplyQuote(form, s);
  getSelection().removeAllRanges();
  form.q.focus();
});

// The quote a composer message replies to, shown above its text box until sent or removed.
function setReplyQuote(form, s) {
  form.replyQuote = s && { quote: s.quote, where: s.where, surrounding: s.surrounding };
  form.q.required = !s && !form.images?.length;
  form.querySelector('.reply-quote')?.remove();
  if (!s) return;
  form.querySelector('label').after(
    h(`<div class="reply-quote"><blockquote class="quote"><p>${esc(clip(s.quote, 400))}</p></blockquote>
      <button type="button" class="quiet" data-reply-clear aria-label="Remove the quoted text">Remove</button></div>`),
  );
}

$ask.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!pendingSel) return;
  const s = pendingSel;
  const question = $ask.q.value;
  const btn = $ask.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    let view;
    if (s.mode === 'code') {
      const { id } = await api(`/reviews/${S.review.id}/selections`, { method: 'POST', body: { file: s.file, keys: s.keys, question } });
      view = { kind: 'sel', key: id };
    } else {
      const { thread } = await api(`/reviews/${S.review.id}/chats`, {
        method: 'POST',
        body: { thread: s.thread, question, quote: s.quote, where: s.where, surrounding: s.surrounding },
      });
      view = viewForThread(thread);
      S.ui.scrollThread = true;
    }
    hideAsk();
    getSelection().removeAllRanges();
    await refresh();
    openPanel(view, { opener: s.returnFocus ?? $app });
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Explain';
  }
});

function askAboutSelection(point) {
  if (S.route.view !== 'review' || S.review?.status !== 'ready' || readOnly()) return hideAsk();
  const s = (S.route.page === 'changes' && selectedDiffLines(point)) || selectedText(point);
  if (s?.reply) showReply(s);
  else if (s) showAsk(s);
  else hideAsk();
}

// Side-by-side diffs: a drag is locked to the column it starts in. Without this the
// browser selects table rows left to right, pulling in the other side's lines.
let downOnControl = false;
document.addEventListener('mousedown', (ev) => {
  downOnControl = !!ev.target.closest('button, a, input, textarea, select, label, summary, .ask-pop');
  if (ev.target.closest('.ask-pop')) return;
  for (const t of document.querySelectorAll('table.diff[data-sel-side]')) delete t.dataset.selSide;
  const td = ev.target.closest('table.diff.split td');
  if (td && ev.button === 0) td.closest('table').dataset.selSide = td.cellIndex < 2 ? 'old' : 'new';
});

document.addEventListener('mouseup', (ev) => {
  if (downOnControl || ev.target.closest('.ask-pop')) return;
  const point = { x: ev.clientX, y: ev.clientY };
  // The selection is final only after this mouseup has been processed.
  setTimeout(() => askAboutSelection(point));
});

// Keyboard selection (Shift + arrows): offer the same ask box at the end of the selection.
document.addEventListener('keyup', (ev) => {
  if (!ev.shiftKey || ev.key === 'Shift' || ev.target.closest('input, textarea, select, .ask-pop')) return;
  const sel = getSelection();
  if (!sel?.rangeCount || sel.isCollapsed) return;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  askAboutSelection({ x: r.left, y: r.bottom });
});

// ---------- events ----------

async function act(fn) {
  try {
    await fn();
  } catch (e) {
    toast(e.message, 'error');
  }
}

document.addEventListener('click', (ev) => {
  const t = ev.target.closest(
    'button[data-term],[data-term-retry],[data-close-drawer],[data-run-section],[data-explain-block],[data-ask-block],[data-file-jump],[data-toggle-file],[data-diff-mode],[data-collapse-all],[data-expand-all],[data-expand],[data-delete-review],[data-open-panel],[data-sel-retry],[data-chat-retry],[data-ask-close],[data-reload-home],[data-update-review],[data-check-updates],[data-since-retry],[data-dismiss-update],[data-copy],[data-copy-pre],[data-jump-block],[data-reply-clear],[data-remove-image],[data-save-root],[data-restore-review]',
  );
  // Controls are the app's own; a diagram's labels (agent-written) never act as one.
  if (!t || t.closest('svg')) return;
  const d = t.dataset;
  const id = S.review?.id;
  if (d.copy !== undefined) return copyText(d.copy, t);
  if (d.replyClear !== undefined) {
    const form = t.closest('form.chat-form');
    setReplyQuote(form, null);
    return form.q.focus();
  }
  if (d.removeImage !== undefined) {
    const form = t.closest('form.chat-form');
    form.images.splice(Number(d.removeImage), 1);
    renderComposerImages(form);
    return form.q.focus();
  }
  // innerText: only what is visible gets copied.
  if (d.copyPre !== undefined) return copyText(t.parentElement.querySelector('pre').innerText, t);
  if (d.term !== undefined) return S.review?.status === 'ready' && openTerm(d.term);
  if (d.closeDrawer !== undefined) return closeDrawer();
  if (d.askClose !== undefined) return hideAsk({ restoreFocus: true });
  if (d.reloadHome !== undefined) return renderHome();
  if (d.saveRoot !== undefined) {
    t.disabled = true;
    return act(async () => {
      try {
        await api('/config', { method: 'POST', body: { reposRoot: document.getElementById('f-root').value } });
        toast('Saved. Local clones are looked up in that folder from now on.');
        await renderHome();
        document.querySelector('details.options')?.setAttribute('open', '');
      } finally {
        t.disabled = false;
      }
    });
  }
  if (d.checkUpdates !== undefined) return checkForUpdates();
  if (d.dismissUpdate) {
    S.ui.updateErrorSeen = Number(d.dismissUpdate);
    return renderUpdateBar();
  }
  if (d.updateReview !== undefined) {
    t.disabled = true;
    S.ui.updateRequested = true;
    return act(async () => {
      await api(`/reviews/${id}/update`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.sinceRetry !== undefined) {
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${id}/since/retry`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.openPanel) {
    if (d.openPanel === 'list' && S.ui.drawer?.kind === 'list' && t.classList.contains('chat-toggle')) return closeDrawer();
    if (d.openPanel === 'term') return openTerm(d.key);
    return openPanel(d.openPanel === 'list' ? { kind: 'list' } : { kind: d.openPanel, key: d.key });
  }
  if (d.chatRetry) {
    return act(async () => {
      await api(`/reviews/${id}/chats/${encodeURIComponent(d.chatRetry)}/retry`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.termRetry !== undefined) {
    return act(async () => {
      await api(`/reviews/${id}/terms`, { method: 'POST', body: { term: d.termRetry, retry: true } });
      await refresh();
    });
  }
  if (d.selRetry) {
    return act(async () => {
      await api(`/reviews/${id}/selections/${encodeURIComponent(d.selRetry)}/retry`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.runSection) {
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${id}/sections/${encodeURIComponent(d.runSection)}/run`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.explainBlock) {
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${id}/blocks/${encodeURIComponent(d.explainBlock)}`, { method: 'POST', body: { retry: !!d.retry } });
      await refresh();
    });
  }
  if (d.askBlock) {
    const s = blockLines(d.askBlock);
    if (s) showAsk({ ...s, rect: t.getBoundingClientRect() }, { focus: true, returnFocus: t });
    return;
  }
  if (d.jumpBlock) {
    const block = t.closest('.dfile')?.querySelector(`tbody.blk[data-blk="${CSS.escape(d.jumpBlock)}"]`);
    block?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    return;
  }
  if (d.fileJump) {
    const inTool = t.closest('[data-src]')?.dataset.src;
    if (inTool) return jumpToFile(d.fileJump, diffSource(inTool));
    if (S.route.page !== 'changes') {
      S.ui.jumpTo = d.fileJump;
      location.hash = `#/r/${id}/changes`;
    } else jumpToFile(d.fileJump, diffSource('main'));
    return;
  }
  if (d.toggleFile !== undefined) return toggleFile(Number(d.toggleFile), diffSource(t.closest('[data-src]').dataset.src));
  if (d.diffMode) {
    S.ui.diffMode = d.diffMode;
    return renderReview();
  }
  if (d.collapseAll !== undefined || d.expandAll !== undefined) {
    const src = diffSource(t.closest('[data-src]').dataset.src);
    S.ui.collapsed[src.name] = d.collapseAll !== undefined ? new Set(src.diff.files.map((f) => f.index)) : new Set();
    for (const el of $app.querySelectorAll('[data-region="diff"], [data-region="since-diff"]')) el.dataset.sig = '';
    return renderReview();
  }
  if (d.expand !== undefined) {
    const wide = t.closest('.flow-pane').classList.toggle('wide');
    t.setAttribute('aria-pressed', String(wide));
    t.textContent = wide ? 'Show narrower' : 'Show wider';
    return;
  }
  if (d.restoreReview) {
    const rid = d.restoreReview;
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${encodeURIComponent(rid)}/restore`, { method: 'POST', body: {} });
      S.ui.restoring = rid;
      // The review page shows the progress and the result.
      if (S.route.view === 'review' && S.route.id === rid) await refresh();
      else location.hash = `#/r/${rid}/concepts`;
    });
  }
  if (d.deleteReview) {
    const rid = d.deleteReview;
    const title = t.closest('li')?.querySelector('a')?.textContent ?? S.review?.meta.title ?? 'this review';
    return act(async () => {
      const bytes = (await api('/disk').catch(() => null))?.reviews?.[rid];
      const frees = bytes ? `frees ${fmtBytes(bytes)}: its checkout of the PR's code and its agent sessions` : "frees its checkout of the PR's code and its agent sessions";
      if (!confirm(`Delete “${title}”?\n\nThis ${frees}, and stops its agents. Its pages, chats and cost stay readable under “Deleted reviews”.`)) return;
      await api(`/reviews/${encodeURIComponent(rid)}`, { method: 'DELETE' });
      toast(`Deleted “${title}”${bytes ? `, freeing ${fmtBytes(bytes)}` : ''}. It is kept under “Deleted reviews”.`);
      if (S.route.view === 'review') {
        location.hash = '#/';
        return;
      }
      await renderHome();
      document.getElementById('recent-title')?.focus();
    });
  }
});

document.addEventListener('change', (ev) => {
  if (ev.target.matches('[data-toggle-notes]')) {
    S.ui.showNotes = ev.target.checked;
    document.querySelector('.diff-layout')?.classList.toggle('hide-notes', !S.ui.showNotes);
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (!$reply.hidden) {
      ev.preventDefault();
      hideReply();
    } else if (!$ask.hidden) {
      ev.preventDefault();
      hideAsk({ restoreFocus: true });
    } else if ($drawer.open) {
      ev.preventDefault();
      closeDrawer();
    }
  }
  // Enter in the repositories field saves it rather than starting a review.
  if (ev.key === 'Enter' && ev.target.id === 'f-root') {
    ev.preventDefault();
    document.querySelector('[data-save-root]')?.click();
  }
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
    ev.target.closest('form.ask-pop, form.chat-form')?.requestSubmit();
  }
});

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('form.chat-form');
  if (!form || form.closest('svg')) return;
  ev.preventDefault();
  const question = form.q.value.trim();
  const quoted = form.replyQuote;
  const images = (form.images ?? []).filter((img) => img.url).map((img) => ({ type: img.type, data: img.url.slice(img.url.indexOf(',') + 1) }));
  if (!question && !quoted && !images.length) return form.q.focus();
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.dataset.sending = '1';
  btn.textContent = 'Sending…';
  try {
    const { thread } = await api(`/reviews/${S.review.id}/chats`, {
      method: 'POST',
      body: { thread: form.dataset.thread || undefined, question, ...quoted, ...(images.length ? { images } : {}) },
    });
    form.q.value = '';
    form.images = [];
    renderComposerImages(form);
    setReplyQuote(form, null);
    S.ui.scrollThread = true;
    await refresh();
    if (!form.dataset.thread) openPanel(viewForThread(thread), { focus: false });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    delete btn.dataset.sending;
    btn.textContent = 'Send';
    renderDrawer();
  }
});

onRoute();
