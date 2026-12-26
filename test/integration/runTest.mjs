// Integration test: downloads a real VS Code, loads the extension from this folder (the same
// Extension Development Host as run-dev) and runs suite.cjs inside it.
// usage: npm run build && node test/integration/runTest.mjs
// On Linux it needs a display: xvfb-run -a node test/integration/runTest.mjs
import { runTests, downloadAndUnzipVSCode } from '@vscode/test-electron';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const workspace = mkdtempSync(join(tmpdir(), 'cockpit-it-'));
writeFileSync(join(workspace, 'README.md'), '# integration workspace\n');
// Same theme as the README images (scripts/screenshots uses Dark+), a clean window.
mkdirSync(join(workspace, '.vscode'));
writeFileSync(join(workspace, '.vscode', 'settings.json'), JSON.stringify({
  'workbench.colorTheme': 'Default Dark+',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'chat.commandCenter.enabled': false,
  'chat.disableAIFeatures': true,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
}, null, 2));

// Launched from inside VS Code (its terminal, an agent), this variable is inherited and would
// start the downloaded Code as plain Node, which then tries to `require` the workspace path.
delete process.env.ELECTRON_RUN_AS_NODE;

try {
  // test-electron expects macOS's binary at Contents/MacOS/Electron; newer builds renamed it.
  // Resolve the executable that actually is in that folder instead of trusting the guess.
  let vscodeExecutablePath = await downloadAndUnzipVSCode(process.env.VSCODE_VERSION || 'stable');
  if (!existsSync(vscodeExecutablePath) && process.platform === 'darwin') {
    const macos = dirname(vscodeExecutablePath);
    const found = readdirSync(macos).filter((f) => !f.startsWith('.'));
    console.log(`[integration] ${vscodeExecutablePath} missing; Contents/MacOS has: ${found.join(', ')}`);
    if (found.length) vscodeExecutablePath = join(macos, found.find((f) => /code|electron/i.test(f)) ?? found[0]);
  }
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: join(here, 'suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust'],
  });
} catch (err) {
  console.error('Integration tests failed:', err);
  process.exit(1);
}
