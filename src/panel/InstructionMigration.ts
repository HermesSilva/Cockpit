import * as fs from 'node:fs';
import * as path from 'node:path';

function entry(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

export function inspectInstructions(root: string): 'offer' | 'blocked' | undefined {
  try {
    const source = entry(path.join(root, 'CLAUDE.md'));
    if (!source) return;
    if (!source.isFile() || entry(path.join(root, 'AGENTS.md'))) return 'blocked';
    for (const dir of ['.agents', '.claude', '.claude/skills']) {
      const stat = entry(path.join(root, dir));
      if (stat && !stat.isDirectory()) return 'blocked';
    }
    return entry(path.join(root, '.agents', 'skills')) ? 'blocked' : 'offer';
  } catch {
    return 'blocked';
  }
}

export function migrateInstructions(root: string) {
  if (inspectInstructions(root) !== 'offer') return 'blocked';
  const oldFile = path.join(root, 'CLAUDE.md');
  const newFile = path.join(root, 'AGENTS.md');
  const skills = path.join(root, '.claude', 'skills');
  const link = path.join(root, '.agents', 'skills');
  try {
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(skills, link, 'junction');
    try {
      // Node rename replaces an existing target. Link + unlink keeps the same
      // file and fails exclusively if someone created AGENTS.md meanwhile.
      fs.linkSync(oldFile, newFile);
      try {
        fs.unlinkSync(oldFile);
      } catch (error) {
        fs.unlinkSync(newFile);
        throw error;
      }
    } catch (error) {
      fs.unlinkSync(link);
      throw error;
    }
    return 'done';
  } catch {
    return 'failed';
  }
}
