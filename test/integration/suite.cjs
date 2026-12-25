// Runs INSIDE the Extension Development Host (loaded by runTest.mjs). Plain node:assert, no
// test framework: run() resolves when every case passes and rejects with the list otherwise.
const assert = require('node:assert/strict');
const vscode = require('vscode');
const pkg = require('../../package.json');

const EXT_ID = `${pkg.publisher}.${pkg.name}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// COCKPIT_SCREENSHOT_DIR: also capture the real screen at a few points (macOS: screencapture).
// Used by CI to bring back what VS Code on a Mac actually shows; a no-op everywhere else.
const SHOT_DIR = process.env.COCKPIT_SCREENSHOT_DIR;
async function screenshot(name, settleMs = 4000) {
  if (!SHOT_DIR || process.platform !== 'darwin') return;
  const { execFileSync } = require('node:child_process');
  const { mkdirSync } = require('node:fs');
  mkdirSync(SHOT_DIR, { recursive: true });
  await sleep(settleMs);
  execFileSync('screencapture', ['-x', require('node:path').join(SHOT_DIR, `${name}.png`)]);
  console.log(`  shot  ${name}.png`);
}

async function until(cond, ms = 10000) {
  for (let t = 0; t < ms; t += 100) {
    if (await cond()) return true;
    await sleep(100);
  }
  return !!(await cond());
}

/** Every open webview tab whose viewType ends with `type` (VS Code prefixes the id). */
function webviewTabs(type) {
  return vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(type));
}

const cases = [
  ['extension is present and activates', async () => {
    const ext = vscode.extensions.getExtension(EXT_ID);
    assert.ok(ext, `extension ${EXT_ID} not found`);
    await ext.activate();
    assert.equal(ext.isActive, true);
  }],

  ['every contributed command is registered', async () => {
    const all = new Set(await vscode.commands.getCommands(true));
    const missing = pkg.contributes.commands.map((c) => c.command).filter((c) => !all.has(c));
    assert.deepEqual(missing, [], `not registered: ${missing.join(', ')}`);
  }],

  ['tootega.open opens the Cockpit as an editor tab', async () => {
    await vscode.commands.executeCommand('tootega.open');
    assert.ok(await until(() => webviewTabs('tootega.cockpit.editor').length > 0), 'no Cockpit webview tab');
    await screenshot('Main Panel macOS', 8000);
  }],

  ['newSession and interrupt run with no CLI attached', async () => {
    await vscode.commands.executeCommand('tootega.newSession');
    await vscode.commands.executeCommand('tootega.interrupt');
  }],

  ['the Hub view opens in the activity bar', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.tootega');
    await sleep(500);
    await screenshot('Hub macOS');
  }],

  ['tootega.settings opens the settings panel', async () => {
    const before = vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
    await vscode.commands.executeCommand('tootega.settings');
    assert.ok(
      await until(() => vscode.window.tabGroups.all.flatMap((g) => g.tabs).length > before),
      'settings panel did not open',
    );
    await screenshot('Settings macOS');
  }],

  ['tootega.reloadView keeps the Cockpit tab alive', async () => {
    await vscode.commands.executeCommand('tootega.reloadView');
    await sleep(500);
    assert.ok(webviewTabs('tootega.cockpit.editor').length > 0, 'Cockpit tab gone after reload');
  }],
];

async function run() {
  const failed = [];
  console.log(`[integration] ${process.platform} · VS Code ${vscode.version} · ${EXT_ID}@${pkg.version}`);
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`  ok    ${name}`);
    } catch (err) {
      console.log(`  FAIL  ${name}\n        ${err && err.message ? err.message : err}`);
      failed.push(name);
    }
  }
  console.log(`[integration] ${cases.length - failed.length}/${cases.length} passed`);
  if (failed.length) throw new Error(`${failed.length} integration case(s) failed: ${failed.join('; ')}`);
}

module.exports = { run };
