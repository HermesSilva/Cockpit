// Runs INSIDE the Extension Development Host (loaded by runTest.mjs). Plain node:assert, no
// test framework: run() resolves when every case passes and rejects with the list otherwise.
const assert = require('node:assert/strict');
const vscode = require('vscode');
const pkg = require('../../package.json');

const EXT_ID = `${pkg.publisher}.${pkg.name}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DISMISS = `tell application "System Events"
  repeat with p in (every process)
    try
      repeat with w in (every window of p)
        if exists (button "Don't Allow" of w) then click button "Don't Allow" of w
      end repeat
    end try
  end repeat
end tell`;

// COCKPIT_SCREENSHOT_DIR: also capture the real screen at a few points (macOS: screencapture).
// Used by CI to bring back what VS Code on a Mac actually shows; a no-op everywhere else.
const SHOT_DIR = process.env.COCKPIT_SCREENSHOT_DIR;
async function screenshot(name, settleMs = 4000) {
  if (!SHOT_DIR || process.platform !== 'darwin') return;
  const { execFileSync } = require('node:child_process');
  const { mkdirSync } = require('node:fs');
  mkdirSync(SHOT_DIR, { recursive: true });
  // Only the Cockpit and the editor: no Chat panel, no toasts (the --disable-extensions one).
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar').then(undefined, () => {});
  await vscode.commands.executeCommand('notifications.clearAll').then(undefined, () => {});
  await sleep(settleMs);
  // The runner's own agent raises a "find devices on local networks" prompt over the screen.
  // Best effort: answer it through System Events (fails silently without Accessibility).
  try {
    execFileSync('osascript', ['-e', DISMISS], { timeout: 8000, stdio: 'ignore' });
    await sleep(800);
  } catch {
    /* no prompt, or no Accessibility permission */
  }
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

  ['sendPrompt opens a conversation of its own, and refuses an empty request', async () => {
    const count = () => webviewTabs('tootega.cockpit.editor').length;
    // The tab of newSession may still be on its way.
    await sleep(700);
    const before = count();
    for (const nothing of [undefined, '', '  ', {}, { text: 1 }]) {
      assert.equal(await vscode.commands.executeCommand('tootega.sendPrompt', nothing), false);
    }
    assert.equal(count(), before, 'an empty request opened a tab');
    const groups = vscode.window.tabGroups.all.length;
    assert.equal(await vscode.commands.executeCommand('tootega.sendPrompt', { text: 'hello', title: 'From a test', beside: true }), true);
    assert.ok(await until(() => count() === before + 1), 'no new conversation');
    // The tab comes first, and its title a moment later.
    assert.ok(await until(() => webviewTabs('tootega.cockpit.editor').some((t) => t.label === 'From a test')), 'the title was not used');
    assert.equal(vscode.window.tabGroups.all.length, groups + 1, 'not beside');
    const ask = (context) => vscode.commands.executeCommand('tootega.sendPrompt', { text: 'hello', title: context, context });
    await ask('ctx-a');
    await ask('ctx-a');
    await sleep(500);
    assert.equal(count(), before + 2, 'one context, one conversation');
    await ask('ctx-b');
    assert.ok(await until(() => count() === before + 3), 'another context is another conversation');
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
