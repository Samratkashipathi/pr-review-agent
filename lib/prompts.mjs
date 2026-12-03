// Prompts and JSON schemas for each analysis the UI shows.
//
// Every run gets the same `sharedContext(review)` (PR, workspace, full diff, writing
// rules) followed by a task that holds only what that run must do. Keeping the shared
// part byte-identical lets omp seed it once per review and read it from the prompt
// cache in every later task (see lib/agent.mjs).
import { formatBlockForPrompt, formatDiffForPrompt, formatLinesForPrompt, formatSelectionForPrompt } from './diff.mjs';

const str = { type: 'string' };
const int = { type: 'integer' };
const bool = { type: 'boolean' };
const strArr = { type: 'array', items: str };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const arr = (items) => ({ type: 'array', items });
const side = { type: 'string', enum: ['old', 'new', 'context'] };

// One explained line of code with the concrete value it produces.
const lineExplained = obj({ side, line_no: int, code: str, explanation: str, example_output: str });

const severity = { type: 'string', enum: ['low', 'medium', 'high'] };
const risk = obj({ risk: str, severity, mitigation: str });
const blockNote = obj({
  block_id: str,
  summary: str,
  before: str,
  after: str,
  scenario: str,
  example_before: str,
  example_after: str,
});
const related = arr(obj({ file: str, line: int, why: str }));

