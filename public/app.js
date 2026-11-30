import { marked } from '/vendor/marked.esm.js';
import DOMPurify from '/vendor/purify.es.mjs';
import hljs from '/vendor/highlight.min.js';

const PAGES = [
  { id: 'concepts', label: '1. Before you read', section: 'overview' },
  { id: 'flow', label: '2. How it flows', section: 'flow' },
  { id: 'changes', label: '3. What changed', section: 'changes' },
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
    showLineEx: true,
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

// ---------- utils ----------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const md = (s) => DOMPurify.sanitize(marked.parse(String(s ?? '')));
const mdi = (s) => DOMPurify.sanitize(marked.parseInline(String(s ?? '')));
const h = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content;
};
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const numFmt = new Intl.NumberFormat();
const plural = (n, one, many = `${one}s`) => `${numFmt.format(n)} ${n === 1 ? one : many}`;
const cap = (s) => (s ? String(s)[0].toUpperCase() + String(s).slice(1) : '');
// Agent-written example output: one-liners may use `code` markdown, multi-line stays preformatted.
function outBlock(s, cls = '') {
  const t = String(s ?? '').trim();
  if (!t) return '';
  if (t.includes('\n')) return `<pre class="out ${cls}">${esc(t.replace(/^```\w*\n?|\n?```$/g, ''))}</pre>`;
  return `<div class="out ${cls}">${mdi(t)}</div>`;
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? 'GET',
      headers: opts.body ? { 'content-type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the PR Review Agent server. Check that it is running.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `The server answered ${res.status}.`, res.status);
  return data;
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
  if (task.status === 'queued') {
    return `<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>Waiting for a free agent. Other explanations are running.</p>
      <span class="timer" data-since="${task.queuedAt}">${elapsed(task.queuedAt)}</span></div>`;
  }
  if (task.status === 'running') {
    return `<div class="state" role="status"><span class="spinner" aria-hidden="true"></span><p>${esc(label)}</p>
      <span class="timer" data-since="${task.startedAt}">${elapsed(task.startedAt)}</span></div>`;
  }
  if (task.status === 'error') {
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
function hl(code, lang) {
  if (!lang || !code) return esc(code);
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return esc(code);
  }
}

function githubLink(file, line) {
  const m = S.review?.meta;
  if (!m?.url || !m.headOid) return null;
  return `https://github.com/${m.owner}/${m.repo}/blob/${m.headOid}/${file.split('/').map(encodeURIComponent).join('/')}${line ? `#L${line}` : ''}`;
}

function fileChip(path, line) {
  const link = githubLink(path, line);
  const label = `${esc(path)}${line ? `:${line}` : ''}`;
  return link
    ? `<a class="file-chip" href="${link}" target="_blank" rel="noreferrer" translate="no">${label}<span class="sr-only"> (opens GitHub)</span></a>`
    : `<code class="file-chip" translate="no">${label}</code>`;
}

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
  const m = /^#\/r\/([^/]+)(?:\/([^/]+))?/.exec(location.hash);
  if (m) return { view: 'review', id: m[1], page: PAGES.some((p) => p.id === m[2]) ? m[2] : 'concepts' };
  return { view: 'home' };
}

async function onRoute() {
  const prev = S.route;
  S.route = parseRoute();
  clearTimeout(S.pollTimer);
  hideAsk();
  if (S.route.view === 'home') {
    S.review = null;
    S.rev = 0;
    closeDrawer();
    return renderHome();
  }
  if (prev.id !== S.route.id) {
    S.review = null;
    S.rev = 0;
    S.ui.collapsed = null;
    closeDrawer();
  }
  $app.replaceChildren();
  delete $app.dataset.page;
  window.scrollTo(0, 0);
  if (S.review) renderReview();
  await poll();
}

function anyActive(r) {
  if (!r || r.status === 'preparing') return true;
  return [r.sections, r.terms, r.blocks, r.selections].some((g) => Object.values(g ?? {}).some(isActive));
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
  $app.replaceChildren(
    h(`
    <section class="page narrow home" aria-labelledby="home-title">
      <h1 id="home-title">Review a pull request</h1>
      <p class="lede">Paste a pull request. An agent reads the change and the code around it, then explains what you need to know first, how the flow changes, and what every changed line does, with examples.</p>
      <form id="new-review" class="form">
        <div class="field">
          <label for="f-input">Pull request</label>
          <textarea id="f-input" name="input" rows="3" required spellcheck="false" autocomplete="off" aria-describedby="f-input-hint"></textarea>
          <p id="f-input-hint" class="hint">A GitHub link such as <code>https://github.com/org/repo/pull/123</code>, <code>owner/repo#123</code>, or a pasted unified diff.</p>
        </div>
        <details class="options">
          <summary>Agent and repository options</summary>
          <div class="field">
            <label for="f-repo">Local clone</label>
            <input id="f-repo" name="repoPath" type="text" spellcheck="false" autocomplete="off" aria-describedby="f-repo-hint" />
            <p id="f-repo-hint" class="hint">Leave empty to find the repository under <code>${esc(config.reposRoot)}</code>. Needed for <code>#123</code> and for pasted diffs.</p>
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
        <div class="actions"><button type="submit" class="primary">Start review</button></div>
      </form>
    </section>
    <section class="page narrow" aria-labelledby="recent-title">
      <h2 id="recent-title" tabindex="-1">Recent reviews</h2>
      ${
        list.length
          ? `<ul class="recent">${list
              .map(
                (r) => `<li>
              <div class="recent-main">
                <a href="#/r/${r.id}/concepts">${esc(r.title)}</a>
                <p class="meta">${r.repo ? `<span translate="no">${esc(r.repo)}${r.number ? ` #${r.number}` : ''}</span>` : ''}<span>${esc(r.engine)}</span><time datetime="${new Date(r.createdAt).toISOString()}">${dateFmt.format(r.createdAt)}</time></p>
              </div>
              <span class="pill ${r.status}">${{ preparing: 'Loading', ready: 'Ready', error: 'Failed' }[r.status] ?? r.status}</span>
              <button type="button" class="quiet danger" data-delete-review="${r.id}" aria-label="Delete review: ${esc(r.title)}">Delete</button>
            </li>`,
              )
              .join('')}</ul>`
          : '<p class="empty">No reviews yet. Paste a pull request above to start one.</p>'
      }
    </section>`),
  );
  document.getElementById('new-review').addEventListener('submit', submitReview);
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

function renderHeader() {
  const r = S.review;
  const m = r.meta;
  const d = r.diff;
  document.title = `${m.title} | PR Review Agent`;
  const engine = `${esc(r.input.engine)}${r.input.model ? ` (${esc(r.input.model)})` : ''}`;
  $head.replaceChildren(
    h(`
    <h1 class="pr-title" title="${esc(m.title)}">${m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noreferrer">${esc(m.title)}</a>` : esc(m.title)}</h1>
    <div class="pr-meta">
      ${m.number ? `<span translate="no">${esc(m.owner)}/${esc(m.repo)} #${m.number}</span>` : ''}
      ${m.author ? `<span>by ${esc(m.author)}</span>` : ''}
      ${m.baseRef ? `<span><code translate="no">${esc(m.headRef)}</code> into <code translate="no">${esc(m.baseRef)}</code></span>` : ''}
      ${d ? `<span><b class="add">+${numFmt.format(d.additions)}</b> <b class="del">−${numFmt.format(d.deletions)}</b> in ${plural(d.files.length, 'file')}</span>` : ''}
      <span>${engine}${r.workspace && !r.workspace.missing ? '' : ', diff only'}</span>
    </div>`),
  );
}

// Each tab carries its page's agent status, so progress is visible from any page.
function renderTabs() {
  $tabs.hidden = false;
  $tabs.replaceChildren(
    h(
      PAGES.map((p) => {
        const t = S.review.sections[p.section];
        const status = isActive(t)
          ? '<span class="spinner sm" aria-hidden="true"></span><span class="sr-only">(working)</span>'
          : t?.status === 'error'
            ? '<span class="tab-flag">failed</span>'
            : '';
        return `<a href="#/r/${S.review.id}/${p.id}" ${p.id === S.route.page ? 'aria-current="page"' : ''}>${esc(p.label)} ${status}</a>`;
      }).join(''),
    ),
  );
}

function renderReview() {
  const r = S.review;
  refreshTermRe();
  renderHeader();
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
  renderTabs();
  if ($app.dataset.page !== S.route.page || $app.dataset.review !== r.id) {
    $app.replaceChildren();
    $app.dataset.page = S.route.page;
    $app.dataset.review = r.id;
  }
  ({ concepts: renderConcepts, flow: renderFlow, changes: renderChanges })[S.route.page]();
  renderDrawer();
}

const retrySection = (name) => `<button type="button" data-retry-section="${name}">Run again</button>`;

// ---------- page 1: before you read ----------

function renderConcepts() {
  const t = S.review.sections.overview;
  const sig = sigOf(t);
  const pending = taskState(t, { label: 'Reading the PR and the code it touches…', retry: retrySection('overview') });
  if (pending) {
    region($app, 'overview-state', sig, () => `<section class="page reading">${pending}</section>`);
    return;
  }
  $app.querySelector(':scope > [data-region="overview-state"]')?.remove();
  const o = t.data;
  const prereqEl = region($app, 'summary', sig, () => `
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
            <h4><button type="button" class="term-open" data-term="${esc(g.term)}" translate="no">${esc(g.term)}</button></h4>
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
    ${
      o.reading_order.length
        ? `<section class="page reading" aria-labelledby="h-order">
      <h2 id="h-order">Read the files in this order</h2>
      <ol class="read-order">${o.reading_order.map((r) => `<li>${fileChip(r.file)} <span>${mdi(r.why)}</span></li>`).join('')}</ol>
    </section>`
        : ''
    }`;
  });
  linkOnce(prereqEl);
  linkOnce(glossEl);
}

function termBadge(term) {
  const t = S.review.terms[term];
  if (!t) return '';
  if (isActive(t)) return '<p class="badge working">Exploring the code…</p>';
  return t.status === 'done' ? '<p class="badge done">Explored</p>' : '<p class="badge failed">Exploring failed</p>';
}

// ---------- side panel: term deep dive or selection Q&A ----------

async function openTerm(term) {
  openDrawer({ kind: 'term', key: term });
  try {
    await api(`/reviews/${S.review.id}/terms`, { method: 'POST', body: { term } });
  } catch (e) {
    toast(e.message, 'error');
  }
  refresh();
}

function openSelection(sid) {
  openDrawer({ kind: 'sel', key: sid });
}

function openDrawer(dr) {
  S.ui.drawer = dr;
  $drawer.dataset.sig = '';
  renderDrawer();
  if (!$drawer.open) $drawer.showModal();
  $drawer.querySelector('.drawer-body')?.scrollTo(0, 0);
}

function closeDrawer() {
  S.ui.drawer = null;
  if ($drawer.open) $drawer.close();
}

$drawer.addEventListener('close', () => {
  S.ui.drawer = null;
});
// A click on the dimmed backdrop lands on the <dialog> itself, outside its box.
$drawer.addEventListener('click', (ev) => {
  if (ev.target !== $drawer) return;
  const r = $drawer.getBoundingClientRect();
  if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeDrawer();
});

function renderDrawer() {
  const dr = S.ui.drawer;
  if (!dr || !S.review) return;
  const task = dr.kind === 'term' ? S.review.terms[dr.key] : S.review.selections?.[dr.key];
  const sig = `${dr.kind}|${dr.key}|${sigOf(task)}|${termSig}`;
  if ($drawer.dataset.sig === sig) return;
  $drawer.dataset.sig = sig;
  $drawer.replaceChildren(h(dr.kind === 'term' ? termDrawerHtml(dr.key, task) : selectionDrawerHtml(dr.key, task)));
  for (const el of $drawer.querySelectorAll('.md, .explain, .related li')) linkTerms(el);
}

const drawerHead = (title) => `
  <header class="drawer-head">
    <h2 id="drawer-title">${title}</h2>
    <button type="button" class="quiet" data-close-drawer>Close</button>
  </header>`;

const runMeta = (t, retryAttr) =>
  `<p class="run-meta">Answered in ${plural(Math.round((t.finishedAt - (t.startedAt ?? t.queuedAt)) / 1000), 'second')}${
    t.costUsd ? `, cost $${t.costUsd.toFixed(2)}` : ''
  }. <button type="button" class="link" ${retryAttr}>Run again</button></p>`;

function termDrawerHtml(term, t) {
  const g = glossary().find((x) => x.term === term);
  const state = taskState(t, {
    label: `Searching the codebase for ${term}…`,
    retry: `<button type="button" data-term-retry="${esc(term)}">Run again</button>`,
  });
  const d = t?.data;
  return `
    ${drawerHead(`<code translate="no">${esc(term)}</code>`)}
    <div class="drawer-body">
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
    }
    </div>`;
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

function selectionDrawerHtml(sid, s) {
  if (!s) return `${drawerHead('Your question')}<div class="drawer-body">${taskState(null, { label: '' })}</div>`;
  const state = taskState(s, {
    label: 'Reading the code around your selection…',
    retry: `<button type="button" data-sel-retry="${sid}">Run again</button>`,
  });
  const d = s.data;
  return `
    ${drawerHead(`<span translate="no">${esc(s.file.split('/').pop())}</span>, ${selRange(s)}`)}
    <div class="drawer-body">
    <section class="dsec">
      <p class="path" translate="no">${esc(s.file)}</p>
      ${selCodeHtml(s)}
      <p class="question"><b>You asked:</b> ${esc(s.question || 'Explain these lines.')}</p>
      ${s.parent ? `<p class="sub">Follow-up to <button type="button" class="link" data-open-sel="${s.parent}">your earlier question</button>.</p>` : ''}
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
      ${
        d.related?.length
          ? `<section class="dsec"><h3>Related code</h3><ul class="related">${d.related
              .map((r) => `<li>${fileChip(r.file, r.line)} ${mdi(r.why)}</li>`)
              .join('')}</ul></section>`
          : ''
      }
      ${runMeta(s, `data-sel-retry="${sid}"`)}
      <form class="followup" data-followup="${sid}">
        <label for="fu-${sid}">Ask a follow-up about these lines</label>
        <textarea id="fu-${sid}" name="q" rows="2" required></textarea>
        <div class="actions"><button type="submit" class="primary">Ask</button></div>
      </form>`
    }
    </div>`;
}

function linesTable(lines) {
  const sideLabel = { old: 'Removed', new: 'Added', context: 'Unchanged' };
  if (!lines?.length) return '<p class="empty">No line-level notes.</p>';
  return `<table class="lines"><caption class="sr-only">Each line, what it does, and its example output</caption>
    <thead><tr><th scope="col">Line</th><th scope="col">Code</th><th scope="col">What it does</th><th scope="col">Example output</th></tr></thead><tbody>
    ${lines
      .map(
        (l) => `<tr class="${esc(l.side)}">
          <td class="ln"><span class="sr-only">${sideLabel[l.side] ?? ''} </span><span aria-hidden="true">${l.side === 'old' ? '−' : l.side === 'new' ? '+' : ''}</span>${l.line_no ?? ''}</td>
          <td><code translate="no">${esc(String(l.code ?? '').trim())}</code></td>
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
  const sig = sigOf(t);
  const el = region($app, 'flow', sig, () => {
    const pending = taskState(t, { label: 'Tracing the flow before and after the change…', retry: retrySection('flow') });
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
      ${f.notes ? `<section class="page reading" aria-labelledby="h-notes"><h2 id="h-notes">Notes</h2><div class="md prose">${md(f.notes)}</div></section>` : ''}`;
  });
  if (t.status === 'done' && el.dataset.drawn !== sig) {
    el.dataset.drawn = sig;
    renderMermaid(el.querySelector('[data-mermaid="before"]'), t.data.before.mermaid);
    renderMermaid(el.querySelector('[data-mermaid="after"]'), t.data.after.mermaid);
  }
  linkOnce(el);
}

// ---------- page 3: what changed + diff ----------

function renderChanges() {
  const t = S.review.sections.changes;
  const sig = sigOf(t);
  const sumEl = region($app, 'changes-summary', sig, () => {
    const pending = taskState(t, { label: 'Comparing how the code behaved before and after…', retry: retrySection('changes') });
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
                    .map((f) => `<button type="button" class="file-chip" data-file-jump="${esc(f)}" aria-label="Show ${esc(f)} in the diff">${esc(f)}</button>`)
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
      </section>`;
  });
  linkOnce(sumEl);
  const sels = Object.entries(S.review.selections ?? {}).reverse();
  region($app, 'questions', sels.map(([k, v]) => `${k}:${v.status}`).join(','), () =>
    sels.length
      ? `<section class="page reading" aria-labelledby="h-q"><h2 id="h-q">Your questions</h2>
        <ul class="qlist">${sels
          .map(
            ([sid, s]) => `<li>
              <button type="button" class="link" data-open-sel="${sid}">${esc(s.question || 'Explain these lines')}</button>
              <span class="sub" translate="no">${esc(s.file.split('/').pop())}, ${selRange(s)}</span>
              <span class="pill ${s.status}">${{ done: 'Answered', error: 'Failed', running: 'Working', queued: 'Waiting' }[s.status] ?? 'Waiting'}</span></li>`,
          )
          .join('')}</ul></section>`
      : '',
  );
  // Rebuilt once when the changes analysis lands so per-line examples appear under each line.
  const diffEl = region($app, 'diff', `${S.review.id}|${S.ui.diffMode}|${sig}`, renderDiffTool);
  fillNotes(diffEl);
  if (S.ui.jumpTo) {
    const path = S.ui.jumpTo;
    S.ui.jumpTo = null;
    jumpToFile(path);
  }
}

function defaultCollapsed() {
  const set = new Set();
  for (const f of S.review.diff.files) if (f.generated || f.binary || f.additions + f.deletions > 600) set.add(f.index);
  return set;
}

function renderDiffTool() {
  const files = S.review.diff.files;
  S.ui.collapsed ??= defaultCollapsed();
  return `
    <section class="page wide diff-tool" aria-labelledby="h-diff">
      <div class="diff-head">
        <div>
          <h2 id="h-diff">Diff</h2>
          <p class="sub">Select any code to ask about it, or use “Ask about this change” under a change.</p>
        </div>
        <div class="toolbar" role="group" aria-label="Diff display">
          <div class="seg" role="group" aria-label="Layout">
            <button type="button" data-diff-mode="split" aria-pressed="${S.ui.diffMode === 'split'}">Side by side</button>
            <button type="button" data-diff-mode="unified" aria-pressed="${S.ui.diffMode === 'unified'}">Inline</button>
          </div>
          <label class="check"><input type="checkbox" data-toggle-notes ${S.ui.showNotes ? 'checked' : ''} /> Change notes</label>
          <label class="check"><input type="checkbox" data-toggle-lineex ${S.ui.showLineEx ? 'checked' : ''} /> Line examples</label>
          <button type="button" class="quiet" data-collapse-all>Collapse all</button>
          <button type="button" class="quiet" data-expand-all>Expand all</button>
        </div>
      </div>
      <div class="diff-layout ${S.ui.showNotes ? '' : 'hide-notes'} ${S.ui.showLineEx ? '' : 'hide-lineex'}">
        <nav class="filelist" aria-label="Changed files"><ul>${files
          .map(
            (f) => `<li><button type="button" data-file-jump="${esc(f.path)}" title="${esc(f.path)}">
              <span class="st ${f.status}">${esc(f.status)}</span>
              <span class="fname" translate="no">${esc(f.path.split('/').pop())}<small>${esc(f.path.split('/').slice(0, -1).join('/'))}</small></span>
              <span class="stat"><span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span></span></button></li>`,
          )
          .join('')}</ul></nav>
        <div class="files-col">${files.map(renderFile).join('')}</div>
      </div>
    </section>`;
}

function renderFile(f) {
  const collapsed = S.ui.collapsed.has(f.index);
  const link = githubLink(f.path);
  return `
    <article class="dfile ${collapsed ? 'collapsed' : ''}" data-file="${f.index}" id="file-${f.index}" aria-labelledby="fh-${f.index}">
      <div class="dfile-head">
        <button type="button" class="dfile-toggle" id="fh-${f.index}" data-toggle-file="${f.index}" aria-expanded="${!collapsed}" aria-controls="fb-${f.index}">
          <span class="chev" aria-hidden="true"></span>
          <span class="st ${f.status}">${esc(f.status)}</span>
          <code translate="no">${f.status === 'renamed' ? `${esc(f.oldPath)} to ` : ''}${esc(f.path)}</code>
          <span class="stat"><span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span></span>
          ${f.generated ? '<span class="badge">Generated</span>' : ''}
        </button>
        ${link ? `<a href="${link}" target="_blank" rel="noreferrer" class="gh">Open on GitHub<span class="sr-only">: ${esc(f.path)}</span></a>` : ''}
      </div>
      <div class="dfile-body" id="fb-${f.index}">${collapsed ? '' : renderFileBody(f)}</div>
    </article>`;
}

// Per-line "what + example" from the changes analysis, keyed `old:<n>` / `new:<n>`.
function lineExamples(f) {
  const map = new Map();
  for (const b of f.blocks) for (const x of blockNote(b.id)?.lines ?? []) map.set(`${x.side}:${x.line_no}`, x);
  return map;
}

const lineExHtml = (x) =>
  x
    ? `<div class="lx"><span class="lx-what">${mdi(x.what)}</span>${x.example ? `<span class="lx-eg"><span class="sr-only">Example: </span>${mdi(x.example)}</span>` : ''}</div>`
    : '';

function renderFileBody(f) {
  if (f.binary) return '<p class="empty pad">Binary file. Nothing to show.</p>';
  if (!f.hunks.length) return '<p class="empty pad">No content changes (rename or mode change only).</p>';
  const lang = langFor(f.path);
  // New and deleted files have only one side, so side-by-side would leave half the width empty.
  const split = S.ui.diffMode === 'split' && f.status !== 'added' && f.status !== 'deleted';
  const cols = split ? 4 : 3;
  const ex = lineExamples(f);
  const colgroup = split ? '<col class="ln"><col><col class="ln"><col>' : '<col class="ln"><col class="ln"><col>';
  const out = [
    `<table class="diff ${split ? 'split' : 'unified'}"><caption class="sr-only">Changes in ${esc(f.path)}</caption><colgroup>${colgroup}</colgroup><tbody>`,
  ];
  const noteRow = (b) => `<tr class="note-row"><td colspan="${cols}"><div class="note" data-block="${b}"></div></td></tr>`;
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
          const dx = d && ex.get(`old:${d.l.o}`);
          const ax = a && ex.get(`new:${a.l.n}`);
          if (dx || ax) out.push(`<tr class="lx-row"><td></td><td class="lxc del">${lineExHtml(dx)}</td><td></td><td class="lxc add">${lineExHtml(ax)}</td></tr>`);
        }
      } else {
        for (const d of dels) {
          out.push(`<tr>${lnCell(d.l.o, 'del', 'removed')}<td class="ln del"></td>${code(d, 'del')}</tr>`);
          const dx = ex.get(`old:${d.l.o}`);
          if (dx) out.push(`<tr class="lx-row"><td></td><td></td><td class="lxc del">${lineExHtml(dx)}</td></tr>`);
        }
        for (const a of adds) {
          out.push(`<tr><td class="ln add"></td>${lnCell(a.l.n, 'add', 'added')}${code(a, 'add')}</tr>`);
          const ax = ex.get(`new:${a.l.n}`);
          if (ax) out.push(`<tr class="lx-row"><td></td><td></td><td class="lxc add">${lineExHtml(ax)}</td></tr>`);
        }
      }
      out.push(noteRow(b), '</tbody><tbody>');
    }
  });
  out.push('</tbody></table>');
  return out.join('');
}

