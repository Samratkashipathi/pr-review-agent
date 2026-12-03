// Unified diff parsing. Every contiguous run of removed/added lines inside a
// hunk becomes a "block" with a stable id (B1, B2, ...) that the agent uses to
// attach explanations to exact places in the diff.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

const GENERATED_RE = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|go\.sum|go\.work\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock)$/,
  /(^|\/)(generated|__generated__|mocks?|vendor|dist|build)\//,
  /\.(pb\.go|pb\.gw\.go|min\.js|min\.css|snap|map)$/,
  /_gen\.go$|_mock\.go$|\.gen\.(ts|go)$/,
  /(^|\/)docs\/(docs\.go|swagger\.(json|yaml))$/,
];

export function isGeneratedPath(path) {
  return GENERATED_RE.some((re) => re.test(path));
}

function stripPrefix(p) {
  if (p === '/dev/null') return null;
  return p.replace(/^"|"$/g, '').replace(/^[ab]\//, '').replace(/\t.*$/, '');
}

export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let block = null;
  let blockSeq = 0;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const startFile = (oldPath, newPath) => {
    file = {
      index: files.length,
      oldPath,
      newPath,
      path: newPath ?? oldPath ?? '',
      status: 'modified',
      binary: false,
      generated: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      blocks: [],
    };
    files.push(file);
    hunk = null;
    block = null;
  };

  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const tag = raw[0];
      const body = raw.slice(1);
      if (tag === '\\') {
        const last = hunk.lines[hunk.lines.length - 1];
        if (last) last.noNewline = true;
        continue;
      }
      if (tag === '-' || tag === '+') {
        if (!block) {
          block = {
            id: `B${++blockSeq}`,
            file: file.index,
            hunk: hunk.index,
            oldStart: oldNo,
            newStart: newNo,
            additions: 0,
            deletions: 0,
          };
          file.blocks.push(block);
        }
        if (tag === '-') {
          hunk.lines.push({ t: 'del', o: oldNo++, n: null, s: body, b: block.id });
          oldLeft--;
          block.deletions++;
          file.deletions++;
        } else {
          hunk.lines.push({ t: 'add', o: null, n: newNo++, s: body, b: block.id });
          newLeft--;
          block.additions++;
          file.additions++;
        }
        continue;
      }
      // ' ' context, or an empty line whose leading space was stripped by an editor.
      if (tag === ' ' || raw === '') {
        hunk.lines.push({ t: 'ctx', o: oldNo++, n: newNo++, s: body });
        oldLeft--;
        newLeft--;
        block = null;
        continue;
      }
      // Malformed counts: fall through and treat as a header line.
      hunk = null;
      block = null;
    }

    // "\ No newline at end of file" usually follows the hunk's last line.
    if (raw.startsWith('\\') && hunk) {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
      continue;
    }

    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git (?:"?a\/(.*?)"?) (?:"?b\/(.*?)"?)$/.exec(raw);
      startFile(m?.[1] ?? null, m?.[2] ?? null);
      continue;
    }
    const h = HUNK_RE.exec(raw);
    if (h) {
      if (!file) startFile(null, null);
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      hunk = { index: file.hunks.length, header: raw, context: h[5], oldStart: oldNo, newStart: newNo, lines: [] };
      file.hunks.push(hunk);
      block = null;
      continue;
    }
    if (raw.startsWith('--- ')) {
      // Plain `diff -u` output has no `diff --git` line; a `---` after hunks starts a new file.
      if (!file || file.hunks.length) startFile(null, null);
      file.oldPath = stripPrefix(raw.slice(4));
      continue;
    }
    if (!file) continue;
    if (raw.startsWith('+++ ')) {
      file.newPath = stripPrefix(raw.slice(4));
    } else if (raw.startsWith('new file mode')) {
      file.status = 'added';
    } else if (raw.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (raw.startsWith('rename from ')) {
      file.status = 'renamed';
      file.oldPath = raw.slice(12);
    } else if (raw.startsWith('rename to ')) {
      file.status = 'renamed';
      file.newPath = raw.slice(10);
    } else if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) {
      file.binary = true;
    }
  }

  for (const f of files) {
    if (f.oldPath === null && f.newPath) f.status = 'added';
    if (f.newPath === null && f.oldPath) f.status = 'deleted';
    f.path = f.newPath ?? f.oldPath ?? '(unknown)';
    f.generated = isGeneratedPath(f.path);
  }

  return {
    files,
    blockCount: blockSeq,
    additions: files.reduce((a, f) => a + f.additions, 0),
    deletions: files.reduce((a, f) => a + f.deletions, 0),
  };
}

