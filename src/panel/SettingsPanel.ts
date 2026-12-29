// Cockpit settings screen — a dedicated WebviewPanel, in the same family style as the
// Tootega SSH / MDB MCP configuration screens (status-bar entry → a styled editor tab),
// instead of VS Code's raw settings grid filtered by @ext:.
//
// Single source of truth: the field catalog (type, enum, default, labels in both languages)
// is read straight from this extension's own package.json + package.nls(.pt-br).json at
// runtime. Nothing here redeclares a setting's description — add a setting to the manifest
// and it shows up here, in the section it is assigned to below (unassigned keys land in
// "Advanced", so a new setting is never silently dropped).
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { inTootegaIde } from '../i18n/host';
import { platformTemplate } from '../cli/SystemPromptTemplate';

type FieldType = 'boolean' | 'number' | 'string' | 'enum' | 'multiline';

interface Field {
  key: string; // full id, e.g. "tootega.allowAgents"
  short: string; // key without the "tootega." prefix
  type: FieldType;
  label: string;
  description: string;
  default: unknown;
  enum?: string[];
  enumLabels?: string[];
  min?: number;
  max?: number;
}

interface Section {
  id: string;
  title: string;
  subtitle: string;
  icon: string; // codicon-ish svg id (see settings.js ICONS)
  keys: string[]; // short keys, in display order
}

// Section layout. Keys are the short form (without "tootega."). Any manifest key not listed
// here falls into "advanced" automatically.
const SECTIONS: Omit<Section, 'title' | 'subtitle'>[] = [
  {
    id: 'session',
    icon: 'rocket',
    keys: [
      'model',
      'effort',
      'codexModel',
      'codexEffort',
      'antigravityModel',
      'antigravityEffort',
      'copilotModel',
      'copilotEffort',
      'permissionMode',
      'allowAgents',
      'enableTodoTools',
      'autoResumeLastSession',
      'autosave',
    ],
  },
  {
    id: 'interface',
    icon: 'layout',
    keys: [
      'language',
      'userName',
      'verbosity',
      'showThinking',
      'expandToolCards',
      'spellCheck',
      'notifyOnComplete',
    ],
  },
  {
    id: 'contextGuard',
    icon: 'shield',
    keys: ['contextGuard.enabled', 'contextGuard.threshold'],
  },
  {
    id: 'voice',
    icon: 'mic',
    keys: ['voiceLanguage', 'voiceCorrect', 'internalModel', 'ffmpegPath'],
  },
  {
    id: 'systemPrompt',
    icon: 'note',
    keys: ['systemPrompt.quiet', 'systemPrompt.enabled', 'systemPrompt.text'],
  },
  {
    id: 'advanced',
    icon: 'gear',
    // The agent itself is chosen in the panel, per tab. What stays here is where each CLI is.
    keys: ['claudePath', 'codexPath', 'antigravityPath', 'copilotPath', 'tootegaEnabled', 'tootegaPath', 'tootegaServer', 'debugLog', 'otel.enabled'],
  },
];

type Lang = 'en' | 'pt' | 'es';

// Section titles/subtitles in every language (these are UI chrome, not setting text).
const SECTION_TEXT: Record<string, Record<Lang, [string, string]>> = {
  session: {
    en: ['Session defaults', 'Defaults applied to every new session.'],
    pt: ['Padrões de sessão', 'Padrões aplicados a cada nova sessão.'],
    es: ['Valores de la sesión', 'Valores predeterminados de cada sesión nueva.'],
  },
  interface: {
    en: ['Interface', 'Language, display and notifications.'],
    pt: ['Interface', 'Idioma, exibição e notificações.'],
    es: ['Interfaz', 'Idioma, presentación y notificaciones.'],
  },
  contextGuard: {
    en: ['Context guard', 'Save-and-compact before the context window fills up.'],
    pt: ['Guarda de contexto', 'Salvar e compactar antes de a janela de contexto encher.'],
    es: ['Guardián del contexto', 'Guardar y compactar antes de que se llene la ventana de contexto.'],
  },
  voice: {
    en: ['Voice & internal AI', 'Dictation and the Cockpit’s own clean model calls.'],
    pt: ['Voz e IA interna', 'Ditado e as chamadas limpas do modelo interno do Cockpit.'],
    es: ['Voz e IA interna', 'El dictado y las llamadas limpias del modelo interno del Cockpit.'],
  },
  systemPrompt: {
    en: ['System prompt', 'Text injected into the agent’s system prompt.'],
    pt: ['System prompt', 'Texto injetado no system prompt do agente.'],
    es: ['System prompt', 'Texto inyectado en el system prompt del agente.'],
  },
  advanced: {
    en: ['Advanced', 'CLI paths, the local engine, diagnostics and telemetry.'],
    pt: ['Avançado', 'Caminhos dos CLIs, motor local, diagnóstico e telemetria.'],
    es: ['Avanzado', 'Rutas de las CLI, motor local, diagnóstico y telemetría.'],
  },
};

