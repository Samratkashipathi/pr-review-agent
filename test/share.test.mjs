import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { buildExport, exportCopy, exportName } from '../lib/export.mjs';
import { compareVersions, installSpec, latestTag } from '../lib/update.mjs';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const review = {
  id: 'r1',
  rev: 3,
  meta: { title: 'Fix </script><script>alert(1)</script> & stuff', owner: 'acme', repo: 'shop', number: 42 },
  input: { engine: 'omp', repoPath: '/Users/me/secret-path' },
  workspace: { kind: 'worktree', path: '/Users/me/.pr-review-agent/worktrees/r1', gitDir: '/Users/me/code/shop' },
  // Failed git runs quote their -C path; those messages are kept on the review.
  restore: { status: 'error', error: 'git -C /Users/me/code/shop fetch… exited 128:\nfatal: no access' },
  update: { status: 'error', error: 'git -C /Users/me/.pr-review-agent/worktrees/r1 checkout… exited 1' },
  log: [{ msg: 'local detail' }],
  sections: { overview: { status: 'done', data: { summary: 'Ends a script tag: </script>' } } },
  chats: { 'chat:C1': { key: 'chat:C1', messages: [{ role: 'user', text: 'private question' }] } },
  chatSeq: 1,
  selections: { S1: { question: 'private code question' } },
  selSeq: 1,
};

test('export embeds review text inertly and leaves out local paths', async () => {
  const html = await buildExport({ publicDir: PUBLIC, review, version: '0.2.0' });
  // The only literal closing script tags are the three the template writes.
  assert.equal(html.match(/<\/script>/g).length, 3);
  assert.ok(!html.includes('/Users/me'), 'local paths must not leave the machine, not even inside error messages');
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="[^"]*img-src data:;/, 'no remote images: agent markdown cannot beacon');
  assert.ok(!html.includes('local detail'), 'the server log is dropped');
  const json = JSON.parse(/<script type="application\/json" id="pr-review-export">([\s\S]*?)<\/script>/.exec(html)[1]);
  assert.ok(!html.includes('private question') && !html.includes('private code question'), 'conversations are left out');
  assert.equal(json.review.sections.overview.data.summary, 'Ends a script tag: </script>');
  assert.ok(!/(src|href)="\/|url\('\//.test(html), 'no reference back to the local server');
  assert.match(html, /<title>Fix &lt;\/script&gt;/);
});

test('the export scrubs the home folder as a whole path, and never the PR diff', () => {
  const home = homedir();
  const copy = exportCopy({
    meta: {},
    input: {},
    workspace: null,
    update: { error: `git -C ${home}/code/x fetch failed; ${home}fs is another folder` },
    diff: { files: [{ path: 'a', hunks: [{ lines: [{ s: `const p = '${home}/code'` }] }] }] },
  });
  assert.equal(copy.update.error, `git -C ~/code/x fetch failed; ${home}fs is another folder`);
  assert.equal(copy.diff.files[0].hunks[0].lines[0].s, `const p = '${home}/code'`);
});

test('export file names are safe', () => {
  assert.equal(exportName(review), 'shop-42-review.html');
  assert.equal(exportName({ meta: { title: '../../etc/passwd' } }), 'etc-passwd-review.html');
});

test('update check picks the newest version tag', () => {
  const out = 'a\trefs/tags/v0.2.0\nb\trefs/tags/v0.10.1\nc\trefs/tags/v0.9.9\nd\trefs/tags/latest\n';
  assert.equal(latestTag(out), '0.10.1');
  assert.equal(compareVersions('0.10.1', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(installSpec('git+ssh://git@github.com/acme/pr-review-agent.git'), 'acme/pr-review-agent');
  assert.equal(installSpec('git+https://github.com/acme/pr-review-agent.git'), 'acme/pr-review-agent');
});
