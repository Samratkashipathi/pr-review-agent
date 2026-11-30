// Prompts and JSON schemas for each analysis the UI shows.
import { formatBlockForPrompt, formatDiffForPrompt, formatSelectionForPrompt } from './diff.mjs';

const str = { type: 'string' };
const int = { type: 'integer' };
const strArr = { type: 'array', items: str };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const arr = (items) => ({ type: 'array', items });
const side = { type: 'string', enum: ['old', 'new', 'context'] };

// One explained line of code with the concrete value it produces.
const lineExplained = obj({ side, line_no: int, code: str, explanation: str, example_output: str });

export const SCHEMAS = {
  overview: obj({
    summary: str,
    purpose: str,
    risk_level: { type: 'string', enum: ['low', 'medium', 'high'] },
    risk_reason: str,
    prerequisites: arr(obj({ title: str, explanation: str, example: str, why_it_matters: str, related_files: strArr })),
    glossary: arr(
      obj({
        term: str,
        category: { type: 'string', enum: ['domain', 'code', 'data', 'infra', 'library', 'acronym', 'concept'] },
        short_definition: str,
        example: str,
        in_this_pr: str,
      }),
    ),
    reading_order: arr(obj({ file: str, why: str })),
  }),
  flow: obj({
    before: obj({ title: str, description: str, mermaid: str }),
    after: obj({ title: str, description: str, mermaid: str }),
    steps_changed: arr(obj({ step: str, before: str, after: str, impact: str })),
    notes: str,
  }),
  changes: obj({
    before_summary: str,
    after_summary: str,
    key_changes: arr(obj({ title: str, before: str, after: str, why: str, files: strArr })),
    behavior_changes: arr(obj({ scenario: str, input: str, before_output: str, after_output: str })),
    risks: arr(obj({ risk: str, severity: { type: 'string', enum: ['low', 'medium', 'high'] }, mitigation: str })),
    block_notes: arr(
      obj({
        block_id: str,
        summary: str,
        before: str,
        after: str,
        scenario: str,
        example_before: str,
        example_after: str,
        lines: arr(obj({ side: { type: 'string', enum: ['old', 'new'] }, line_no: int, what: str, example: str })),
      }),
    ),
  }),
  term: obj({
    term: str,
    meaning: str,
    how_it_is_used: str,
    examples: arr(obj({ title: str, file: str, code: str, explanation: str })),
    usages: arr(obj({ file: str, line: int, snippet: str, role: str })),
    data_flow: str,
    in_this_pr: str,
    pitfalls: strArr,
    related_terms: strArr,
  }),
  block: obj({
    block_id: str,
    overview: str,
    scenario: str,
    lines: arr(lineExplained),
    before_result: str,
    after_result: str,
  }),
  selection: obj({
    answer: str,
    scenario: str,
    lines: arr(lineExplained),
    before_after: str,
    related: arr(obj({ file: str, line: int, why: str })),
  }),
};

function context(review, { withDiff = true } = {}) {
  const m = review.meta;
  const ws = review.workspace;
  const parts = ['You are helping a reviewer deeply understand a pull request. Be concrete and accurate.'];
  parts.push(
    [
      '# Pull request',
      m.url ? `URL: ${m.url}` : null,
      `Title: ${m.title}`,
      m.author ? `Author: ${m.author}` : null,
      m.baseRef ? `Base: ${m.baseRef} → Head: ${m.headRef}` : null,
      m.body ? `\nDescription:\n${m.body.slice(0, 8000)}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  if (ws && !ws.missing) {
    const lines = [
      '# Workspace',
      `Your working directory is a READ-ONLY checkout of the code ${ws.kind === 'worktree' ? 'at the PR head' : '(local repo)'}.`,
      'Explore it with Read/Grep/Glob to ground every claim in real code. Never modify files.',
    ];
    if (m.mergeBase) lines.push(`Code before the PR: \`git show ${m.mergeBase}:<path>\` (merge base with ${m.baseRef}), if you can run git.`);
    if (ws.note) lines.push(ws.note);
    parts.push(lines.join('\n'));
  } else {
    parts.push('# Workspace\nNo source checkout is available; rely on the diff and say so when unsure.');
  }
  if (withDiff) {
    const { text, omitted } = formatDiffForPrompt(review.diff);
    parts.push(
      `# Diff\n${DIFF_LEGEND}\nEach contiguous change is tagged with a marker line like <<B12>> (block id) right before it.\n${
        omitted.length ? `Omitted for size: ${omitted.length} files.\n` : ''
      }\n${text}`,
    );
  }
  return parts.join('\n\n');
}