function blockNote(id) {
  return S.review.sections.changes?.data?.block_notes?.find((n) => n.block_id === id);
}

// Updates each change's note in place; diff rows are not rebuilt by polling.
function fillNotes(root) {
  const ct = S.review.sections.changes;
  for (const el of root.querySelectorAll('.note[data-block]')) {
    const id = el.dataset.block;
    const deep = S.review.blocks[id];
    const sig = `${sigOf(ct)}|${sigOf(deep)}|${termSig}`;
    if (el.dataset.sig === sig) continue;
    el.dataset.sig = sig;
    el.replaceChildren(h(noteHtml(id, ct, deep)));
    linkTerms(el);
  }
}

// "file.go line 653": names a change for screen readers and buttons.
function blockLabel(id) {
  for (const f of S.review.diff.files) {
    const b = f.blocks.find((x) => x.id === id);
    if (b) return `${f.path.split('/').pop()} line ${b.additions ? b.newStart : b.oldStart}`;
  }
  return id;
}

function noteHtml(id, ct, deep) {
  const where = esc(blockLabel(id));
  const n = ct?.status === 'done' ? blockNote(id) : null;
  const parts = ['<div class="note-head">'];
  if (isActive(ct)) parts.push('<p class="sub"><span class="spinner sm" aria-hidden="true"></span> Explaining this change…</p>');
  else if (n) parts.push(`<p class="note-summary">${mdi(n.summary)}</p>`);
  else parts.push('<p class="sub">No note for this change.</p>');
  const deepBtn = !deep
    ? `<button type="button" class="quiet" data-explain-block="${id}" aria-label="Explain line by line: change at ${where}">Explain line by line</button>`
    : isActive(deep)
      ? ''
      : `<button type="button" class="quiet" data-explain-block="${id}" data-retry="1" aria-label="Explain line by line again: change at ${where}">Explain line by line again</button>`;
  parts.push(
    `<div class="note-actions">${deepBtn}<button type="button" class="quiet" data-ask-block="${id}" aria-label="Ask about the change at ${where}">Ask about this change</button></div></div>`,
  );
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

function jumpToFile(path) {
  const f = S.review.diff.files.find((x) => x.path === path || x.path.endsWith(`/${path}`) || x.path.endsWith(path));
  if (!f) return toast(`${path} is not part of this diff.`, 'error');
  if (S.ui.collapsed.has(f.index)) toggleFile(f.index);
  const el = document.getElementById(`file-${f.index}`);
  el?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  el?.querySelector('.dfile-toggle')?.focus({ preventScroll: true });
}

function toggleFile(index) {
  const el = document.getElementById(`file-${index}`);
  const f = S.review.diff.files[index];
  const body = el.querySelector('.dfile-body');
  const open = S.ui.collapsed.has(index);
  if (open) {
    S.ui.collapsed.delete(index);
    body.innerHTML = renderFileBody(f);
    fillNotes(body);
  } else {
    S.ui.collapsed.add(index);
    body.replaceChildren();
  }
  el.classList.toggle('collapsed', !open);
  el.querySelector('.dfile-toggle').setAttribute('aria-expanded', String(open));
}

// ---------- select code → ask ----------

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
  if (!fileEl) return null;
  const side = fileEl.querySelector('table.diff')?.dataset.selSide;
  const col = side === 'old' ? 1 : side === 'new' ? 3 : null;
  const keys = [...fileEl.querySelectorAll('td.code[data-k]')]
    .filter((td) => (col === null || td.cellIndex === col) && cellSelected(td, range))
    .map((td) => td.dataset.k);
  if (!keys.length) return null;
  return { file: S.review.diff.files[Number(fileEl.dataset.file)].path, keys: [...new Set(keys)], rect: { left: point.x, bottom: point.y + 6 } };
}

