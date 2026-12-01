// Finds the skills and rules files a code review should apply: skill folders in the
// repo and in the user's global skill folders, plus AGENTS.md / CLAUDE.md files that
// cover the changed paths.
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { GLOBAL_SKILL_DIRS } from './agent.mjs';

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

async function skillsIn(dir, source, cwd, seen) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const file = join(dir, e.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const real = await realpath(file);
    if (seen.has(real)) continue;
    seen.add(real);
    const meta = parseSkillMeta(await readFile(file, 'utf8'));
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
export async function skillCatalog({ cwd, changedPaths }) {
  const seen = new Set();
  const skills = [];
  for (const d of REPO_SKILL_DIRS) skills.push(...(await skillsIn(join(cwd, d), 'repo', cwd, seen)));
  // A repo skill overrides a global copy with the same name.
  const names = new Set(skills.map((s) => s.name));
  for (const d of GLOBAL_SKILL_DIRS) {
    for (const s of await skillsIn(d, 'global', cwd, seen)) {
      if (names.has(s.name)) continue;
      names.add(s.name);
      skills.push(s);
    }
  }
  // Rules files in the repo root and in every folder above a changed file.
  const dirs = new Set(['.']);
  for (const p of changedPaths) for (let d = dirname(p); d !== '.' && d !== '/'; d = dirname(d)) dirs.add(d);
  const rules = [];
  for (const d of [...dirs].sort()) {
    for (const f of RULE_FILES) {
      const file = join(cwd, d, f);
      if (!existsSync(file)) continue;
      const real = await realpath(file); // CLAUDE.md is often a symlink to AGENTS.md
      if (seen.has(real)) continue;
      seen.add(real);
      rules.push(d === '.' ? f : `${d}/${f}`);
    }
  }
  return { skills, rules };
}