const DIFF_LEGEND =
  'Diff lines read `<sign><line number> │<code>`: "-" lines use the OLD file line number, "+" and context lines use the NEW file line number.';

const STYLE =
  'Write explanations in GitHub-flavored markdown. Use `backticks` for identifiers and file paths. Prefer short paragraphs and lists. Audience: a competent engineer new to this codebase.';

const EXAMPLES =
  'Examples are mandatory and must be concrete: real identifiers from this codebase and realistic sample values (an actual country code, user id, request body, struct literal, SQL row, error value), never placeholders like "foo" or "some value".';

export function overviewPrompt(review) {
  return `${context(review)}

# Task: "Before you read the diff" page
Produce:
- summary: 1–2 paragraphs on what this PR does and why.
- purpose: one sentence.
- risk_level + risk_reason.
- prerequisites (4–10): what a reviewer must understand BEFORE reading the diff — domain concepts, the existing architecture/modules the PR touches, data models and tables, libraries/frameworks/protocols, invariants and conventions. Each "explanation" is detailed (2–5 paragraphs) and grounded in the actual code: name real files, types, functions and how they connect today. "example" is a worked example of the concept in action in this codebase: a short fenced code snippet taken from the repo (with its file path) followed by a walk-through with sample values, e.g. "input → what the code does → output". "why_it_matters" ties it to this PR. "related_files" are repo-relative paths.
- glossary (10–30): nomenclature a newcomer would not know — domain words, identifiers (types, functions, packages, config keys, env vars, tables, events), acronyms. "term" must be spelled exactly as it appears in code or text. "short_definition" is one or two sentences. "example" is one concrete instance: a sample value, a call with real arguments and its result, or a document/row shape (markdown, inline code or a short fenced block). "in_this_pr" says how this PR uses or changes it.
- reading_order: the files in the order a reviewer should read them, with why.

${EXAMPLES}
${STYLE}`;
}

export function flowPrompt(review) {
  return `${context(review)}

# Task: flow diagrams, before vs after
Trace the runtime flow this PR affects (request/job/event path, data flow, or control flow) and draw it twice: as it worked BEFORE the PR and as it works AFTER.
Mermaid rules (strict, diagrams are machine-rendered):
- Start with \`flowchart TD\`. Node ids are alphanumeric (A1, validateReq). Every label is double-quoted: A1["Parse request"], decisions B{"Is valid?"}. Edge labels: A1 -->|"yes"| B.
- Never use double quotes, backticks or markdown inside labels; use <br/> for line breaks.
- Annotate nodes with classes: in "after", nodes the PR adds use :::added and nodes it changes use :::changed. In "before", nodes the PR removes use :::removed and nodes it changes use :::changed. Do NOT write classDef lines (provided).
- Use the same node ids for unchanged steps in both diagrams so they are comparable. Subgraphs allowed. 8–30 nodes each.
"description" explains the flow in prose (markdown) and walks one concrete example request through it. "steps_changed" lists each step that differs (before/after/impact). "notes" holds caveats (markdown, may be empty).

${EXAMPLES}
${STYLE}`;
}

export function changesPrompt(review) {
  return `${context(review)}

# Task: what changed, before vs after
Produce:
- before_summary: how the system behaved before this PR (markdown, concrete).
- after_summary: how it behaves after (markdown, concrete).
- key_changes: each meaningful change with before/after/why and the files involved.
- behavior_changes: concrete scenarios with a realistic input and the observable output before and after (HTTP response, return value, DB row, log line, error, ...). Use real values/shapes from the code.
- risks: regressions, edge cases, missing tests, migrations, concurrency, security.
- block_notes: one entry per diff block id (<<B#>> markers; ${review.diff.blockCount} blocks total${
    review.diff.blockCount > 120 ? '; if that is too many, cover every non-trivial block and skip pure formatting/imports' : ''
  }). For each:
  - "summary" (one line), "before" (what the old lines did; empty for pure additions), "after" (what the new lines do; empty for pure deletions).
  - "scenario": one realistic input for this block (concrete values) used by all examples below.
  - "example_before"/"example_after": the value/output the old vs new lines produce for the scenario, e.g. \`status=404, body={"error":"not found"}\`. Empty string when not applicable.
  - "lines": one entry for EVERY changed line of the block ("-" → side "old", "+" → side "new"), using the line number shown in the diff; skip only blank lines, lone braces and pure import lines. "what" is ≤ 15 words on what the line does; "example" is the concrete value or effect the line produces for the scenario, e.g. \`country = "GB"\`, \`err = mongo.ErrNoDocuments\`, \`returns (nil, err)\`, \`skipped: condition false\`.

${EXAMPLES}
${STYLE}`;
}

