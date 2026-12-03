// Finds the skills and rules files a code review should apply: skill folders in the
// repo and in the user's global skill folders, plus AGENTS.md / CLAUDE.md files that
// cover the changed paths.
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { GLOBAL_SKILL_DIRS } from './agent.mjs';

// Front matter is at the top; a SKILL.md bigger than this is not a skill.
const MAX_SKILL_BYTES = 256 * 1024;

const REPO_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.omp/skills', '.cursor/skills', '.github/skills'];
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md'];

// `name` and `description` from a SKILL.md front matter, including folded (`>`/`|`) values.
export function parseSkillMeta(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const meta = {};
  if (!fm) return meta;
  const lines = fm[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[2].trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(' ').trim();
    }
    meta[m[1]] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  return meta;
}

// Real path of `file` when it is a regular file inside `root` (any root when null), else
// null. Repo files come from the PR: a symlink must not lead the server, or the agent told
// to read it, outside the checkout, and a FIFO or device must not be read at all.
async function safeFile(file, root) {
  try {
    const real = await realpath(file);
    if (root && real !== root && !real.startsWith(root + sep)) return null;
    const st = await stat(real);
    return st.isFile() && st.size <= MAX_SKILL_BYTES ? real : null;
  } catch {
    return null;
  }
}

async function skillsIn(dir, source, cwd, root, seen) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const file = join(dir, e.name, 'SKILL.md');
    const real = await safeFile(file, root);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    const meta = parseSkillMeta(await readFile(real, 'utf8'));
    out.push({
      name: meta.name || e.name,
      source,
      description: meta.description || '',
      path: source === 'repo' ? relative(cwd, file) : file,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// `cwd` is the review's checkout; `changedPaths` are repo-relative paths of the diff.
// Repo and global skills with the same name are both listed: the PR's copy of a skill
// must not hide the reviewer's own.
export async function skillCatalog({ cwd, changedPaths }) {
  const root = await realpath(cwd);
  const seen = new Set();
  const skills = [];
  for (const d of REPO_SKILL_DIRS) skills.push(...(await skillsIn(join(cwd, d), 'repo', cwd, root, seen)));
  for (const d of GLOBAL_SKILL_DIRS) skills.push(...(await skillsIn(d, 'global', cwd, null, seen)));
  // Rules files in the repo root and in every folder above a changed file.
  const dirs = new Set(['.']);
  for (const p of changedPaths) for (let d = dirname(p); d !== '.' && d !== '/'; d = dirname(d)) dirs.add(d);
  const rules = [];
  for (const d of [...dirs].sort()) {
    for (const f of RULE_FILES) {
      const real = await safeFile(join(cwd, d, f), root); // CLAUDE.md is often a symlink to AGENTS.md
      if (!real || seen.has(real)) continue;
      seen.add(real);
      rules.push(d === '.' ? f : `${d}/${f}`);
    }
  }
  return { skills, rules };
}
