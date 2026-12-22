import { describe, it, expect } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BgOutputTail, parseBgLaunch } from '../src/session/BgOutputTail';

describe('parseBgLaunch', () => {
  it('reads id and path from the real launch result (CLI 2.1.x, Windows)', () => {
    const text =
      'Command running in background with ID: by8ldcu84. Output is being written to: ' +
      'C:\\Users\\x\\AppData\\Local\\Temp\\claude\\9f67\\e56b\\tasks\\by8ldcu84.output. ' +
      'You will be notified when it completes. To check interim output, use Read on that file path.';
    expect(parseBgLaunch(text)).toEqual({
      id: 'by8ldcu84',
      path: 'C:\\Users\\x\\AppData\\Local\\Temp\\claude\\9f67\\e56b\\tasks\\by8ldcu84.output',
    });
  });

  it('ignores ordinary tool results', () => {
    expect(parseBgLaunch('hello world')).toBeUndefined();
  });
});

describe('BgOutputTail', () => {
  it('forwards only appended bytes, drains on finish, and never repeats', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bgtail-'));
    const file = path.join(dir, 't1.output');
    await fs.writeFile(file, 'linha 1\n');
    const got: string[] = [];
    const tail = new BgOutputTail((_id, chunk) => got.push(chunk));
    tail.start('t1', file);
    await new Promise((r) => setTimeout(r, 50));
    await fs.appendFile(file, 'linha 2 – ção\n');
    await tail.finish('t1');
    await tail.finish('t1', file); // the second end event must not re-read the file
    expect(got.join('')).toBe('linha 1\nlinha 2 – ção\n');
    tail.stopAll();
    await fs.rm(dir, { recursive: true, force: true });
  });
});
