// Standalone validation for the Cockpit settings webview (media/settings/*). Loads the real
// settings.js + settings.css in headless Chrome, plays the host side (ready -> init with a
// catalog built from this repo's package.json + NLS, exactly like SettingsPanel.ts does),
// then asserts the DOM rendered, every section is reachable, writing a field posts a `set`,
// and the console stayed clean. Not a screenshot scene — a smoke test.
//
// Run (PowerShell, from repo root): node scripts/screenshots/verify-settings.mjs
import { launch, sleep } from './cdp.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(process.cwd());
const mediaDir = join(root, 'media', 'settings');
const css = readFileSync(join(mediaDir, 'settings.css'), 'utf8');
const js = readFileSync(join(mediaDir, 'settings.js'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const nls = JSON.parse(readFileSync(join(root, 'package.nls.json'), 'utf8'));

// --- Replicate SettingsPanel.buildCatalog (English) just enough to feed `init`. ---
const cfg = pkg.contributes.configuration;
const props = Array.isArray(cfg) ? Object.assign({}, ...cfg.map((c) => c.properties)) : cfg.properties;
const nl = (s) => { const m = /^%(.+)%$/.exec(s || ''); return m ? (nls[m[1]] ?? s) : (s || ''); };
const SECTIONS = [
  ['engine', 'server', ['tootegaEnabled', 'engine', 'claudePath', 'tootegaPath', 'tootegaServer']],
  ['session', 'rocket', ['model', 'effort', 'permissionMode', 'allowAgents', 'enableTodoTools', 'autoResumeLastSession', 'autosave']],
  ['interface', 'layout', ['language', 'userName', 'verbosity', 'showThinking', 'expandToolCards', 'spellCheck', 'notifyOnComplete']],
  ['contextGuard', 'shield', ['contextGuard.enabled', 'contextGuard.threshold']],
  ['voice', 'mic', ['voiceLanguage', 'voiceCorrect', 'internalModel', 'ffmpegPath']],
  ['systemPrompt', 'note', ['systemPrompt.quiet', 'systemPrompt.enabled', 'systemPrompt.text']],
  ['advanced', 'gear', ['debugLog', 'otel.enabled']],
];
const fields = [];
const values = {};
const sections = [];
const seen = new Set();
const fieldFor = (full) => {
  const def = props[full];
  if (!def) return null;
  const short = full.replace(/^tootega\./, '');
  let type = def.enum ? 'enum' : def.type === 'boolean' ? 'boolean' : def.type === 'number' ? 'number' : def.editPresentation === 'multilineText' ? 'multiline' : 'string';
  const f = {
    key: full, short, type, label: short, description: nl(def.description),
    default: def.default, enum: def.enum,
    enumLabels: def.enum ? def.enum.map((v, i) => (def.enumDescriptions ? nl(def.enumDescriptions[i]) : v) || v || '(auto)') : undefined,
    min: def.minimum, max: def.maximum,
  };
  values[full] = def.default;
  return f;
};
for (const [id, icon, keys] of SECTIONS) {
  const list = [];
  for (const k of keys) { const f = fieldFor('tootega.' + k); if (f) { fields.push(f); list.push(f.key); seen.add(f.key); } }
  sections.push({ id, icon, title: id, subtitle: id + ' section', keys: list });
}
for (const full of Object.keys(props)) if (!seen.has(full)) { const f = fieldFor(full); if (f) { fields.push(f); sections.find((s) => s.id === 'advanced').keys.push(f.key); } }

const initMsg = { type: 'init', lang: 'en', sections, fields, values };

// Dark+ theme variables, so the smoke test also renders in real colours and can shoot a PNG.
let theme = '';
try { theme = readFileSync(join(root, 'scripts', 'screenshots', 'theme.css'), 'utf8'); } catch {}

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${theme}</style><style>${css}</style></head>
<body style="margin:0;padding:0"><div id="app"></div>
<script>
  const POSTED = [];
  window.__posted = POSTED;
  window.acquireVsCodeApi = () => ({ postMessage: (m) => { POSTED.push(m); if (m.type === 'ready') { setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(initMsg)} })), 0); } } });
<\/script>
<script>${js}<\/script>
</body></html>`;

const dataUrl = 'data:text/html;base64,' + Buffer.from(html, 'utf8').toString('base64');

const page = await launch({ profile: join(process.env.TEMP || '/tmp', 'cockpit-verify-settings'), port: 9343, width: 1000, height: 820 });
let failed = false;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); if (!ok) failed = true; };
try {
  await page.go(dataUrl, 700);

  const navCount = await page.ev(`document.querySelectorAll('.nav button').length`);
  check('nav renders all sections', navCount === sections.length, `${navCount}/${sections.length}`);

  const fieldCount = await page.ev(`document.querySelectorAll('.pane-scroll .field').length`);
  check('first section has fields', fieldCount > 0, `${fieldCount} fields`);

  const h1 = await page.ev(`document.querySelector('.top h1')?.textContent || ''`);
  check('header rendered', /Cockpit/.test(h1), JSON.stringify(h1));

  // Visit every section; count fields; ensure each section with keys renders >=1 field.
  let totalShown = 0;
  for (let i = 0; i < sections.length; i++) {
    await page.ev(`document.querySelectorAll('.nav button')[${i}].click()`);
    await sleep(60);
    const n = await page.ev(`document.querySelectorAll('.pane-scroll .field').length`);
    totalShown += n;
    const expected = sections[i].keys.length;
    check(`section "${sections[i].id}" renders its ${expected} field(s)`, n === expected, `got ${n}`);
  }
  check('every manifest setting is shown once', totalShown === fields.length, `${totalShown} shown vs ${fields.length} fields`);

  // Writing a field posts a `set` message. Go to the engine section, toggle the first checkbox.
  await page.ev(`document.querySelectorAll('.nav button')[0].click()`);
  await sleep(60);
  await page.ev(`(() => { const cb = document.querySelector('.field.check input[type=checkbox]'); cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); })()`);
  const lastSet = await page.ev(`JSON.stringify(window.__posted.filter(m => m.type === 'set').slice(-1)[0] || null)`);
  check('toggling a checkbox posts a set', lastSet && lastSet.includes('"type":"set"'), lastSet);

  // Enum select writes too.
  await page.ev(`document.querySelectorAll('.nav button')[1].click()`);
  await sleep(60);
  await page.ev(`(() => { const s = document.querySelector('.field select'); s.selectedIndex = Math.min(1, s.options.length-1); s.dispatchEvent(new Event('change')); })()`);
  const setCount = await page.ev(`window.__posted.filter(m => m.type === 'set').length`);
  check('enum change posts a set', setCount >= 2, `${setCount} sets total`);

  check('no console errors / exceptions', page.logs.length === 0, page.logs.join(' | '));

  // Optional PNG for a visual eyeball: pass a path as argv[2].
  if (process.argv[2]) {
    await page.ev(`document.querySelectorAll('.nav button')[0].click()`);
    await sleep(80);
    await page.shot(process.argv[2]);
    console.log('shot: ' + process.argv[2]);
  }
} catch (e) {
  check('script ran without throwing', false, e.message);
} finally {
  page.close();
}
console.log(failed ? '\nRESULT: FAIL' : '\nRESULT: PASS');
process.exit(failed ? 1 : 0);
