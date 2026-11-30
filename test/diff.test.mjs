import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBlockForPrompt, formatSelectionForPrompt, parseDiff, pickLines } from '../lib/diff.mjs';
import { looksLikeDiff, parsePrRef } from '../lib/source.mjs';

const DIFF = `diff --git a/src/a.go b/src/a.go
index 111..222 100644
--- a/src/a.go
+++ b/src/a.go
@@ -1,5 +1,6 @@ package a
 package a
-func F() int { return 1 }
+func F() int { return 2 }
+// -- not a header
 
 x
--- y
+++ z
@@ -20 +21 @@ func G()
-old
+new
\\ No newline at end of file
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
diff --git a/old.go b/renamed.go
similarity index 90%
rename from old.go
rename to renamed.go
diff --git a/go.sum b/go.sum
deleted file mode 100644
--- a/go.sum
+++ /dev/null
@@ -1 +0,0 @@
-x v1
`;

test('parses files, statuses, line numbers and blocks', () => {
  const d = parseDiff(DIFF);
  assert.deepEqual(
    d.files.map((f) => [f.path, f.status, f.generated]),
    [
      ['src/a.go', 'modified', false],
      ['new.txt', 'added', false],
      ['renamed.go', 'renamed', false],
      ['go.sum', 'deleted', true],
    ],
  );
  const a = d.files[0];
  // `--- y` / `+++ z` inside a hunk are content, not file headers.
  assert.equal(a.hunks.length, 2);
  assert.equal(a.additions, 4);
  assert.equal(a.deletions, 3);
  assert.deepEqual(
    a.blocks.map((b) => b.id),
    ['B1', 'B2', 'B3'],
  );
  const h0 = a.hunks[0].lines;
  assert.deepEqual(h0[1], { t: 'del', o: 2, n: null, s: 'func F() int { return 1 }', b: 'B1' });
  assert.deepEqual(h0[3], { t: 'add', o: null, n: 3, s: '// -- not a header', b: 'B1' });
  assert.equal(h0[4].t, 'ctx');
  assert.deepEqual([h0[4].o, h0[4].n], [3, 4]);
  assert.deepEqual(
    h0.slice(6).map((l) => [l.t, l.s, l.b]),
    [
      ['del', '-- y', 'B2'],
      ['add', '++ z', 'B2'],
    ],
  );
  assert.equal(a.hunks[1].lines[1].noNewline, true);
  assert.equal(d.blockCount, 5);
});

test('formats a block with its hunk context and line numbers', () => {
  const d = parseDiff(DIFF);
  const b = formatBlockForPrompt(d, 'B1');
  assert.match(b.text, /^>> - {4}2 │func F\(\) int \{ return 1 \}$/m);
  assert.match(b.text, /^>> \+ {4}2 │func F\(\) int \{ return 2 \}$/m);
  assert.match(b.text, /^ {4} {4}1 │package a$/m);
});

test('resolves selected line keys and marks only them', () => {
  const d = parseDiff(DIFF);
  const sel = pickLines(d, 'src/a.go', ['0:2', '0:1', '0:2']);
  assert.deepEqual(
    sel.lines.map((l) => [l.k, l.t, l.o, l.n]),
    [
      ['0:1', 'del', 2, null],
      ['0:2', 'add', null, 2],
    ],
  );
  const text = formatSelectionForPrompt(sel.file, sel.lines);
  assert.equal(text.split('\n').filter((l) => l.startsWith('>>')).length, 2);
  assert.equal(pickLines(d, 'src/a.go', ['0:99']), null);
  assert.equal(pickLines(d, 'nope.go', ['0:1']), null);
});

test('detects input kinds', () => {
  assert.equal(looksLikeDiff(DIFF), true);
  assert.equal(looksLikeDiff('https://github.com/o/r/pull/12'), false);
  assert.deepEqual(parsePrRef('https://github.com/o/r-x/pull/12/files'), { owner: 'o', repo: 'r-x', number: 12 });
  assert.deepEqual(parsePrRef('o/r#7'), { owner: 'o', repo: 'r', number: 7 });
  assert.deepEqual(parsePrRef('#7'), { owner: null, repo: null, number: 7 });
  assert.equal(parsePrRef('hello'), null);
});
