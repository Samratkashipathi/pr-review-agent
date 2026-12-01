import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildExport, exportName } from '../lib/export.mjs';
import { compareVersions, installSpec, latestTag } from '../lib/update.mjs';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const review = {
  id: 'r1',
  rev: 3,
  meta: { title: 'Fix </script><script>alert(1)</script> & stuff', owner: 'acme', repo: 'shop', number: 42 },
  input: { engine: 'omp', repoPath: '/Users/me/secret-path' },
  workspace: { kind: 'worktree', path: '/Users/me/.pr-review-agent/worktrees/r1' },
  log: [{ msg: 'local detail' }],
  sections: { overview: { status: 'done', data: { summary: 'Ends a script tag: </script>' } } },
};

test('export embeds review text inertly and leaves out local paths', async () => {
  const html = await buildExport({ publicDir: PUBLIC, review, version: '0.2.0' });
  // The only literal closing script tags are the three the template writes.
  assert.equal(html.match(/<\/script>/g).length, 3);
  assert.ok(!html.includes('/Users/me'), 'local paths must not leave the machine');
  assert.ok(!html.includes('local detail'), 'the server log is dropped');
  const json = JSON.parse(/<script type="application\/json" id="pr-review-export">([\s\S]*?)<\/script>/.exec(html)[1]);
  assert.equal(json.review.sections.overview.data.summary, 'Ends a script tag: </script>');
  assert.ok(!/(src|href)="\/|url\('\//.test(html), 'no reference back to the local server');
  assert.match(html, /<title>Fix &lt;\/script&gt;/);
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
  assert.equal(installSpec('git+ssh://git@github.com/acme/pr-review-agent.git'), 'github:acme/pr-review-agent');
});