function lang(): Lang {
  const own = (vscode.env.language || 'en').toLowerCase().slice(0, 2);
  return own === 'pt' || own === 'es' ? own : 'en';
}

/** Reads package.json + the matching NLS bundle and builds the field catalog. */
function buildCatalog(extensionPath: string): { sections: Section[]; fields: Field[] } {
  const pkg = JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.json'), 'utf8'));
  const nlsFile = { en: 'package.nls.json', pt: 'package.nls.pt-br.json', es: 'package.nls.es.json' }[lang()];
  let nls: Record<string, string> = {};
  try {
    nls = JSON.parse(fs.readFileSync(path.join(extensionPath, nlsFile), 'utf8'));
  } catch {
    // pt-br bundle missing → fall back to the English base so labels still resolve.
    nls = JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.nls.json'), 'utf8'));
  }
  const base = JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.nls.json'), 'utf8'));

  const cfg = pkg?.contributes?.configuration;
  const props: Record<string, any> = Array.isArray(cfg)
    ? Object.assign({}, ...cfg.map((c: any) => c.properties))
    : (cfg?.properties ?? {});

  // %key% → resolved string (current language, English fallback, then the raw key).
  const nl = (s: unknown): string => {
    if (typeof s !== 'string') return '';
    const m = /^%(.+)%$/.exec(s);
    if (!m) return s;
    return nls[m[1]] ?? base[m[1]] ?? s;
  };

  // Humanise an enum value when the manifest gives no enumDescriptions.
  const humanize = (v: string): string =>
    v === '' ? (lang() === 'en' ? '(auto)' : '(automático)') : v.charAt(0).toUpperCase() + v.slice(1);

  const fieldFor = (fullKey: string): Field | undefined => {
    const def = props[fullKey];
    if (!def) return undefined;
    const short = fullKey.replace(/^tootega\./, '');
    const description = nl(def.description);
    // A readable label: short key → Title Case words (contextGuard.threshold → "Context guard: threshold").
    const label = short
      .split('.')
      .map((part) =>
        part
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/^./, (c) => c.toUpperCase()),
      )
      .join(': ');

    let type: FieldType;
    if (def.enum) type = 'enum';
    else if (def.type === 'boolean') type = 'boolean';
    else if (def.type === 'number') type = 'number';
    else if (def.editPresentation === 'multilineText') type = 'multiline';
    else type = 'string';

    const enumLabels: string[] | undefined = def.enum
      ? (def.enum as string[]).map((v: string, i: number) => {
          const d = Array.isArray(def.enumDescriptions) ? nl(def.enumDescriptions[i]) : '';
          return d ? `${v === '' ? '(auto)' : v} — ${d}` : humanize(v);
        })
      : undefined;

    return {
      key: fullKey,
      short,
      type,
      label,
      description,
      // The system prompt's published default describes Windows; elsewhere show the template
      // that is really used (platformTemplate), so "reset" and the editor agree with the agent.
      default: fullKey === 'tootega.systemPrompt.text' && typeof def.default === 'string'
        ? platformTemplate(def.default, def.default)
        : def.default,
      enum: def.enum,
      enumLabels,
      min: typeof def.minimum === 'number' ? def.minimum : undefined,
      max: typeof def.maximum === 'number' ? def.maximum : undefined,
    };
  };

  const fields: Field[] = [];
  const assigned = new Set<string>();
  const sections: Section[] = [];

  for (const s of SECTIONS) {
    const list: string[] = [];
    for (const shortKey of s.keys) {
      if (shortKey === 'language' && inTootegaIde()) {
        assigned.add('tootega.language'); // chosen once, for the whole IDE
        continue;
      }
      const f = fieldFor('tootega.' + shortKey);
      if (f) {
        fields.push(f);
        list.push(f.key);
        assigned.add(f.key);
      }
    }
    if (s.id !== 'advanced' && list.length === 0) continue;
    const txt = SECTION_TEXT[s.id][lang()];
    sections.push({ id: s.id, icon: s.icon, title: txt[0], subtitle: txt[1], keys: list });
  }

  // Any manifest setting not placed above → append to Advanced so nothing is lost.
  const adv = sections.find((s) => s.id === 'advanced')!;
  for (const fullKey of Object.keys(props)) {
    if (assigned.has(fullKey)) continue;
    const f = fieldFor(fullKey);
    if (!f) continue;
    fields.push(f);
    adv.keys.push(f.key);
  }

  return { sections, fields };
}

