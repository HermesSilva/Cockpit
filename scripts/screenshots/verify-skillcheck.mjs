// Standalone validation for the Hub's skill notice and the prompt the host submits after it.
// Loads the real webview bundle in headless Chrome with host.js as the host, then asserts the
// notice lists what the host measured, asks, posts `fixSkills`, can be dismissed, and that a
// conversation panel sends a `submitPrompt` as a typed message. Not a screenshot scene — a
// smoke test, like verify-settings.mjs.
//
// Run (PowerShell, from repo root, after `npm run build`):
//   node scripts/screenshots/verify-skillcheck.mjs [webviewDir] [shot.png]
// `webviewDir` defaults to dist/webview; pass Cockpit4VS's src/Tootega.Cockpit/WebView to
// check the port's bundle with the same script.
import { launch, sleep } from './cdp.mjs';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const slash = (p) => p.replace(/\\/g, '/');
const ASSETS = slash(dirname(fileURLToPath(import.meta.url)));
const repo = slash(resolve(ASSETS, '../..'));
const bundle = slash(resolve(process.argv[2] || join(repo, 'dist/webview')));
// A new folder per run: a Chrome left over from an earlier one keeps its profile locked.
const work = slash(join(process.env.TEMP || '/tmp', 'cockpit-verify-skillcheck-' + Date.now()));
mkdirSync(work, { recursive: true });
copyFileSync(`${ASSETS}/data.js`, `${work}/data.js`);
writeFileSync(`${work}/index.html`, readFileSync(`${ASSETS}/page.html`, 'utf8')
  .replace(/ASSETS\//g, `file:///${ASSETS}/`)
  .replace('<link href="MAINCSS" rel="stylesheet" />', () => `<style>${readFileSync(`${bundle}/main.css`, 'utf8')}</style>`)
  .replace('MAINJS', `file:///${bundle}/main.js`)
  .replace('ICONURL', `data:image/png;base64,${readFileSync(`${repo}/media/icon.png`).toString('base64')}`));
const url = (q) => `file:///${work}/index.html?${q}`;

const FILE = 'D:\\Work\\Shop\\.claude\\skills\\release-notes\\SKILL.md';
const issues = (value = 1310) => [
  { skill: 'release-notes', file: FILE, rule: 'description-length', value, limit: 1024 },
  { skill: 'release-notes', file: FILE, rule: 'name-folder' },
  { skill: 'hf-cli', file: 'C:\\Users\\me\\.claude\\skills\\hf-cli\\SKILL.md', rule: 'body-size', value: 30719, limit: 24000 },
];
const PROMPT = 'These skills break a limit. Fix each SKILL.md below.';

const page = await launch({ profile: `${work}/profile`, port: 9344, width: 480, height: 800 });
let failed = false;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); if (!ok) failed = true; };
const inject = async (msg) => { await page.ev(`window.postMessage(${JSON.stringify(msg)}, '*')`); await sleep(250); };
const sessions = (skillIssues) => inject({ kind: 'sessions', sessions: [], cwd: 'D:\\Work\\Shop', skillIssues });
const open = async (query) => {
  await page.go(url(query), 1500);
  await page.ev(`window.__sent = []; window.__host.on((m) => window.__sent.push(m)); window.__NO_AUTO_TURN__ = true`);
  if (await page.ev('!!document.querySelector(".onboarding-x")')) { await page.click('.onboarding-x'); await sleep(200); }
};
const sent = (kind) => page.ev(`window.__sent.filter((m) => m.kind === ${JSON.stringify(kind)})`);
const notice = () => page.ev(`document.querySelector('.hub-skillcheck')?.innerText ?? null`);
const button = (i) => `.hub-skillcheck .hub-migration-actions button:nth-child(${i})`;

try {
  await page.viewport(480, 800, 2);
  await open('view=hub');
  check('no notice while every skill is inside the limits', (await notice()) === null);

  await sessions(issues());
  const text = await notice();
  check('the notice appears with the problems the host measured', !!text && (await page.ev(`document.querySelectorAll('.hub-skillcheck li').length`)) === 3, text ?? 'absent');
  check('it names the skill and gives the measure and the limit', /release-notes/.test(text ?? '') && /1310/.test(text ?? '') && /1024/.test(text ?? '') && /30719/.test(text ?? ''));
  check('every text has a catalogue entry', !/skillcheck\./.test(text ?? 'skillcheck.'), text ?? '');
  check('it asks before fixing, naming the agent of the tab', /Claude/.test(text ?? ''));
  check('the file is one hover away', (await page.ev(`document.querySelector('.hub-skillcheck code')?.title`)) === FILE);
  if (process.argv[3]) { await page.shot(process.argv[3]); console.log('shot: ' + process.argv[3]); }

  await page.click(button(2));
  await sleep(200);
  check('"Not now" dismisses it', (await notice()) === null);
  await sessions(issues());
  check('and it stays dismissed for the same problems', (await notice()) === null);
  await sessions(issues(1400));
  check('a different problem brings it back', /1400/.test((await notice()) ?? ''));

  await inject({ kind: 'cliStatus', available: false });
  check('no fix is offered without the agent', (await page.ev(`document.querySelector(${JSON.stringify(button(1))})?.disabled`)) === true);
  await inject({ kind: 'cliStatus', available: true, version: '2.1.268', latest: '2.1.268' });
  check('and it is offered again once the agent is back', (await page.ev(`document.querySelector(${JSON.stringify(button(1))})?.disabled`)) === false);

  await page.click(button(1));
  await sleep(200);
  check('allowing it asks the host to fix', (await sent('fixSkills')).length === 1);
  check('and closes the notice', (await notice()) === null);
  await inject({ kind: 'submitPrompt', text: PROMPT, tab: 'tab1' });
  check('the Hub never sends the request itself', (await sent('sendMessage')).length === 0);

  await inject({ kind: 'tabs', tabs: [{ id: 'tab1', title: 'x', status: 'idle', engine: 'codex' }], activeTab: 'tab1' });
  await sessions(issues(1500));
  check('on another agent\'s tab the question names that agent', /Codex/.test((await notice()) ?? ''), (await notice()) ?? 'absent');

  await open('view=hub&locale=pt-BR');
  await sessions(issues());
  check('the notice has no missing text in the other locale', !/skillcheck\./.test((await notice()) ?? 'skillcheck.'), (await notice()) ?? 'absent');

  await page.viewport(960, 800, 1);
  await open('view=chat');
  await inject({ kind: 'submitPrompt', text: PROMPT, tab: 'tab1' });
  const messages = await sent('sendMessage');
  check('the conversation sends the request as a typed message', messages.length === 1 && messages[0].text === PROMPT, JSON.stringify(messages));
  check('and shows it in the timeline', await page.ev(`document.body.innerText.includes(${JSON.stringify(PROMPT)})`));

  check('no console errors / exceptions', page.logs.length === 0, page.logs.join(' | '));
} catch (e) {
  check('script ran without throwing', false, e.message);
} finally {
  page.close();
}
console.log(failed ? '\nRESULT: FAIL' : '\nRESULT: PASS');
process.exit(failed ? 1 : 0);