// Renders the parsed diff for an LLM prompt. Each block is preceded by a
// `<<B#>>` marker. Generated and binary files and anything past `maxChars` are listed
// by name only; `omitted` ([{ path, why }]) names them so the prompt and the UI can say
// which changes the agent was not shown.
export function formatDiffForPrompt(parsed, maxChars = 220_000) {
  const out = [];
  let used = 0;
  const omitted = [];
  for (const f of parsed.files) {
    const rename = f.status === 'renamed' ? ` (renamed from ${f.oldPath})` : '';
    const head = `=== FILE ${f.path} [${f.status}${f.binary ? ', binary' : ''}]${rename} +${f.additions} -${f.deletions}`;
    if (f.binary || f.generated) {
      omitted.push({ path: f.path, why: f.binary ? 'binary' : 'generated' });
      out.push(`${head}\n(content omitted: ${f.binary ? 'binary' : 'generated or lockfile, judged by its path'})`);
      continue;
    }
    const body = [head];
    for (const h of f.hunks) {
      body.push(h.header);
      let cur = null;
      for (const l of h.lines) {
        if (l.b && l.b !== cur) body.push(`<<${l.b}>>`);
        cur = l.b ?? null;
        body.push(promptLine(l));
      }
    }
    const chunk = body.join('\n');
    if (used + chunk.length > maxChars) {
      omitted.push({ path: f.path, why: 'size' });
      out.push(`${head}\n(content omitted for size; read it from the workspace)`);
      continue;
    }
    used += chunk.length;
    out.push(chunk);
  }
  return { text: out.join('\n\n'), omitted };
}

export function findBlock(parsed, blockId) {
  for (const f of parsed.files) {
    const b = f.blocks.find((x) => x.id === blockId);
    if (b) return { file: f, block: b, hunk: f.hunks[b.hunk] };
  }
  return null;
}

function promptLine(l) {
  const sign = l.t === 'del' ? '-' : l.t === 'add' ? '+' : ' ';
  return `${sign}${String(l.t === 'del' ? l.o : l.n).padStart(5)} │${l.s}`;
}

// Hunks of `file` that contain marked lines, with marked lines prefixed `>>`
// and up to `ctx` lines of surrounding context; the rest is elided.
function formatMarked(file, isMarked, ctx = 40) {
  const out = [`FILE ${file.path}`];
  file.hunks.forEach((hunk, hi) => {
    const marked = hunk.lines.flatMap((l, i) => (isMarked(l, hi, i) ? [i] : []));
    if (!marked.length) return;
    const from = Math.max(0, marked[0] - ctx);
    const to = Math.min(hunk.lines.length - 1, marked[marked.length - 1] + ctx);
    out.push(hunk.header);
    if (from > 0) out.push('   …');
    for (let i = from; i <= to; i++) out.push(`${isMarked(hunk.lines[i], hi, i) ? '>>' : '  '} ${promptLine(hunk.lines[i])}`);
    if (to < hunk.lines.length - 1) out.push('   …');
  });
  return out.join('\n');
}

// The block's hunk, with the block itself marked by `>>` so the agent sees
// surrounding context.
export function formatBlockForPrompt(parsed, blockId) {
  const hit = findBlock(parsed, blockId);
  if (!hit) return null;
  return { file: hit.file, text: formatMarked(hit.file, (l) => l.b === blockId) };
}

// Resolves the UI's line keys ("hunk:index") in `path` to diff lines.
// Returns null when the file or any key is unknown.
export function pickLines(parsed, path, keys, max = 400) {
  const file = parsed.files.find((f) => f.path === path);
  if (!file) return null;
  const lines = [];
  for (const k of [...new Set(keys)].slice(0, max)) {
    const [h, i] = String(k).split(':').map(Number);
    const l = file.hunks[h]?.lines[i];
    if (!l) return null;
    lines.push({ k: `${h}:${i}`, h, i, t: l.t, o: l.o, n: l.n, s: l.s });
  }
  lines.sort((a, b) => a.h - b.h || a.i - b.i);
  return { file, lines };
}

export function formatSelectionForPrompt(file, lines) {
  const keys = new Set(lines.map((l) => l.k));
  return formatMarked(file, (_l, h, i) => keys.has(`${h}:${i}`), 15);
}

// Selected lines on their own, for a selection made on an earlier version of the PR whose
// hunk positions no longer match the current diff.
export function formatLinesForPrompt(path, lines) {
  return [`FILE ${path} (lines as of an earlier commit of this PR)`, ...lines.map((l) => `>> ${promptLine(l)}`)].join('\n');
}