export class SettingsPanel {
  private static current: SettingsPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri): void {
    if (SettingsPanel.current) {
      SettingsPanel.current.panel.reveal();
      return;
    }
    SettingsPanel.current = new SettingsPanel(extensionUri);
  }

  private constructor(private readonly extensionUri: vscode.Uri) {
    const media = vscode.Uri.joinPath(extensionUri, 'media', 'settings');
    this.panel = vscode.window.createWebviewPanel(
      'tootega.cockpit.settings',
      { en: 'Cockpit — Settings', pt: 'Cockpit — Configurações', es: 'Cockpit — Configuración' }[lang()],
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.png');
    this.panel.webview.html = this.html(media);
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((m) => {
        void this.receive(m);
      }),
      // Reflect external changes (e.g. edited in settings.json or another window) live.
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('tootega')) void this.pushValues('external');
      }),
    );
    this.panel.onDidDispose(() => this.dispose());
  }

  private cfg() {
    return vscode.workspace.getConfiguration('tootega');
  }

  private catalog() {
    return buildCatalog(this.extensionUri.fsPath);
  }

  /** Current value of every field (defaults applied by getConfiguration). */
  private values(): Record<string, unknown> {
    const { fields } = this.catalog();
    const cfg = this.cfg();
    const out: Record<string, unknown> = {};
    for (const f of fields) out[f.key] = cfg.get(f.short);
    const sp = 'tootega.systemPrompt.text';
    const published = cfg.inspect<string>('systemPrompt.text')?.defaultValue;
    if (typeof out[sp] === 'string') out[sp] = platformTemplate(out[sp] as string, published);
    return out;
  }

  private async pushValues(reason: string): Promise<void> {
    await this.panel.webview.postMessage({ type: 'values', reason, values: this.values() });
  }

  private async receive(m: any): Promise<void> {
    if (!m || typeof m.type !== 'string') return;
    if (m.type === 'ready') {
      const { sections, fields } = this.catalog();
      await this.panel.webview.postMessage({
        type: 'init',
        lang: lang(),
        sections,
        fields,
        values: this.values(),
      });
      return;
    }
    if (m.type === 'set') {
      // Persist a single field to the chosen target (user = Global, workspace = Workspace).
      const target =
        m.scope === 'workspace'
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      const short = String(m.key).replace(/^tootega\./, '');
      try {
        await this.cfg().update(short, m.value, target);
      } catch (e: any) {
        void vscode.window.showErrorMessage(
          'Cockpit: ' + (e?.message ? e.message : String(e)),
        );
      }
      return;
    }
    if (m.type === 'reset') {
      const short = String(m.key).replace(/^tootega\./, '');
      const target =
        m.scope === 'workspace'
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      await this.cfg().update(short, undefined, target);
      await this.pushValues('reset');
      return;
    }
    if (m.type === 'pickFile') {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: false });
      if (picked && picked[0])
        await this.panel.webview.postMessage({
          type: 'filePicked',
          key: m.key,
          path: picked[0].fsPath,
        });
      return;
    }
  }

  private html(media: vscode.Uri): string {
    const w = this.panel.webview;
    const nonce = makeNonce();
    const uri = (name: string) => w.asWebviewUri(vscode.Uri.joinPath(media, name));
    return `<!DOCTYPE html>
<html lang="${lang() === 'pt' ? 'pt-BR' : lang()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}'; img-src ${w.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('settings.css')}">
<title>Cockpit</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('settings.js')}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    SettingsPanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
    this.panel.dispose();
  }
}

function makeNonce(): string {
  let t = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));
  return t;
}