export function termPrompt(review, term) {
  const known = review.sections.overview?.data?.glossary?.find((g) => g.term === term);
  return `${context(review, { withDiff: false })}

# Task: explain the term \`${term}\`
${known ? `Initial definition: ${known.short_definition}\nIn this PR: ${known.in_this_pr}\n` : ''}
Search the codebase (Grep/Glob, then Read) for where \`${term}\` is defined and used. Explain:
- meaning: what it is/represents in this codebase (markdown).
- how_it_is_used: how the codebase uses it across modules — who creates it, who consumes it, lifecycle (markdown).
- examples (2–4): concrete worked examples. "code" is a real snippet copied from the repo (plain code, no fences), "file" its repo-relative path, "title" a short label, "explanation" walks through the snippet with sample values: what goes in, what each step does, what comes out.
- usages: up to 15 most informative locations: repo-relative "file", 1-based "line", one-line "snippet" (exact code), and "role" (definition, caller, config, test, migration, ...). Only real locations you verified.
- data_flow: how values of it flow through the system, illustrated with one concrete value (markdown).
- in_this_pr: what this PR changes about it or how it relies on it.
- pitfalls: gotchas when touching it.
- related_terms: other identifiers worth understanding next (exact spelling).

Changed files in this PR: ${review.diff.files.map((f) => f.path).join(', ')}

${EXAMPLES}
${STYLE}`;
}

const LINE_RULES =
  'side = old/new/context, line_no from the listing, code = the exact line, explanation = what the line does, example_output = the concrete value/effect that line produces for the scenario (e.g. `err = nil`, `returns 403`, `total = 42`).';

export function blockPrompt(review, blockId) {
  const b = formatBlockForPrompt(review.diff, blockId);
  const note = review.sections.changes?.data?.block_notes?.find((n) => n.block_id === blockId);
  return `${context(review, { withDiff: false })}

# Task: line-by-line explanation of diff block ${blockId}
${DIFF_LEGEND} Lines of the block are prefixed ">>".
${b.text}
${note ? `\nSummary so far: ${note.summary}\n` : ''}
Read the surrounding code (the full file, callers, types) to understand it. Pick ONE realistic example scenario (concrete input values) and trace it through the old and new code.
- overview: what the block changes (markdown).
- scenario: the example input you trace.
- lines: one entry per ">>" line (and any context line essential to understand them), in order. ${LINE_RULES}
- before_result / after_result: the end result for the scenario with the old vs new code.

${EXAMPLES}
${STYLE}`;
}

export function selectionPrompt(review, sel, parent) {
  return `${context(review, { withDiff: false })}

# Task: answer a question about lines the reviewer selected
${DIFF_LEGEND} Selected lines are prefixed ">>"; "-" lines exist only before the PR, "+" lines only after.
${formatSelectionForPrompt(review.diff.files.find((f) => f.path === sel.file), sel.lines)}
${parent ? `\nEarlier question on these lines: ${parent.question || '(explain)'}\nAnswer given:\n${String(parent.data?.answer ?? '').slice(0, 4000)}\n` : ''}
Reviewer's question: ${sel.question || '(none) Explain what these lines do, why the PR changes them, and what to watch for.'}

Read the full file and the code these lines call or are called by before answering.
- answer: a direct, complete answer to the question (markdown), with a concrete example.
- scenario: one realistic input (concrete values) traced through the selected lines.
- lines: one entry per selected line, in order${sel.lines.length > 60 ? ' (more than 60 lines are selected: group consecutive related lines into one entry, using the first line number and the group\'s code)' : ''}. ${LINE_RULES}
- before_after: how these lines behave before vs after the PR for the scenario (markdown; say so if the lines are unchanged context).
- related: up to 8 other code locations that matter for understanding the selection (repo-relative file, 1-based line, why).

${EXAMPLES}
${STYLE}`;
}
