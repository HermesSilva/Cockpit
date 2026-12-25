// Showcase screenshot: the Cockpit at work inside a real VS Code window, one image per OS,
// with that OS's own window chrome. The REAL `claude` CLI answers a real question about this
// repository, so the timeline is a real one (todo list, tool cards, a table).
//
// usage: npm run build && node test/integration/showcase.mjs [out.png]
//   Needs a signed-in `claude` on PATH (or CLAUDE_CODE_OAUTH_TOKEN). Spends a little quota.
//   Linux: xvfb-run -a -s "-screen 0 1920x1080x24" node test/integration/showcase.mjs
// Output: out.png (default <tmp>/cockpit-showcase/Cockpit <OS>.png). Nothing is written into
// images/: a capture is looked at first and copied there by hand.
import { runTests, downloadAndUnzipVSCode } from '@vscode/test-electron';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OS_NAME = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] ?? process.platform;
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const out = resolve(process.argv[2] || join(tmpdir(), 'cockpit-showcase', `Cockpit ${OS_NAME}.png`));
mkdirSync(dirname(out), { recursive: true });
const port = Number(process.env.SHOWCASE_PORT || 9333);

// A clean profile of its own: the theme and layout below, nothing from the developer's setup.
const userData = mkdtempSync(join(tmpdir(), 'cockpit-showcase-ud-'));
mkdirSync(join(userData, 'User'), { recursive: true });
writeFileSync(join(userData, 'User', 'settings.json'), JSON.stringify({
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'workbench.layoutControl.enabled': false,
  'chat.disableAIFeatures': true,
  'chat.commandCenter.enabled': false,
  'window.newWindowDimensions': 'maximized',
  'window.commandCenter': true,
  'editor.minimap.enabled': false,
  'editor.fontSize': 13,
  'git.enabled': false, // no branch / detached-HEAD hash in the status bar
  'security.workspace.trust.enabled': false,
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'tootega.userName': process.env.SHOWCASE_USER || 'Hermes',
  'tootega.enableTodoTools': true,
  'tootega.permissionMode': 'default',
}, null, 2));

delete process.env.ELECTRON_RUN_AS_NODE; // see runTest.mjs

let vscodeExecutablePath = await downloadAndUnzipVSCode(process.env.VSCODE_VERSION || 'stable');
if (!existsSync(vscodeExecutablePath) && process.platform === 'darwin') {
  const macos = dirname(vscodeExecutablePath);
  const found = readdirSync(macos).filter((f) => !f.startsWith('.'));
  if (found.length) vscodeExecutablePath = join(macos, found.find((f) => /code|electron/i.test(f)) ?? found[0]);
}

try {
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: join(here, 'showcase-suite.cjs'),
    extensionTestsEnv: { SHOWCASE_PORT: String(port), SHOWCASE_OUT: out, SHOWCASE_ROOT: root },
    launchArgs: [
      root,
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${port}`,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
    ],
  });
  console.log(`[showcase] ${out}`);
} catch (err) {
  console.error('Showcase failed:', err);
  process.exit(1);
}