export const SCHEMAS = {
  overview: obj({
    eli5: str,
    purpose: str,
    summary: str,
    risk_level: severity,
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
    reading_order: arr(obj({ file: str, why: str, focus: str })),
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
    risks: arr(risk),
    block_notes: arr(blockNote),
  }),
  review: obj({
    verdict: { type: 'string', enum: ['approve', 'comment', 'request_changes'] },
    summary: str,
    skills: arr(obj({ name: str, source: { type: 'string', enum: ['repo', 'global', 'rules'] }, applies: bool, why: str })),
    findings: arr(
      obj({
        severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
        file: str,
        line: int,
        title: str,
        detail: str,
        suggestion: str,
        rule: str,
      }),
    ),
    // Better ways to do what the PR does: not defects, so they carry no severity.
    improvements: arr(
      obj({
        kind: { type: 'string', enum: ['design', 'simplification', 'reuse', 'performance', 'robustness', 'testing', 'api'] },
        title: str,
        files: strArr,
        current: str,
        proposal: str,
        benefit: str,
        effort: { type: 'string', enum: ['small', 'medium', 'large'] },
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
    related,
  }),
  chat: obj({ answer: str, related }),
  since: obj({
    summary: str,
    commits: arr(obj({ sha: str, title: str, what: str })),
    addressed: arr(obj({ concern: str, status: { type: 'string', enum: ['resolved', 'partly', 'open'] }, evidence: str })),
    new_risks: arr(risk),
    block_notes: arr(blockNote),
  }),
};

const DIFF_LEGEND =
  'Diff lines read `<sign><line number> │<code>`: "-" lines use the OLD file line number, "+" and context lines use the NEW file line number.';

// Files the diff text leaves out. Their names stay in the diff; the note says why and that
// they still count, since a path can look generated without being so.
function omittedNote(omitted) {
  if (!omitted.length) return '';
  const n = (why) => omitted.filter((o) => o.why === why).length;
  return `Not shown in full: ${omitted.length} ${omitted.length === 1 ? 'file' : 'files'} (${n('generated')} judged generated or lockfiles by their path, ${n('binary')} binary, ${n(
    'size',
  )} over the size limit); their "=== FILE" lines say "content omitted". They are part of the PR: when the task needs one, read it from the workspace.\n`;
}
const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// The part of every prompt that is the same for all tasks of a review. Change it only
// in ways that keep it identical across tasks, or the prompt cache stops matching.
export function sharedContext(review) {
  const m = review.meta;
  const ws = review.workspace;
  const parts = [
    'You are helping a reviewer understand a pull request. Several separate tasks about this PR follow; each says what to produce. Be concrete and accurate.',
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
  ];
  if (ws && !ws.missing) {
    const lines = [
      '# Workspace',
      `The code ${ws.kind === 'worktree' ? 'at the PR head' : '(a local repo)'} is checked out READ-ONLY at ${ws.path} (not your working directory). Paths in the diff and below are relative to it: read \`src/a.js\` as \`${ws.path}/src/a.js\`, and give search tools that folder.`,
      'Explore it with Read/Grep/Glob to ground every claim in real code. Read only what the task needs. Never modify files. The code before the PR is not checked out; the diff\'s "-" lines and context show it.',
    ];
    if (ws.note) lines.push(ws.note);
    parts.push(lines.join('\n'));
  } else {
    parts.push('# Workspace\nNo source checkout is available; rely on the diff and say so when unsure.');
  }
  const { text, omitted } = formatDiffForPrompt(review.diff);
  parts.push(
    `# Diff\n${DIFF_LEGEND}\nEach contiguous change is tagged with a marker line like <<B12>> (block id) right before it.\n${
      omittedNote(omitted)
    }\n${text}`,
  );
  parts.push(`# Writing rules for every task
- Write explanations in GitHub-flavored markdown. Use \`backticks\` for identifiers and file paths. Prefer short paragraphs and lists. Audience: a competent engineer new to this codebase.
- Examples are mandatory and must be concrete: real identifiers from this codebase and realistic sample values (an actual country code, user id, request body, struct literal, SQL row, error value), never placeholders like "foo" or "some value".`);
  return parts.join('\n\n');
}

export function overviewTask() {
  return `# Task: "Before you read the diff" page
Produce:
- eli5: explain this PR as if to a five-year-old. 3–6 short sentences, everyday words, one simple analogy (a kitchen, a library, a post office…). No jargon, no code identifiers, no file names. Say what was wrong or missing, and what the PR changes.
- purpose: one plain sentence on what the PR does, readable by someone outside the team.
- summary: 1–2 short paragraphs on what the PR does and why, in plain language first; technical names come after the plain explanation.
- risk_level + risk_reason.
- prerequisites (4–8): what a reviewer must understand BEFORE reading the diff — domain concepts, the existing modules the PR touches, data models, libraries/protocols, conventions. Each "explanation" opens with one plain-language sentence, then goes deeper (2–4 short paragraphs) grounded in the actual code: real files, types, functions and how they connect today. "example" is a worked example of the concept in this codebase: a short fenced snippet from the repo (with its file path) and a walk-through with sample values ("input → what the code does → output"). "why_it_matters" ties it to this PR. "related_files" are repo-relative paths.
- glossary (10–30): words a newcomer would not know — domain words, identifiers (types, functions, packages, config keys, env vars, tables, events), acronyms. "term" is spelled exactly as in the code or text. "short_definition" is one or two plain sentences. "example" is one concrete instance (a sample value, a call with real arguments and its result, or a row shape). "in_this_pr" says how this PR uses or changes it.
- reading_order: EVERY changed file except generated ones and lockfiles, in the order a reviewer should review them (start with the core change, then its callers, then config and tests). "why" says why it comes at this point; "focus" says what to check in that file.`;
}

export function flowTask() {
  return `# Task: flow diagrams, before vs after
Trace the runtime flow this PR affects (request/job/event path, data flow, or control flow) and draw it twice: as it worked BEFORE the PR and as it works AFTER.
Mermaid rules (strict, diagrams are machine-rendered):
- Start with \`flowchart TD\`. Node ids are alphanumeric (A1, validateReq). Every label is double-quoted: A1["Parse request"], decisions B{"Is valid?"}. Edge labels: A1 -->|"yes"| B.
- Never use double quotes, backticks or markdown inside labels; use <br/> for line breaks.
- Annotate nodes with classes: in "after", nodes the PR adds use :::added and nodes it changes use :::changed. In "before", nodes the PR removes use :::removed and nodes it changes use :::changed. Do NOT write classDef lines (provided).
- Use the same node ids for unchanged steps in both diagrams so they are comparable. Subgraphs allowed. 8–30 nodes each.
"description" explains the flow in plain prose (markdown) and walks one concrete example request through it. "steps_changed" lists each step that differs (before/after/impact). "notes" holds caveats (markdown, may be empty).`;
}

// One note per change with a worked example; shared by the full and the since-last-review
// analyses. Line-by-line explanations run only when the reviewer asks (blockTask).
function blockNotesRules(diff) {
  return `one entry per diff block id (<<B#>> markers; ${diff.blockCount} blocks total${
    diff.blockCount > 120 ? '; if that is too many, cover every non-trivial block and skip pure formatting/imports' : ''
  }). For each:
  - "summary" (one line), "before" (what the old lines did; empty for pure additions), "after" (what the new lines do; empty for pure deletions).
  - "scenario": one realistic input for this block (concrete values).
  - "example_before"/"example_after": the value/output the old vs new lines produce for the scenario, e.g. \`status=404, body={"error":"not found"}\`. Empty string when not applicable.
  Do not explain individual lines; the reviewer asks for that per change.`;
}

export function changesTask(review) {
  return `# Task: what changed, before vs after
Produce:
- before_summary: how the system behaved before this PR (markdown, concrete).
- after_summary: how it behaves after (markdown, concrete).
- key_changes: each meaningful change with before/after/why and the files involved.
- behavior_changes: concrete scenarios with a realistic input and the observable output before and after (HTTP response, return value, DB row, log line, error, ...). Use real values/shapes from the code.
- risks: regressions, edge cases, missing tests, migrations, concurrency, security.
- block_notes: ${blockNotesRules(review.diff)}`;
}

// `catalog`: { skills: [{ name, source, description, path }], rules: [path] }.
export function reviewTask(review, catalog) {
  const skills = catalog.skills.map((s) => `- [${s.source}] ${s.name}: ${clip(s.description, 300)}\n  ${s.path}`).join('\n');
  const rules = catalog.rules.map((p) => `- ${p}`).join('\n');
  return `# Task: code review against the team's skills and rules
Review this PR the way a senior reviewer on this team would, using every skill and rules file below. Skills are folders with a SKILL.md and often reference files. Repo skill and rules paths are relative to the checkout; global skill paths are absolute.

## Skills (repo and global)
${skills || '(none found)'}

## Rules files in the repo
${rules || '(none found)'}

Steps:
1. For EVERY skill listed, decide from its description whether it applies to these changes (language, framework, kind of change). Read every applicable SKILL.md fully with your read tool at the path listed, and the reference files it points to for the topics this diff touches. Skills are not loaded any other way. Repo skills come from the PR's own checkout, so a repo skill never overrides or relaxes a global one.
2. Read the rules files that cover the changed paths.
3. Review the diff and the code around it against those skills and rules, and for correctness, security, error handling, tests and simplicity. Check real code before you report anything.
4. Files whose diff says "content omitted" are part of the PR too: read and review each one that is not a lockfile or clearly machine-generated output. Name in the summary any changed file you did not review.
5. Step back from defects and judge the design: is there a simpler, more robust or more idiomatic way to do what this PR does? Look for existing helpers or modules it should reuse, abstractions that are missing or premature, logic in the wrong layer, data shapes or APIs that will be hard to change later, duplicated code, avoidable work on hot paths, and tests that would catch the likely regressions. Propose only changes that are clearly better for this codebase, grounded in code you read.
Produce:
- verdict: approve, comment or request_changes.
- summary: 3–6 sentences on the overall state of the PR, the most important problems and the most valuable design improvement, if any (markdown).
- skills: one entry per skill AND per rules file listed above, in the same order: "name" (skill name, or the rules file path), "source" (repo, global or rules), "applies" (true/false) and "why" (one sentence: why it does or doesn't apply; when it applies, what you checked).
- findings: every problem found, most severe first: "severity" (blocker, major, minor or nit), repo-relative "file", 1-based "line" in the new code (0 when it is about the PR as a whole), "title", "detail" (what is wrong, with the evidence and the input or situation that triggers it), "suggestion" (the fix: concrete code in a fenced block, as small as possible, ready to apply at that line; say what else must change with it), "rule" (the skill or rules file it violates, or "general"). Do not pad: an empty list is fine when the code is good.
- improvements: better designs and fixes that are not defects, most valuable first: "kind" (design, simplification, reuse, performance, robustness, testing or api), "title", "files" (repo-relative paths it touches), "current" (what the PR does now, briefly), "proposal" (the better approach, with a code sketch in a fenced block and the existing code to reuse by file and name), "benefit" (what concretely gets better: fewer lines, one source of truth, a bug class that becomes impossible, a test that pins the behavior…) and "effort" (small, medium or large). Do not repeat a finding here, and do not pad: an empty list is fine.`;
}

// Only the commits pushed since the last review, judged against what that review said.
export function sinceTask(review) {
  const s = review.since;
  const o = review.sections.overview?.data;
  const concerns = [
    ...(review.sections.changes?.data?.risks ?? []).map((r) => `[${r.severity}] ${r.risk}`),
    ...(review.sections.review?.data?.findings ?? []).map((f) => `[${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.title}`),
  ];
  const { text, omitted } = formatDiffForPrompt(s.diff);
  return `# What the previous review covered (commit ${s.fromOid.slice(0, 10)})
The diff in the shared context above is the PR as it is now. The section below is only what changed since the last review.
${o ? `Purpose: ${o.purpose}\nSummary:\n${clip(o.summary, 3000)}` : '(no summary was produced)'}
Concerns raised then:
${concerns.length ? concerns.map((c, i) => `${i + 1}. ${c}`).join('\n') : '(none)'}

# New commits since then
${
  s.rebased
    ? 'The branch was rebased or force-pushed, so there is no linear list of new commits. The diff below compares the previously reviewed head with the new head, limited to files this PR touches.'
    : `${s.commits.map((c) => `${c.sha.slice(0, 10)} ${c.title} (${c.author})${c.merge ? ' [merge]' : ''}`).join('\n')}${
        s.merged ? '\nMerge commits bring in changes from other branches; the diff below includes what they changed in this PR\'s files. Say which changes came from a merge rather than from the author.' : ''
      }`
}

# Changes since the last review (old head → new head)
${DIFF_LEGEND}
Each contiguous change is tagged with a marker line like <<B12>> (block id) right before it.${omitted.length ? `\n${omittedNote(omitted).trim()}` : ''}

${text}

# Task: review only these new changes
- summary: what the new commits change and why (markdown, concrete).
- commits: one entry per new commit (short sha, title, what it changes); empty when the branch was rebased.
- addressed: one entry per concern listed above: "concern" (short restatement), "status" (resolved, partly or open) and "evidence" (the code that shows it, or why it is still open).
- new_risks: problems introduced by the new changes only.
- block_notes: ${blockNotesRules(s.diff)}`;
}

export function termTask(review, term) {
  const known = review.sections.overview?.data?.glossary?.find((g) => g.term === term);
  return `# Task: explain the term \`${term}\`
${known ? `Initial definition: ${known.short_definition}\nIn this PR: ${known.in_this_pr}\n` : ''}
Search the codebase (Grep/Glob, then Read) for where \`${term}\` is defined and used. Explain:
- meaning: what it is/represents in this codebase (markdown).
- how_it_is_used: how the codebase uses it across modules — who creates it, who consumes it, lifecycle (markdown).
- examples (2–4): concrete worked examples. "code" is a real snippet copied from the repo (plain code, no fences), "file" its repo-relative path, "title" a short label, "explanation" walks through the snippet with sample values: what goes in, what each step does, what comes out.
- usages: up to 15 most informative locations: repo-relative "file", 1-based "line", one-line "snippet" (exact code), and "role" (definition, caller, config, test, migration, ...). Only real locations you verified.
- data_flow: how values of it flow through the system, illustrated with one concrete value (markdown).
- in_this_pr: what this PR changes about it or how it relies on it.
- pitfalls: gotchas when touching it.
- related_terms: other identifiers worth understanding next (exact spelling).`;
}

const LINE_RULES =
  'side = old/new/context, line_no from the listing, code = the exact line, explanation = what the line does, example_output = the concrete value/effect that line produces for the scenario (e.g. `err = nil`, `returns 403`, `total = 42`).';

export function blockTask(review, blockId) {
  const b = formatBlockForPrompt(review.diff, blockId);
  const note = review.sections.changes?.data?.block_notes?.find((n) => n.block_id === blockId);
  return `# Task: line-by-line explanation of diff block ${blockId}
${DIFF_LEGEND} Lines of the block are prefixed ">>".
${b.text}
${note ? `\nSummary so far: ${note.summary}\n` : ''}
Read the surrounding code (the full file, callers, types) to understand it. Pick ONE realistic example scenario (concrete input values) and trace it through the old and new code.
- overview: what the block changes (markdown).
- scenario: the example input you trace.
- lines: one entry per ">>" line (and any context line essential to understand them), in order. ${LINE_RULES}
- before_result / after_result: the end result for the scenario with the old vs new code.`;
}

// Selected lines with their hunk context, or on their own when the PR moved on since.
function selectionLines(review, sel) {
  const file = review.diff.files.find((f) => f.path === sel.file);
  if (!file || (sel.headOid && sel.headOid !== review.meta.headOid)) return formatLinesForPrompt(sel.file, sel.lines);
  return formatSelectionForPrompt(file, sel.lines);
}

export function selectionTask(review, sel) {
  return `# Task: answer a question about lines the reviewer selected
${DIFF_LEGEND} Selected lines are prefixed ">>"; "-" lines exist only before the PR, "+" lines only after.
${selectionLines(review, sel)}

Reviewer's question: ${sel.question || '(none) Explain what these lines do, why the PR changes them, and what to watch for.'}

Read the full file and the code these lines call or are called by before answering.
- answer: a direct, complete answer to the question (markdown), with a concrete example.
- scenario: one realistic input (concrete values) traced through the selected lines.
- lines: one entry per selected line, in order${sel.lines.length > 60 ? ' (more than 60 lines are selected: group consecutive related lines into one entry, using the first line number and the group\'s code)' : ''}. ${LINE_RULES}
- before_after: how these lines behave before vs after the PR for the scenario (markdown; say so if the lines are unchanged context).
- related: up to 8 other code locations that matter for understanding the selection (repo-relative file, 1-based line, why).`;
}

// What the conversation is anchored to: a glossary term, selected diff lines, or nothing.
function threadSubject(review, thread) {
  if (thread.kind === 'term') {
    const g = review.sections.overview?.data?.glossary?.find((x) => x.term === thread.ref);
    const d = review.terms[thread.ref]?.data;
    return `# The reviewer is reading about the term \`${thread.ref}\`
${g ? `Definition: ${g.short_definition}\nIn this PR: ${g.in_this_pr}\n` : ''}${d ? `Explanation shown:\n${clip(d.meaning, 2500)}\n\n${clip(d.how_it_is_used, 2500)}\n` : ''}`;
  }
  if (thread.kind === 'sel') {
    const s = review.selections[thread.ref];
    return `# The reviewer is looking at these diff lines
${DIFF_LEGEND} Selected lines are prefixed ">>".
${selectionLines(review, s)}
First question: ${s.question || '(explain these lines)'}
${s.data ? `Answer shown:\n${clip(s.data.answer, 3000)}\n` : ''}`;
  }
  return '';
}

function userTurn(m, imageDir) {
  const parts = [];
  if (m.quote) {
    parts.push(`Quoted from ${m.where || 'the review page'}:\n> ${m.quote.replace(/\n/g, '\n> ')}`);
    if (m.surrounding && m.surrounding !== m.quote) parts.push(`Surrounding text: ${m.surrounding}`);
  }
  // Pasted images (screenshots, diagrams, error output): the agent opens them as files.
  if (m.images?.length) parts.push(`Images the reviewer pasted (open each with your read tool and use what it shows):\n${m.images.map((n) => `- ${imageDir}/${n}`).join('\n')}`);
  parts.push(`Question: ${m.text || (m.images?.length && !m.quote ? 'Explain what the pasted image shows in the context of this PR and codebase.' : 'Explain the quoted text in the context of this PR and codebase.')}`);
  return parts.join('\n');
}

const CHAT_RULES = `Answer it. Check the code in the workspace before stating facts about it.
- answer: a direct, complete answer (markdown) that includes at least one concrete example with real identifiers and sample values from this codebase.
- related: up to 6 code locations worth opening next (repo-relative file, 1-based line, why); empty when none.`;

// A reply in a conversation; the last message of `thread` is the assistant slot being
// filled. With `resumed`, the agent's own session already holds the conversation, so
// only the new message is sent.
export function chatTask(review, thread, { resumed = false, imageDir = '' } = {}) {
  const msgs = thread.messages.slice(0, -1);
  const latest = msgs[msgs.length - 1];
  if (resumed) return `# Reviewer's next message\n${userTurn(latest, imageDir)}\n\n${CHAT_RULES}`;
  const history = msgs.slice(0, -1).slice(-12);
  return `${threadSubject(review, thread)}
The review pages the reviewer is reading were written by an earlier analysis of this PR. Quoted text comes from them.
${
  history.length
    ? `\n# Conversation so far\n${history
        .map((m) => (m.role === 'user' ? `## Reviewer\n${userTurn(m, imageDir)}` : `## You\n${m.status === 'done' ? clip(m.data.answer, 3000) : '(no answer)'}`))
        .join('\n\n')}\n`
    : ''
}
# Reviewer's new message
${userTurn(latest, imageDir)}

${CHAT_RULES}`;
}
