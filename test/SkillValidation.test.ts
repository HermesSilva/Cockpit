import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspectSkills, parseSkill, skillFixPrompt, validateSkill } from '../src/panel/SkillValidation';

const skill = (front: string, body = 'Do the thing.') => `---\n${front}\n---\n${body}\n`;
const rules = (md: string, folder = 'my-skill') => validateSkill(md, folder).map((i) => i.rule);

describe('skill limits', () => {
  it('accepts a skill inside every limit', () => {
    expect(rules(skill(`name: my-skill\ndescription: ${'a'.repeat(1024)}`))).toEqual([]);
  });

  it('measures a description as the agents read it', () => {
    // Folded, literal, quoted and plain multi-line values are one line with single spaces.
    const read = (front: string) => parseSkill(skill(front))?.fields.get('description');
    expect(read('description: >-\n  one\n  two\n\n  three')).toBe('one two three');
    expect(read('description: |\n  one\n  two')).toBe('one two');
    expect(read('description: "say \\"hi\\": now"')).toBe('say "hi": now');
    expect(read("description: 'it''s  here'")).toBe("it's here");
    expect(read('description: one\n  two\nname: x')).toBe('one two');
  });

  it('counts characters, not UTF-16 units or bytes', () => {
    expect(rules(skill(`name: my-skill\ndescription: ${'ç'.repeat(1024)}`))).toEqual([]);
    expect(rules(skill(`name: my-skill\ndescription: ${'😀'.repeat(1024)}`))).toEqual([]);
    expect(validateSkill(skill(`name: my-skill\ndescription: ${'😀'.repeat(1025)}`), 'my-skill')).toEqual([
      { rule: 'description-length', value: 1025, limit: 1024 },
    ]);
  });

  it('reports each limit an agent enforces', () => {
    expect(rules('# no frontmatter\n')).toEqual(['frontmatter']);
    expect(rules('\n---\nname: my-skill\ndescription: late\n---\n')).toEqual(['frontmatter']);
    expect(rules(skill('license: MIT'))).toEqual(['name-missing', 'description-missing']);
    expect(rules(skill(`name: ${'a'.repeat(65)}\ndescription: ok`))).toEqual(['name-length']);
    expect(rules(skill('name: My_Skill\ndescription: ok'))).toEqual(['name-format']);
    expect(rules(skill('name: my--skill\ndescription: ok'))).toEqual(['name-format']);
    expect(rules(skill('name: other\ndescription: ok'))).toEqual(['name-folder']);
    expect(rules(skill(`name: my-skill\ndescription: ok\ncompatibility: ${'c'.repeat(501)}`))).toEqual([
      'compatibility-length',
    ]);
    expect(rules(skill(`name: my-skill\ndescription: ${'d'.repeat(1000)}\nwhen_to_use: ${'w'.repeat(537)}`))).toEqual([
      'listing-length',
    ]);
    expect(rules(skill('name: my-skill\ndescription: ok', 'x'.repeat(24_001)))).toEqual(['body-size']);
  });

  describe('on disk', () => {
    let root: string;
    let home: string;
    const write = (base: string, dir: string, md: string) => {
      fs.mkdirSync(path.join(base, dir), { recursive: true });
      fs.writeFileSync(path.join(base, dir, 'SKILL.md'), md);
    };
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'Cockpit skills '));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'Cockpit home '));
    });
    afterEach(() => {
      for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reads every agent folder, once per skill, and skips the synced ones', () => {
      const long = skill(`name: long\ndescription: ${'a'.repeat(1100)}`);
      write(root, '.claude/skills/long', long);
      write(root, '.claude/skills/fine', skill('name: fine\ndescription: ok'));
      // The link the Hub offers: the same skill must not be reported twice.
      fs.mkdirSync(path.join(root, '.agents'));
      fs.symlinkSync(path.join(root, '.claude', 'skills'), path.join(root, '.agents', 'skills'), 'junction');
      write(home, '.copilot/skills/bare', '# nothing\n');
      write(home, '.claude/skills/synced', '# rewritten by the account sync\n');

      const issues = inspectSkills(root, home);
      expect(issues).toEqual([
        { skill: 'long', file: path.join(root, '.claude/skills', 'long', 'SKILL.md'), rule: 'description-length', value: 1100, limit: 1024 },
        { skill: 'bare', file: path.join(home, '.copilot/skills', 'bare', 'SKILL.md'), rule: 'frontmatter' },
      ]);

      // A fixed file is measured again, not answered from the cache.
      write(root, '.claude/skills/long', skill('name: long\ndescription: short now'));
      expect(inspectSkills(root, home).map((i) => i.skill)).toEqual(['bare']);

      const prompt = skillFixPrompt(issues, 'Brazilian Portuguese');
      expect(prompt).toContain(issues[0].file);
      expect(prompt).toContain('`description` has 1,100 characters; the limit is 1,024.');
      expect(prompt.endsWith('Reply in Brazilian Portuguese.')).toBe(true);
    });
  });
});
