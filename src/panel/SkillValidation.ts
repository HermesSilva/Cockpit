// Checks the SKILL.md files on disk against the strictest limit any supported agent enforces,
// so a skill written for one of them is valid for all four. Read-only: the fix is a request
// to the agent (see `skillFixPrompt`), never an edit made from here.
//
// Where each limit comes from:
//  - frontmatter on the first line: Claude Code ignores it elsewhere, Codex rejects the skill.
//  - name, 1 to 64 characters: Codex skips the skill (MAX_NAME_LEN, codex-rs/skills).
//  - name in lowercase letters, digits and single hyphens, equal to its folder: the Agent
//    Skills standard, which Copilot and Antigravity follow. Claude Code names the skill after
//    the folder, so a different `name` gives it two names.
//  - description, 1 to 1024 characters: Codex skips the skill (MAX_DESCRIPTION_LEN).
//  - description + when_to_use, 1536 characters: Claude Code truncates the listing there.
//  - compatibility, 500 characters: the standard, and Claude Code.
//  - body, 24,000 bytes: Antigravity cuts a preloaded body there.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SkillIssue, SkillRule } from '../../shared/protocol';

export const SKILL_LIMITS = {
  name: 64,
  description: 1024,
  listing: 1536,
  compatibility: 500,
  bodyBytes: 24_000,
};

// Every folder one of the agents reads skills from. `.agents/skills` is often a link to
// `.claude/skills` (the Hub offers to create it), so a skill is identified by its real path.
const PROJECT_ROOTS = ['.claude/skills', '.agents/skills', '.github/skills'];
const HOME_ROOTS = ['.claude/skills', '.agents/skills', '.copilot/skills', '.gemini/config/skills'];
// `~/.claude/skills/synced` mirrors the claude.ai account: rewritten on every sync, not ours to fix.
const RESERVED = new Set(['synced']);

const NAME_FORMAT = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Characters as the agents count them: code points, not UTF-16 units. */
function chars(s: string): number {
  return [...s].length;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(.)/g, (_, c: string) => (c === 'n' || c === 't' || c === 'r' ? ' ' : c));
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

interface Parsed {
  fields: Map<string, string>;
  bodyBytes: number;
}

/**
 * The top-level scalars of the frontmatter, each on one line with its whitespace collapsed:
 * that is what the agents measure (Codex calls it `sanitize_single_line`), and it makes a
 * folded, a literal and a plain multi-line value the same length. Not a YAML parser: nested
 * maps and lists are skipped, since no limit applies to them.
 */
export function parseSkill(md: string): Parsed | undefined {
  const lines = md.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0].trimEnd() !== '---') return undefined;
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) return undefined;

  const fields = new Map<string, string>();
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]);
    if (!m) continue;
    const first = (m[2] ?? '').trim();
    const rest: string[] = [];
    while (i + 1 < end && (lines[i + 1].trim() === '' || /^[ \t]/.test(lines[i + 1]))) rest.push(lines[++i].trim());
    const block = /^[|>][-+0-9]*$/.test(first);
    const value = block ? rest.join(' ') : unquote([first, ...rest].join(' '));
    fields.set(m[1], value.replace(/\s+/g, ' ').trim());
  }
  return { fields, bodyBytes: Buffer.byteLength(lines.slice(end + 1).join('\n'), 'utf8') };
}

/** What is wrong with one SKILL.md. `folder` is the name of the directory it lives in. */
export function validateSkill(md: string, folder: string): Omit<SkillIssue, 'skill' | 'file'>[] {
  const parsed = parseSkill(md);
  if (!parsed) return [{ rule: 'frontmatter' }];
  const out: Omit<SkillIssue, 'skill' | 'file'>[] = [];
  const over = (rule: SkillRule, value: number, limit: number) => {
    if (value > limit) out.push({ rule, value, limit });
  };
  const get = (key: string) => parsed.fields.get(key) ?? '';

  const name = get('name');
  if (!name) out.push({ rule: 'name-missing' });
  else if (chars(name) > SKILL_LIMITS.name) over('name-length', chars(name), SKILL_LIMITS.name);
  else if (!NAME_FORMAT.test(name)) out.push({ rule: 'name-format' });
  else if (name !== folder) out.push({ rule: 'name-folder' });

  const description = get('description');
  if (!description) out.push({ rule: 'description-missing' });
  else over('description-length', chars(description), SKILL_LIMITS.description);

  const when = get('when_to_use');
  if (when) over('listing-length', chars(description) + chars(when), SKILL_LIMITS.listing);
  over('compatibility-length', chars(get('compatibility')), SKILL_LIMITS.compatibility);
  over('body-size', parsed.bodyBytes, SKILL_LIMITS.bodyBytes);
  return out;
}

