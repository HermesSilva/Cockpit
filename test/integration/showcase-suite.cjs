// Runs INSIDE the Extension Development Host started by showcase.mjs.
// 1. lays the window out: Hub in the side bar, a source file on the left, the Cockpit on the right;
// 2. types a real question into the Cockpit's composer through the Chrome DevTools Protocol
//    (VS Code was launched with --remote-debugging-port; the webview is reachable there);
// 3. waits for the real `claude` to finish the turn, then captures the window the native way:
//    macOS screencapture -l (window chrome + shadow), Windows the DWM frame, Linux the page.
const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const PORT = Number(process.env.SHOWCASE_PORT || 9333);
const OUT = process.env.SHOWCASE_OUT;
const ROOT = process.env.SHOWCASE_ROOT;
const PROMPT =
  process.env.SHOWCASE_PROMPT ||
  'How does the Cockpit stop the Claude CLI together with every child process it started, ' +
    'on Windows versus macOS/Linux? Keep a todo list as you go. Read the code with the Read ' +
    'tool only: src/cli/CliProcessManager.ts (spawnWith, stop, killGroup), ' +
    'src/panel/ChatViewProvider.ts (dispose) and test/ProcessGroupKill.test.ts. Finish with ' +
    'one compact comparison table (at most 5 rows).';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[showcase] ${m}`);

// ---- minimal CDP client (Node's built-in WebSocket) ---------------------------------------
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, ev, close: () => ws.close() };
}

async function targets() {
  return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
}

// The webview content lives in an inner frame of VS Code's webview host frame (same origin).
const DOC = `(() => { const ds = [document]; for (const f of document.querySelectorAll('iframe')) {
  try { if (f.contentDocument) ds.push(f.contentDocument); } catch {} }
  return ds.find((d) => d.querySelector('.composer-input')) || null; })()`;

/** Finds the Cockpit editor panel's webview target: the one whose document has a composer. */
async function cockpitFrame(ms = 30000) {
  for (let t = 0; t < ms; t += 500) {
    for (const tg of await targets()) {
      if (!/^vscode-webview:/.test(tg.url) || !tg.webSocketDebuggerUrl) continue;
      let c;
      try {
        c = await connect(tg.webSocketDebuggerUrl);
        if (await c.ev(`!!${DOC}`)) return c;
      } catch {
        /* not this one */
      }
      c?.close();
    }
    await sleep(500);
  }
  throw new Error('Cockpit webview not reachable over CDP');
}

async function typeAndSend(c, text) {
  await c.ev(`(() => { const d = ${DOC}; const w = d.defaultView; const ta = d.querySelector('.composer-input');
    ta.focus();
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new w.Event('input', { bubbles: true }));
    return true; })()`);
  await sleep(600);
  await c.ev(`(() => { const b = ${DOC}.querySelector('.btn.send'); if (!b || b.disabled) throw new Error('send disabled'); b.click(); return true; })()`);
}

async function waitTurn(c, ms = 480000) {
  // started: the Stop button shows up; finished: it is gone again.
  for (let t = 0; t < 60000; t += 300) {
    if (await c.ev(`!!${DOC}.querySelector('.btn.stop')`)) break;
    await sleep(300);
  }
  for (let t = 0; t < ms; t += 1000) {
    if (!(await c.ev(`!!${DOC}.querySelector('.btn.stop')`))) return;
    await sleep(1000);
  }
  throw new Error('turn did not finish in time');
}

/** Closes the Hub's "Get started" card, which would otherwise crowd the side bar. */
async function dismissOnboarding() {
  for (const tg of await targets()) {
    if (!/^vscode-webview:/.test(tg.url) || !tg.webSocketDebuggerUrl) continue;
    try {
      const c = await connect(tg.webSocketDebuggerUrl);
      await c.ev(`(() => { const ds = [document]; for (const f of document.querySelectorAll('iframe')) {
        try { if (f.contentDocument) ds.push(f.contentDocument); } catch {} }
        for (const d of ds) { const x = d.querySelector('.onboarding-x'); if (x) x.click(); } return true; })()`);
      c.close();
    } catch {
      /* not reachable */
    }
  }
}

/**
 * The title bar reads "[Extension Development Host] … [Administrator]": marks of the test
 * harness (and of the elevated Windows runner), never seen by a user of the installed
 * extension. Only that text is taken out of the displayed title, nothing else is touched.
 */
async function cleanTitle() {
  const page = (await targets()).find((t) => t.type === 'page' && /workbench/.test(t.url));
  if (!page) return;
  const c = await connect(page.webSocketDebuggerUrl);
  await c.ev(`(() => { const bar = document.querySelector('.part.titlebar') || document.body;
    const w = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) n.nodeValue = n.nodeValue
      .replace(/\\[Extension Development Host\\]\\s*/g, '').replace(/\\s*\\[Administrator\\]/g, '');
    return true; })()`);
  c.close();
  await sleep(300);
}

// ---- capture -------------------------------------------------------------------------------
function captureMac(out) {
  const swift = path.join(path.dirname(out), 'windows.swift');
  fs.writeFileSync(
    swift,
    `import CoreGraphics