// Lines of one change block, for asking without a mouse selection.
function blockLines(blockId) {
  for (const f of S.review.diff.files) {
    if (!f.blocks.some((b) => b.id === blockId)) continue;
    const keys = [];
    f.hunks.forEach((hk, hi) => hk.lines.forEach((l, i) => l.b === blockId && keys.push(`${hi}:${i}`)));
    return { file: f.path, keys };
  }
  return null;
}

function showAsk(s, { focus = false, returnFocus = null } = {}) {
  pendingSel = { ...s, returnFocus };
  const n = s.keys.length;
  $ask.innerHTML = `
    <p id="ask-title" class="ask-title">Ask about ${plural(n, 'line')}</p>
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
  if ($ask.hidden) return;
  const target = pendingSel?.returnFocus;
  $ask.hidden = true;
  pendingSel = null;
  if (restoreFocus) target?.focus();
}

$ask.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!pendingSel) return;
  const { file, keys } = pendingSel;
  const question = $ask.q.value;
  const btn = $ask.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const { id } = await api(`/reviews/${S.review.id}/selections`, { method: 'POST', body: { file, keys, question } });
    hideAsk();
    getSelection().removeAllRanges();
    await refresh();
    openSelection(id);
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Explain';
  }
});

// Side-by-side diffs: a drag is locked to the column it starts in. Without this the
// browser selects table rows left to right, pulling in the other side's lines.
document.addEventListener('mousedown', (ev) => {
  if (ev.target.closest('.ask-pop')) return;
  for (const t of document.querySelectorAll('table.diff[data-sel-side]')) delete t.dataset.selSide;
  const td = ev.target.closest('table.diff.split td');
  if (td && ev.button === 0) td.closest('table').dataset.selSide = td.cellIndex < 2 ? 'old' : 'new';
});

document.addEventListener('mouseup', (ev) => {
  if (ev.target.closest('.ask-pop, dialog, button, a, input, textarea, select, label')) return;
  const point = { x: ev.clientX, y: ev.clientY };
  // The selection is final only after this mouseup has been processed.
  setTimeout(() => {
    const s = S.route.page === 'changes' && S.review?.status === 'ready' ? selectedDiffLines(point) : null;
    if (s) showAsk(s);
    else hideAsk();
  });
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
    'button[data-term],[data-term-retry],[data-close-drawer],[data-retry-section],[data-explain-block],[data-ask-block],[data-file-jump],[data-toggle-file],[data-diff-mode],[data-collapse-all],[data-expand-all],[data-expand],[data-delete-review],[data-open-sel],[data-sel-retry],[data-ask-close],[data-reload-home]',
  );
  if (!t) return;
  const d = t.dataset;
  const id = S.review?.id;
  if (d.term !== undefined) return S.review?.status === 'ready' && openTerm(d.term);
  if (d.closeDrawer !== undefined) return closeDrawer();
  if (d.askClose !== undefined) return hideAsk({ restoreFocus: true });
  if (d.reloadHome !== undefined) return renderHome();
  if (d.openSel) return openSelection(d.openSel);
  if (d.termRetry !== undefined) {
    return act(async () => {
      await api(`/reviews/${id}/terms`, { method: 'POST', body: { term: d.termRetry, retry: true } });
      await refresh();
    });
  }
  if (d.selRetry) {
    return act(async () => {
      await api(`/reviews/${id}/selections/${d.selRetry}/retry`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.retrySection) {
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${id}/sections/${d.retrySection}/retry`, { method: 'POST', body: {} });
      await refresh();
    });
  }
  if (d.explainBlock) {
    t.disabled = true;
    return act(async () => {
      await api(`/reviews/${id}/blocks/${d.explainBlock}`, { method: 'POST', body: { retry: !!d.retry } });
      await refresh();
    });
  }
  if (d.askBlock) {
    const s = blockLines(d.askBlock);
    if (s) showAsk({ ...s, rect: t.getBoundingClientRect() }, { focus: true, returnFocus: t });
    return;
  }
  if (d.fileJump) {
    if (S.route.page !== 'changes') {
      S.ui.jumpTo = d.fileJump;
      location.hash = `#/r/${id}/changes`;
    } else jumpToFile(d.fileJump);
    return;
  }
  if (d.toggleFile !== undefined) return toggleFile(Number(d.toggleFile));
  if (d.diffMode) {
    S.ui.diffMode = d.diffMode;
    return renderReview();
  }
  if (d.collapseAll !== undefined || d.expandAll !== undefined) {
    S.ui.collapsed = d.collapseAll !== undefined ? new Set(S.review.diff.files.map((f) => f.index)) : new Set();
    $app.querySelector('[data-region="diff"]').dataset.sig = '';
    return renderReview();
  }
  if (d.expand !== undefined) {
    const wide = t.closest('.flow-pane').classList.toggle('wide');
    t.setAttribute('aria-pressed', String(wide));
    t.textContent = wide ? 'Show narrower' : 'Show wider';
    return;
  }
  if (d.deleteReview) {
    const title = t.closest('li')?.querySelector('a')?.textContent ?? 'this review';
    if (!confirm(`Delete “${title}”? Its explanations and checked-out code are removed.`)) return;
    return act(async () => {
      await api(`/reviews/${d.deleteReview}`, { method: 'DELETE' });
      toast(`Deleted “${title}”.`);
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
  if (ev.target.matches('[data-toggle-lineex]')) {
    S.ui.showLineEx = ev.target.checked;
    document.querySelector('.diff-layout')?.classList.toggle('hide-lineex', !S.ui.showLineEx);
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$ask.hidden) {
    ev.preventDefault();
    hideAsk({ restoreFocus: true });
  }
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
    ev.target.closest('form.ask-pop, form.followup')?.requestSubmit();
  }
});

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('form.followup');
  if (!form) return;
  ev.preventDefault();
  const sid = form.dataset.followup;
  const parent = S.review.selections[sid];
  const question = form.q.value.trim();
  if (!question) return form.q.focus();
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Asking…';
  try {
    const { id } = await api(`/reviews/${S.review.id}/selections`, {
      method: 'POST',
      body: { file: parent.file, keys: parent.lines.map((l) => l.k), question, parent: sid },
    });
    await refresh();
    openSelection(id);
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Ask';
  }
});

onRoute();
