// A review as one self-contained HTML file: the app, its libraries, fonts and the review
// data inlined, opening read-only and offline. Scripts are embedded as base64 data: URLs,
// so nothing in them (e.g. "<!--" in the vendored libraries) can break out of a tag.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dataUrl = (mime, buf) => `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const MODULES = ['marked.esm.js', 'purify.es.mjs', 'highlight.min.js'];

// No network at all: everything the page needs is inside it, so agent-written markdown
// cannot load a remote image (a beacon) when the file is opened.
const CSP = "default-src 'none'; script-src data:; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

// What leaves the machine: drops local paths and the server log, and the conversations
// (chats and code questions), since an export is read-only and has no chat. Error messages
// and agent text can quote the checkout or clone path (git -C <path> …), so strings are
// scrubbed of the review's local paths and the home folder; the PR's own diffs are left
// as they are.
export function exportCopy(review) {
  const { log, chats, chatSeq, selections, selSeq, ...rest } = review;
  const copy = {
    ...rest,
    input: { ...review.input, repoPath: '' },
    workspace: review.workspace ? { kind: review.workspace.kind, missing: true } : null,
  };
  const local = [review.workspace?.path, review.workspace?.gitDir, review.input?.repoPath].filter((p) => typeof p === 'string' && p.length > 1);
  // The home folder as a whole path component: /root does not match /rootfs.
  const home = homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homeRe = home.length > 1 ? new RegExp(`${home}(?![\\w.-])`, 'g') : null;
  const scrub = (s) => {
    for (const p of local) s = s.split(p).join('<local path>');
    return homeRe ? s.replace(homeRe, '~') : s;
  };
  const walk = (v, key) => {
    if (key === 'diff') return v;
    if (typeof v === 'string') return scrub(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(copy);
}

// File name for the download, e.g. "acme-api-2968-review.html".
export function exportName(review) {
  const m = review.meta;
  const base = m.number ? `${m.repo}-${m.number}` : m.title;
  return `${String(base).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'review'}-review.html`;
}

export async function buildExport({ publicDir, review, version }) {
  const read = (p) => readFile(join(publicDir, p));
  const [index, css, app, mermaid] = await Promise.all(['index.html', 'style.css', 'app.js', 'vendor/mermaid.min.js'].map(read));

  let code = app.toString('utf8');
  for (const name of MODULES) {
    const spec = `'/vendor/${name}'`;
    if (!code.includes(spec)) throw new Error(`export: app.js no longer imports ${spec}`);
    code = code.replace(spec, `'${dataUrl('text/javascript', await read(`vendor/${name}`))}'`);
  }

  let style = css.toString('utf8');
  for (const [, font] of style.matchAll(/url\('\/vendor\/fonts\/([\w.-]+\.woff2)'\)/g)) {
    style = style.replace(`url('/vendor/fonts/${font}')`, `url('${dataUrl('font/woff2', await read(`vendor/fonts/${font}`))}')`);
  }

  // JSON inside a script element: escaping "<" keeps "</script>" in review text inert.
  const data = JSON.stringify({ review: exportCopy(review), exportedAt: Date.now(), version }).replace(/</g, '\\u003c');
  const body = /<body>([\s\S]*)<\/body>/.exec(index.toString('utf8'))[1];
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta http-equiv="Content-Security-Policy" content="${CSP}" />
    <title>${escHtml(review.meta.title)} | PR Review Agent export</title>
    <style>${style}</style>
    <script src="${dataUrl('text/javascript', mermaid)}"></script>
    <script type="application/json" id="pr-review-export">${data}</script>
    <script type="module" src="${dataUrl('text/javascript', code)}"></script>
  </head>
  <body>${body}</body>
</html>
`;
}