let l = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
var best = 0; var area = 0.0
for w in l {
  let owner = w[kCGWindowOwnerName as String] as? String ?? ""
  let layer = w[kCGWindowLayer as String] as? Int ?? 1
  let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
  let a = (b["Width"] ?? 0) * (b["Height"] ?? 0)
  if layer == 0 && (owner == "Code" || owner.contains("Visual Studio Code") || owner == "Electron") && a > area { area = a; best = w[kCGWindowNumber as String] as! Int }
}
print(best)
`,
  );
  const id = execFileSync('swift', [swift], { encoding: 'utf8' }).trim();
  if (!id || id === '0') throw new Error('VS Code window not found');
  execFileSync('screencapture', ['-x', '-l', id, out]);
}

function captureWindows(out) {
  const ps1 = path.join(path.dirname(out), 'capture.ps1');
  fs.writeFileSync(
    ps1,
    `param([string]$Out)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out R r, int s);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[W]::SetProcessDPIAware() | Out-Null
$p = Get-Process | Where-Object { $_.MainWindowTitle -like '*Extension Development Host*' } | Select-Object -First 1
if (-not $p) { throw 'VS Code window not found' }
[W]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 800
$r = New-Object W+R
[W]::DwmGetWindowAttribute($p.MainWindowHandle, 9, [ref]$r, 16) | Out-Null
$w = $r.Rt - $r.L; $h = $r.B - $r.T
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $h))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
"$w x $h"
`,
  );
  const shell = (() => {
    try {
      execFileSync('pwsh', ['-NoProfile', '-Command', '1'], { stdio: 'ignore' });
      return 'pwsh';
    } catch {
      return 'powershell';
    }
  })();
  log(execFileSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Out', out], { encoding: 'utf8' }).trim());
}

async function captureLinux(out) {
  const page = (await targets()).find((t) => t.type === 'page' && /workbench/.test(t.url));
  if (!page) throw new Error('workbench page not found');
  const c = await connect(page.webSocketDebuggerUrl);
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  c.close();
}

/**
 * Linux under Xvfb has no window manager, so "maximized" means nothing and the window keeps
 * Electron's default size. Size the native window through the browser target instead.
 */
async function sizeWindow(width, height) {
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const page = (await targets()).find((t) => t.type === 'page' && /workbench/.test(t.url));
  if (!version.webSocketDebuggerUrl || !page) return;
  const b = await connect(version.webSocketDebuggerUrl);
  const { windowId } = await b.send('Browser.getWindowForTarget', { targetId: page.id });
  await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await b.send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 0, width, height } });
  b.close();
  await sleep(1000);
}

// ---- the run -------------------------------------------------------------------------------
async function run() {
  const ext = vscode.extensions.all.find((e) => e.id.toLowerCase() === 'hermessilva.tootega-cockpit');
  await ext.activate();
  if (process.platform === 'linux') await sizeWindow(1920, 1080);
  const run = (cmd, ...a) => vscode.commands.executeCommand(cmd, ...a).then(undefined, () => {});

  // The left half: the very code the question is about.
  const file = vscode.Uri.file(path.join(ROOT, 'src', 'cli', 'CliProcessManager.ts'));
  const doc = await vscode.workspace.openTextDocument(file);
  const line = Math.max(0, doc.getText().split('\n').findIndex((l) => l.startsWith('function killGroup')));
  await vscode.window.showTextDocument(doc, {
    viewColumn: vscode.ViewColumn.One,
    selection: new vscode.Range(line, 0, line, 0),
  });
  await run('revealLine', { lineNumber: Math.max(0, line - 6), at: 'top' });

  // The right side: the Cockpit, wider than the code.
  await run('tootega.open');
  await sleep(1500);
  await run('workbench.action.moveEditorToRightGroup');
  for (let i = 0; i < 3; i++) await run('workbench.action.increaseViewWidth');
  await run('workbench.view.extension.tootega'); // the Hub: context, tokens, cost
  await run('workbench.action.closePanel');
  await run('workbench.action.closeAuxiliaryBar');
  await run('notifications.clearAll');
  await sleep(2000);

  const c = await cockpitFrame();
  log('webview reached; sending the question');
  await typeAndSend(c, PROMPT);
  let stuck;
  try {
    await waitTurn(c);
    log('turn finished');
  } catch (err) {
    // Keep what the screen shows: a permission card or a question nobody answered is the
    // usual reason, and the picture says which.
    stuck = err;
    const text = await c.ev(`(${DOC}.body.innerText || '').slice(-3000)`).catch(() => '');
    log(`turn did not finish; panel text (tail):\n${text}`);
  }
  // Frame the work itself: the task list at the top, then the tool cards and the answer.
  await c.ev(`(() => { const d = ${DOC}; const t = d.querySelector('.todo-inline-head');
    if (t) { t.scrollIntoView({ block: 'start' }); (d.scrollingElement || d.documentElement).scrollTop -= 60; }
    else { const s = d.scrollingElement || d.documentElement; s.scrollTop = s.scrollHeight; }
    return true; })()`);
  await dismissOnboarding();
  await run('notifications.clearAll');
  await run('workbench.view.extension.tootega');
  await sleep(2500);
  c.close();

  await cleanTitle();
  if (process.platform === 'darwin') captureMac(OUT);
  else if (process.platform === 'win32') captureWindows(OUT);
  else await captureLinux(OUT);
  log(`saved ${OUT}`);
  if (stuck) throw stuck;
}

module.exports = { run };