// The Hub asks on every refresh of its list; a file is read again only when it changed.
const cache = new Map<string, { stamp: string; issues: Omit<SkillIssue, 'skill' | 'file'>[] }>();

function issuesOf(file: string, folder: string): Omit<SkillIssue, 'skill' | 'file'>[] {
  const stat = fs.statSync(file);
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return hit.issues;
  const issues = validateSkill(fs.readFileSync(file, 'utf8'), folder);
  cache.set(file, { stamp, issues });
  return issues;
}

/**
 * Every problem in the skills of `cwd` and of the user's home, project first. A skill reached
 * through more than one folder (a link) is reported once, by the first path that leads to it.
 */
export function inspectSkills(cwd: string | undefined, home: string = os.homedir()): SkillIssue[] {
  const roots = [
    ...(cwd ? PROJECT_ROOTS.map((r) => path.join(cwd, r)) : []),
    ...HOME_ROOTS.map((r) => path.join(home, r)),
  ];
  const seen = new Set<string>();
  const out: SkillIssue[] = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = fs.readdirSync(root).sort();
    } catch {
      continue; // no such folder: that agent has no skills here
    }
    for (const folder of entries) {
      if (RESERVED.has(folder.toLowerCase())) continue;
      const file = path.join(root, folder, 'SKILL.md');
      try {
        const real = fs.realpathSync(file).toLowerCase();
        if (seen.has(real)) continue;
        seen.add(real);
        for (const issue of issuesOf(file, folder)) out.push({ skill: folder, file, ...issue });
      } catch {
        // not a skill folder, or unreadable: nothing to say about it
      }
    }
  }
  return out;
}

const n = (value?: number) => (value ?? 0).toLocaleString('en-US');

/** One problem, as the agent that will fix it is told. */
function describe(i: SkillIssue): string {
  switch (i.rule) {
    case 'frontmatter':
      return 'It has no YAML frontmatter: the file must open with a `---` line, then `name` and `description`, then a closing `---` line.';
    case 'name-missing':
      return 'The frontmatter has no `name`. Set it to the name of the skill folder.';
    case 'name-length':
      return `\`name\` has ${n(i.value)} characters; the limit is ${n(i.limit)}.`;
    case 'name-format':
      return '`name` may only have lowercase letters, digits and single hyphens, and may not start or end with a hyphen.';
    case 'name-folder':
      return `\`name\` must be equal to the name of the skill folder, \`${i.skill}\`.`;
    case 'description-missing':
      return 'The frontmatter has no `description`. Write one that says what the skill does and when to use it.';
    case 'description-length':
      return `\`description\` has ${n(i.value)} characters; the limit is ${n(i.limit)}.`;
    case 'listing-length':
      return `\`description\` and \`when_to_use\` together have ${n(i.value)} characters; the limit is ${n(i.limit)}.`;
    case 'compatibility-length':
      return `\`compatibility\` has ${n(i.value)} characters; the limit is ${n(i.limit)}.`;
    case 'body-size':
      return `The body after the frontmatter has ${n(i.value)} bytes; the limit is ${n(i.limit)}. Move reference material to files beside SKILL.md and link them from the body.`;
  }
}

/**
 * The request sent to the agent once the user allows the fix. `replyIn` names the language
 * the agent should answer in, when it is not the English of this text.
 */
export function skillFixPrompt(issues: SkillIssue[], replyIn?: string): string {
  const byFile = new Map<string, SkillIssue[]>();
  for (const i of issues) byFile.set(i.file, [...(byFile.get(i.file) ?? []), i]);
  const files = [...byFile].map(([file, list]) => `${file}\n${list.map((i) => `- ${describe(i)}`).join('\n')}`);
  return [
    'These skills break a limit that Claude Code, Codex, Antigravity or GitHub Copilot enforces, so one of those agents skips them, cuts them short or knows them by another name. Fix each SKILL.md below so that it is valid for all four.',
    files.join('\n\n'),
    [
      'Rules:',
      '- Change only what the list asks for. Leave every other field, and the rest of the body, as it is.',
      '- A length is counted in characters, on the value as YAML reads it, with each line break counted as one space.',
      '- When you shorten a description, keep what the skill does and the words that trigger it; move the detail that no longer fits into the body.',
      '- If a folder name itself breaks the name rule, ask before you rename the folder.',
      '- When you finish, read each file again, count, and report the new lengths.',
    ].join('\n'),
    ...(replyIn ? [`Reply in ${replyIn}.`] : []),
  ].join('\n\n');
}
