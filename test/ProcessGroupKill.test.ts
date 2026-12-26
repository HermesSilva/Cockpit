// macOS/Linux only: stop() must end the WHOLE tree of the engine, not just its leader.
//
// Outside Windows the CLI is spawned `detached` (it leads its own process group) and stop()
// signals the group with kill(-pid). This is the path that only exists off Windows, so it is
// the one the macOS/Ubuntu CI is here to prove. The fake CLI below stands in for `claude`: it
// starts a child of its own (the "subagent") and both write their pid, then sit idle. After
// stop(), neither may survive.
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliProcessManager } from '../src/cli/CliProcessManager';

const POSIX = process.platform !== 'win32';
const dir = POSIX ? fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-pgkill-')) : '';

const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dir = ${JSON.stringify(dir)};
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(dir + '/pids.json', JSON.stringify({ leader: process.pid, child: child.pid }));
process.stdin.resume();
setInterval(() => {}, 1000);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  for (let t = 0; t < ms; t += 50) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

describe.skipIf(!POSIX)('process group kill (macOS/Linux)', () => {
  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stop() ends the engine and the children it started', async () => {
    const cli = path.join(dir, 'fake-claude');
    fs.writeFileSync(cli, FAKE_CLI, { mode: 0o755 });
    const pidsFile = path.join(dir, 'pids.json');

    const mgr = new CliProcessManager({ claudePath: cli, cwd: dir });
    mgr.start();
    expect(await until(() => fs.existsSync(pidsFile), 10_000)).toBe(true);
    const { leader, child } = JSON.parse(fs.readFileSync(pidsFile, 'utf8')) as { leader: number; child: number };
    expect(alive(leader)).toBe(true);
    expect(alive(child)).toBe(true);

    mgr.stop();
    // SIGTERM first, SIGKILL to the group after a 2 s grace period.
    expect(await until(() => !alive(leader) && !alive(child), 5_000)).toBe(true);
  }, 20_000);
});
