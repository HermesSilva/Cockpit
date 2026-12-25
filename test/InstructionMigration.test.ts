import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspectInstructions, migrateInstructions } from '../src/panel/InstructionMigration';

describe('folder instructions', () => {
  let root: string;
  const file = (...parts: string[]) => path.join(root, ...parts);
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'Cockpit instructions ')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('only inspects until allowed, then preserves content and shares live skills', () => {
    expect(inspectInstructions(root)).toBeUndefined();
    fs.writeFileSync(file(process.platform === 'win32' ? 'claude.md' : 'CLAUDE.md'), 'ação');
    expect(inspectInstructions(root)).toBe('offer');
    expect(fs.readdirSync(root)).toHaveLength(1);
    expect(migrateInstructions(root)).toBe('done');
    expect(inspectInstructions(root)).toBeUndefined();
    expect(fs.readFileSync(file('AGENTS.md'), 'utf8')).toBe('ação');
    fs.writeFileSync(file('.claude/skills/example'), 'live');
    expect(fs.readFileSync(file('.agents/skills/example'), 'utf8')).toBe('live');
  });

  it.each(['AGENTS.md', '.agents/skills', '.claude'])('rechecks conflicts at %s', (target) => {
    fs.writeFileSync(file('CLAUDE.md'), 'keep');
    expect(inspectInstructions(root)).toBe('offer');
    fs.mkdirSync(path.dirname(file(target)), { recursive: true });
    fs.writeFileSync(file(target), 'existing');
    expect(migrateInstructions(root)).toBe('blocked');
    expect(fs.readFileSync(file(target), 'utf8')).toBe('existing');
    expect(fs.readFileSync(file('CLAUDE.md'), 'utf8')).toBe('keep');
  });
});
