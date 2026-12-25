// Integration test: downloads a real VS Code, loads the extension from this folder (the same
// Extension Development Host as run-dev) and runs suite.cjs inside it.
// usage: npm run build && node test/integration/runTest.mjs
// On Linux it needs a display: xvfb-run -a node test/integration/runTest.mjs
import { runTests } from '@vscode/test-electron';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const workspace = mkdtempSync(join(tmpdir(), 'cockpit-it-'));
writeFileSync(join(workspace, 'README.md'), '# integration workspace\n');

// Launched from inside VS Code (its terminal, an agent), this variable is inherited and would
// start the downloaded Code as plain Node, which then tries to `require` the workspace path.
delete process.env.ELECTRON_RUN_AS_NODE;

try {
  await runTests({
    version: process.env.VSCODE_VERSION || 'stable',
    extensionDevelopmentPath: root,
    extensionTestsPath: join(here, 'suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust'],
  });
} catch (err) {
  console.error('Integration tests failed:', err);
  process.exit(1);
}
