// Webview provider: the bridge between the CLI (engine) and the React UI.
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { CliProcessManager } from '../cli/CliProcessManager';
import {
  availableEngines,
  currentEngine,
  engineCaps,
  engineLabel,
  enginePath,
  tootegaEnabled,
  tootegaServer,
  bindEngineState,
  bridgedTranscriptDir,
  defaultEngine,
  engineName,
  isBridged,
  rememberEngine,
  toEngineId,
  BRIDGED,
  SPECS,
} from '../cli/Engine';
import type { BridgedEngine, EngineId } from '../cli/Engine';
import { bridgeQuery, type BridgeModel, type BridgeQuestion } from '../cli/BridgeQuery';
import { loadTootegaTranscript } from '../cli/TootegaTranscript';
import { CacheKeeper } from '../cli/CacheKeeper';
import {
  discoverModels,
  resolveCreds,
  pickerIds,
  ONE_M,
  type DiscoveredModel,
} from '../cli/ModelDiscovery';
import { ensurePricing, type PricingMap } from '../cli/ModelPricing';
import {
  listSessions,
  loadTranscript,
  deleteSession,
  deleteAllSessions,
  truncateTranscriptAt,
  latestSession,
  encodeCwd,
} from '../session/SessionStore';
import { resolveMinEffort, EFFORT_RANK } from '../session/RepoDirectives';
import { VoiceSession } from '../cli/VoiceStream';
import { workspaceTerms } from '../cli/WorkspaceTerms';
import { AudioCapture } from '../cli/AudioCapture';
import { Speller } from '../spell/Speller';
import { correctText } from '../cli/TextCorrector';
import {
  loadDictionary,
  saveDictionary,
  buildKeyterms,
  applyReplacements,
  correctorHints,
  resolveAccountKey,
  resetAccountKey,
  type VoiceDict,
} from '../cli/VoiceDictionary';
import { setInternalModel } from '../cli/AiClient';
import { listPlugins, pluginAction } from '../cli/PluginManager';
import { locateSession, liveSessions } from '../cli/SessionRegistry';
import { fetchMcpList, mergeMcpStatus } from '../cli/McpStatus';
import { readClipboardFiles } from '../cli/ClipboardFiles';
import { resolveDroppedFiles } from '../cli/DroppedFiles';
import { ExternalDropCatcher } from './ExternalDropCatcher';
import { readClaudeDefaults, oneMContextDisabled } from '../cli/ClaudeSettings';
import { computeLocalUsage } from '../session/UsageAggregator';
import { computeDailyTokens } from '../stats/DailyTokens';
import { registerModelContext, setOneMContextDisabled } from '../stats/StatsAggregator';
import { readUsageCache } from '../cli/StatuslineCache';
import { taskTimingsScoped, recordTaskTiming } from '../stats/TaskTimings';
import { fetchAuthStatus } from '../cli/AuthStatus';
import { isEnabled as usageTrackingEnabled, enableUsageTracking } from '../cli/StatuslineInstaller';
import { fetchAccountUsage, usageDiagnostics } from '../cli/UsageApi';
import { OtelReceiver } from '../cli/OtelReceiver';
import { CredentialsStore } from '../secrets/CredentialsStore';
import { buildSystemPrompt } from '../cli/SystemPromptTemplate';
import type { LimitWindow, HostToWebview, WebviewToHost, TabInfo, UsageBucket, ScopedBucket, VoiceReplacement, ModelMeta, SkillOverride, MentionItem } from '../../shared/protocol';
import { Session, type SessionHooks } from '../session/Session';
import { LastChoice, type Choice } from '../session/LastChoice';
import { BgTerminals } from './BgTerminals';
import { inspectInstructions, migrateInstructions } from './InstructionMigration';
import { inspectSkills, skillFixPrompt } from './SkillValidation';
import { resolveLocale, say } from '../i18n/host';
import { researchCommands } from '../cli/SlashCommandResearch';
import { getLatestCliVersion, CLAUDE_PKG } from '../cli/CliVersion';
import { log, dlog } from '../util/logger';

// NO curated model list. The CLI has no `models` subcommand (checked on 2.1.220: `--model`
// just takes an id/alias and validates at spawn), so the account's real catalogue comes from
// /v1/models — id, display_name, max_input_tokens and created_at are enough to build the whole
// picker. 'default' (no flag) is the only entry the extension itself contributes.
// A model whose window is 1M is offered as `<id>[1m]` — see `pickerIds` in ModelDiscovery.
const EFFORT_OPTIONS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSION_MODES = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];

// A statusline cache older than this isn't trustworthy as the "real" % (it misleads).
const USAGE_CACHE_MAX_AGE_MS = 6 * 3600_000; // 6h

// Per-session preferences persisted in globalState (tab override).
interface SessionPrefs {
  model?: string;
  effort?: string;
  permission?: string;
}

// --- Render watchdog ---
// DESATIVADO (2026-06-29): suspeito de causar tempestade de recreate de painel
// (dispose+create native webview + replayTab of a huge timeline in a burst) that
// preceded a native extension-host crash (0xC0000005). Kept in the code for
// evaluation — re-enable by flipping this flag to true. The manual reload button
// (reloadActivePanel) segue funcionando independente disto.
const WATCHDOG_ENABLED = false;
const HEARTBEAT_DEAD_MS = 30_000; // no beat for this long = render presumed dead
const WATCHDOG_TICK_MS = 10_000; // how often the visible surfaces are checked
const RELOAD_COOLDOWN_MS = 60_000; // doesn't reload the same surface before this
const RELOAD_MAX_TRIES = 2; // attempts before giving up (avoids a reload loop)
const HUB_SURFACE = '__hub__'; // key of the hub surface in the beat map
const API_KEY_SECRET = 'cockpit.apiKey'; // chave da API key no SecretStorage (keychain do SO)

export class ChatViewProvider implements vscode.WebviewViewProvider {
  // The Cockpit lives as an editor tab (WebviewPanel) + a hub in the Activity Bar
  // (WebviewView). `surfaces` guarda os webviews ativos (broadcast) — o estado
  // lives in the host and is replicated to every surface.
  // Each context (session) opens as its own WebviewPanel in the editor.
  private panels = new Map<string, vscode.WebviewPanel>();
  private webviewSession = new Map<vscode.Webview, string>();
  private hubView?: vscode.WebviewView;

  // Render watchdog: the webview process (renderer) can die (VSCode GPU
  // bug) — the screen goes blank but the host stays alive (stream/stats/timeline
  // keep going). Every surface sends a periodic beat; when a VISIBLE one stops
  // beating past the limit, the HTML is force-reloaded. It NEVER touches the CLI/context.
  private lastBeat = new Map<string, number>(); // surfaceKey -> epoch ms of the last beat
  private reloadGuard = new Map<string, { at: number; count: number }>(); // cooldown/cap per surface
  private justRecreated = new Set<string>(); // tabIds recreated by the watchdog: forced replay on init
  private watchdog?: ReturnType<typeof setInterval>;
  private watchdogDisabledLogged = false; // logs only once that the watchdog is off
  private windowStateSub?: vscode.Disposable; // window focus (re-arms the beat on return)

  // Tabs: each one is a Session (CLI runtime + stats + streaming) in parallel.
  private sessions = new Map<string, Session>();
  // Background commands' live output, one terminal per task in the Terminal panel.
  private bgTerminals = new BgTerminals();
  // Cache keep-alive: renews the ticked contexts in the background (even closed ones).
  private cacheKeeper = new CacheKeeper({
    claudePath: () => this.claudePath('claude'),
    pingOpen: (id) => this.pingOpenSession(id),
  });
  private tabMeta = new Map<string, { title: string; status: 'idle' | 'busy' | 'error' }>();
  // Draft/dictation mirrored per tab (loss prevention): it lives in the HOST, which survives
  // the renderer's death (blank screen). Re-injected into the webview on (re)mount.
  private draftByTab = new Map<string, string>();
  // A request the host wrote for a tab it has just opened (fixing the skills). It is handed to
  // the tab's own panel when that panel mounts, which sends it as a typed prompt.
  private pendingPrompt = new Map<string, string>();
  /** The name another extension gave the conversation of a tab (sendPrompt). */
  private contextOfTab = new Map<string, string>();
  /** Tabs opened by sendPrompt: what is picked in them is theirs, never the user's last choice. */
  private requestedTabs = new Set<string>();
  private readonly lastChoice: LastChoice;
  private tabOrder: string[] = [];
  private activeTab = '';
  // Last session whose panel the user closed (for "reopen closed").
  private lastClosed?: { tabId: string; sessionId?: string };
  private termListener?: vscode.Disposable;
  private dropCatcher?: ExternalDropCatcher;
  private tabSeq = 0;

  // Session overrides (in memory — they don't change the user's global settings).
  private modelOverride?: string;
  private effortOverride?: string;
  private permissionOverride?: string;
  // Tabs handed over to an interactive Remote Control session: terminal + the poll that keeps
  // the timeline following the transcript that session writes.
  private remoteTerms = new Map<string, vscode.Terminal>();
  private remoteWatch = new Map<string, NodeJS.Timeout>();
  // What is KNOWN about each handover (see `watchRemote`) — never an assumption.
  private remotePhase = new Map<string, 'connecting' | 'active' | 'failed' | 'cloud' | 'offline'>();
  // Baseline of the active tab's dropdowns before the user touched them. If, after
  // touching them, they create a NEW context (instead of sending a prompt), the choice was
  // for the new context: the new one is born with the chosen values and the previous tab
  // returns to this baseline. Sending a prompt confirms the choice in the current tab and
  // clears the baseline (the usual behavior). Key = the tab that was being edited.
  private comboBaseline?: {
    tab: string;
    model?: string;
    effort?: string;
    permission?: string;
  };
  private statusBar?: vscode.StatusBarItem;
  // Reload button in the status bar: always visible while a Cockpit panel is
  // open. It recovers the gray/dead webview (same action as the watchdog) — it runs in the
  // host, so it is independent of the renderer and of the editor action settings.
  private reloadBar?: vscode.StatusBarItem;
  // Models discovered live (/v1/models + the init's active model). The picker is built
  // entirely from this map — see the header comment on why there is no curated list.
  private discoveredModels = new Map<string, DiscoveredModel>();
  private discoveryTried = false;
  // true once /v1/models returned a real model set (this run OR the cached last result).
  private discoveryComplete = false;
  // Price per model (from the pricing docs; cached once a day). Empty until loaded.
  private pricing: PricingMap = {};
  private pricingTried = false;

  // Defaults do Claude Code (effort do settings; model do settings ou init cacheado).
  private defaults: { model?: string; effort?: string } = {};
  private observedDefaultModel?: string;
  // model/effort/permission changed and the session hasn't restarted yet (warns in the UI).
  private pendingRestart = false;
  // Active voice dictation session (one at a time; there is only one mic).
  private voice?: VoiceSession;
  private voiceCapture?: AudioCapture;
  private voiceDict: VoiceDict = { terms: [], replacements: [] }; // active dictation dictionary

  // Spell-checker (hunspell-asm in the host). Lazy: instantiated on first use.
  private speller?: Speller;

  // TOTP-protected credential vault (SecretStorage). Absent when the host doesn't
  // forneceu o SecretStorage (ex.: testes).
  private creds?: CredentialsStore;

  // SecretStorage do host (keychain do SO). Guarda a API key de descoberta de
  // models encrypted — never in plain text in the settings. Absent in tests.
  private readonly secrets?: vscode.SecretStorage;

  // The extension's own globalStorage directory.
  private readonly globalStorageDir?: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly memory: vscode.Memento,
    statusBar?: vscode.StatusBarItem,
    secrets?: vscode.SecretStorage,
    globalStorageUri?: vscode.Uri,
  ) {
    this.globalStorageDir = globalStorageUri?.fsPath;
    this.secrets = secrets;
    this.lastChoice = new LastChoice(this.memory);
    if (secrets) this.creds = new CredentialsStore(secrets);
    this.defaults = readClaudeDefaults();
    bindEngineState(this.memory, () => this.sessions.get(this.activeTab)?.engine());
    for (const e of BRIDGED) this.bridgedModels.set(e, this.memory.get<BridgeModel[]>(`${e}Models`, []));
    this.registerBridgedContexts();
    setOneMContextDisabled(oneMContextDisabled(this.workspaceCwd()));
    this.observedDefaultModel = this.memory.get<string>('defaultModel');
    this.restoreDiscovery();
    this.statusBar = statusBar;
    this.updateStatusBar(false);
    // Reload button (status bar, right). Hidden until a context is opened.
    this.reloadBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this.reloadBar.text = '$(refresh)';
    this.reloadBar.tooltip = vscode.l10n.t('Reload Cockpit view (fix gray/blank panel)');
    this.reloadBar.command = 'tootega.reloadView';
    this.updateReloadBar();
    setInternalModel(this.cfg().get<string>('internalModel', '')); // model of the internal calls
    // The voice dictionary is keyed by the Claude account, whatever agent the tabs run on.
    void resolveAccountKey(this.claudePath('claude'));
    // Closing the Remote Control terminal ends the remote session: the tab goes back to being
    // driven from the Cockpit.
    // A file dropped from the OS on a Cockpit panel without Shift never reaches the webview:
    // VS Code opens it in the panel's group instead. That open is caught and turned back into
    // a path in the panel's prompt — see ExternalDropCatcher for how it is recognised.
    this.dropCatcher = new ExternalDropCatcher(
      'tootega.cockpit.editor',
      (column, tab) => this.panelInColumn(column, tab.label),
      (tabId, paths) => this.deliverDroppedPaths(tabId, paths),
      log,
    );
    this.termListener = vscode.window.onDidCloseTerminal((t) => {
      for (const [tabId, term] of this.remoteTerms) {
        if (term === t) this.endRemoteControl(tabId);
      }
    });
    // Automatic keep-alive ping is OFF: any refresh via --resume writes
    // a real turn into the .jsonl (pollutes the conversation, spends tokens and reaches the agent).
    // O medidor de vida do cache no painel continua (independe do keeper).
    void this.cacheKeeper; // kept for a future clean reimplementation (without polluting the transcript)
    // OTEL telemetry (opt-in, default OFF): starts the local receiver that collects LOC/
    // sessions/commits from the CLI. When enabled, it injects the export env before the first spawn.
    if (this.cfg().get<boolean>('otel.enabled', false)) {
      try {
        this.otel.start();
      } catch (e) {
        log(`[otel] start falhou: ${String(e)}`);
      }
    }
  }

  // Local OTLP receiver (opt-in). Always instantiated; it only listens when enabled.
  private readonly otel = new OtelReceiver();

  /** Shuts down background resources (called in the extension's deactivate). */
  dispose(): void {
    // Every engine process dies with the extension host.
    //
    // On Windows a child does NOT die with its parent, so each reload of the
    // host left the previous engines running — seven agent.exe at once, on a
    // machine where each one is a live conversation.
    for (const s of this.sessions.values()) s.stop();
    this.bgTerminals.dispose();
    this.cacheKeeper.stop();
    this.otel.stop();
    if (this.watchdog) clearInterval(this.watchdog);
    this.windowStateSub?.dispose();
    this.reloadBar?.dispose();
    this.termListener?.dispose();
    this.dropCatcher?.dispose();
    for (const poll of this.remoteWatch.values()) clearInterval(poll);
    this.remoteWatch.clear();
    this.remoteTerms.clear();
    this.remotePhase.clear();
    this.diffProviderReg?.dispose();
  }

  /** Shows the reload button while at least one Cockpit panel is open. */
  private updateReloadBar(): void {
    if (!this.reloadBar) return;
    if (this.panels.size > 0) this.reloadBar.show();
    else this.reloadBar.hide();
  }

  /**
   * Keep-alive of a context that is OPEN in a tab: it pings through the session's live
   * CLI (no parallel --resume, which would conflict). 'busy' = a turn in progress already
   * keeps it warm; 'pinged' = ping sent; 'none' = there is no open session (the
   * keeper then uses the ephemeral spawn for a closed context).
   */
  private pingOpenSession(sessionId: string): 'busy' | 'pinged' | 'none' {
    for (const s of this.sessions.values()) {
      if (s.sessionId === sessionId || s.resumeId === sessionId) {
        if (s.busy) return 'busy';
        return s.keepAlivePing() ? 'pinged' : 'busy';
      }
    }
    return 'none';
  }

  // ---- Tabs / parallel sessions ----

  /** The active tab's session (creates the first tab when there is none yet). */
  private active(): Session {
    if (!this.activeTab || !this.sessions.has(this.activeTab)) this.createTab();
    return this.sessions.get(this.activeTab)!;
  }

  private hooksFor(tabId: string): SessionHooks {
    return {
      emit: (msg) => this.post(msg, tabId),
      onBusy: (busy) => {
        this.setTabStatus(tabId, busy ? 'busy' : 'idle');
        // Turn finished on the local engine: repaint from the transcript the
        // agent just wrote. It is the source of truth, and it costs a file
        // read once per turn.
        //
        // The live stream can miss — a webview hidden during a long prefill is
        // destroyed by VSCode, and every message sent to it in the meantime is
        // dropped. That is how a finished turn ended up showing the tool card
        // and not the answer.
        if (!busy && this.sessions.get(tabId)?.engine() === 'tootega') {
          this.replayTab(tabId, true);
        }
      },
      onResult: () => {
        this.notifyComplete(tabId);
        void this.refreshUsage(); // fetches fresh usage at the end of each interaction (no persisted cache)
        this.sendSessions(); // the new/updated session is already on disk — reflected in the context list
      },
      onInteraction: () => {
        // Ensures the context is visible (creates/focuses its panel) for the permission/question.
        this.openSessionPanel(tabId);
      },
      onInit: (model, cmds) => this.onSessionInit(model, cmds, tabId),
      onAuthRequired: () => this.post({ kind: 'authRequired' }, tabId),
      onTurnError: (info) => {
        const message =
          info.kind === 'aborted'
            ? vscode.l10n.t(
                '{0} exited unexpectedly (code {1}) before finishing the turn. Send again to continue.',
                engineLabel(this.sessions.get(tabId)?.engine() ?? 'claude'),
                String(info.code ?? '?'),
              )
            : info.kind === 'transient'
              ? vscode.l10n.t('Connection was unstable — the turn may be incomplete. Send again if needed.{0}', info.text ? ` (${info.text})` : '')
              : vscode.l10n.t('The turn ended with an error.{0}', info.text ? ` ${info.text}` : '');
        this.post({ kind: 'error', message }, tabId);
        this.updateStatusBar(this.anyBusy());
      },
      fileText: (tool, input) => this.currentFileText(tool, input),
      bgOutput: this.bgTerminals,
      onToolUse: (tool, input) => this.autoSaveForTool(tool, input),
      savePlan: (plan) => this.savePlanFile(plan),
      claudePath: (engine) => this.claudePath(engine),
      cwd: () => this.workspaceCwd(),
      // Every tab is pinned at creation (createTab): this only answers a session without a pin.
      engine: () => defaultEngine(),
      engineServer: () => tootegaServer(),
      bridge: (engine) => ({ bridgePath: this.bridgePath(engine), transcriptDir: this.engineDir(engine) }),
      settings: () => ({
        model: this.cfg().get<string>('model', '') || 'default',
        effort: this.cfg().get<string>('effort', 'default') || 'default',
        permission: this.cfg().get<string>('permissionMode', 'default') || 'default',
        allowAgents: this.cfg().get<boolean>('allowAgents', false),
        enableTodoTools: this.cfg().get<boolean>('enableTodoTools', false),
        bridged: Object.fromEntries(
          BRIDGED.map((e) => [
            e,
            {
              model: this.cfg().get<string>(SPECS[e].modelKey, '') || 'default',
              effort: this.cfg().get<string>(SPECS[e].effortKey, 'default') || 'default',
            },
          ]),
        ),
      }),
      askLanguage: () => this.askLanguageCode(),
      extraSystemPrompt: () => this.extraSystemPrompt(),
      quietPrompt: () => this.quietPrompt(),
      // Read on every measurement, so a change in the settings applies to running tabs.
      contextGuard: () => ({
        enabled: this.cfg().get<boolean>('contextGuard.enabled', true),
        threshold: (this.cfg().get<number>('contextGuard.threshold', 80) ?? 80) / 100,
      }),
    };
  }

  /**
   * Texto do usuário para o system prompt (settings), já expandido contra a máquina real.
   * Desligado ou vazio = nada é injetado. A expansão remove as linhas que falam de um
   * shell/pasta que não existe aqui — uma tabela citando WSL numa máquina sem WSL
   * induziria o agente ao erro.
   */
  private extraSystemPrompt(): string | undefined {
    if (!this.cfg().get<boolean>('systemPrompt.enabled', false)) return undefined;
    const text = this.cfg().get<string>('systemPrompt.text', '');
    const published = this.cfg().inspect<string>('systemPrompt.text')?.defaultValue;
    return buildSystemPrompt(text, this.workspaceCwd(), published);
  }

  /**
   * Diretiva "quiet": manda o agente parar de narrar a execução e de fechar com
   * relatório/sumário. Campo próprio, independente de `systemPrompt.enabled` — vazio é a
   * única condição de desligamento, e é o que a caixa vazia significa.
   */
  private quietPrompt(): string | undefined {
    const text = this.cfg().get<string>('systemPrompt.quiet', '');
    return text.trim() || undefined;
  }

  /** Creates a new tab and its Session; returns the id. It becomes the active tab. */
  private createTab(): string {
    const id = `t${++this.tabSeq}`;
    const s = new Session(this.hooksFor(id));
    // Pinned from birth: a pick in one tab must never move another one's agent.
    s.engineOverride = defaultEngine();
    this.applyLastChoice(s);
    this.applyAccountLimits(s);
    this.applySkillOverrides(s);
    this.sessions.set(id, s);
    this.tabMeta.set(id, { title: '', status: 'idle' });
    this.tabOrder.push(id);
    this.activeTab = id;
    return id;
  }

  private setActive(tabId: string): void {
    if (!this.sessions.has(tabId)) return;
    this.activeTab = tabId;
    this.postTabs();
    this.reportEngineIfChanged();
    // Combos (model/effort/permission) e stats refletem a aba ativa.
    this.sendConfig();
    this.post({ kind: 'stats', stats: this.sessions.get(tabId)!.snapshot() }, tabId);
    this.sessions.get(tabId)!.sendTimeline(); // timeline/compactions of the active tab
    this.replayTab(tabId); // guarantees the history on every surface
  }

  // Captures the baseline of `tab`'s dropdowns (once per edit). Called before
  // applying any dropdown change, so it can be reverted if the user chooses to
  // levar a escolha a um novo contexto.
  private snapComboBaseline(tab: string): void {
    const s = this.sessions.get(tab);
    if (!s || this.comboBaseline?.tab === tab) return;
    this.comboBaseline = {
      tab,
      model: s.modelOverride,
      effort: s.effortOverride,
      permission: s.permissionOverride,
    };
  }

  /** Starts a tab on what the user picked last for its agent; what was never picked follows the settings. */
  private applyLastChoice(s: Session): void {
    const last = this.lastChoice.of(s.engine());
    s.modelOverride = last.model;
    s.effortOverride = last.effort;
    s.permissionOverride = last.permission;
  }

  /** A conversation another extension asked for, also when it was reopened from the list. */
  private isRequested(tabId: string): boolean {
    if (this.requestedTabs.has(tabId) || this.contextOfTab.has(tabId)) return true;
    const s = this.sessions.get(tabId);
    const id = s?.sessionId ?? s?.resumeId;
    return !!id && Object.values(this.promptContexts()).includes(id);
  }

  /** A pick in the panel: the next conversation starts on it. */
  private keepChoice(tabId: string, picked: Choice): void {
    const s = this.sessions.get(tabId);
    if (s && !this.isRequested(tabId)) this.lastChoice.keep(s.engine(), picked);
  }

  /**
   * Creates an empty conversation and opens its panel, on the last choice of the user.
   * `requested`: another extension opens it, and nothing the user picked may move.
   */
  private openNewTab(engine?: EngineId, column?: vscode.ViewColumn, requested = false): void {
    const prevTab = this.activeTab;
    const prev = this.sessions.get(prevTab);
    // The agent of the active tab goes on, unless another extension opened that one.
    const next = engine ?? (prev && !this.isRequested(prevTab) ? prev.engine() : undefined);
    // If the dropdowns were edited over the active tab, the choice was for the new
    // context: the previous tab is reverted to the baseline (it isn't mutated unduly).
    if (!requested && prev && this.comboBaseline?.tab === prevTab) {
      prev.modelOverride = this.comboBaseline.model;
      prev.effortOverride = this.comboBaseline.effort;
      prev.permissionOverride = this.comboBaseline.permission;
      this.saveSessionModel(prev);
      this.pendingRestart = false; // the previous tab is back to the original: no pending restart
    }
    if (!requested) this.comboBaseline = undefined;

    const id = this.createTab();
    if (requested) this.requestedTabs.add(id);
    if (next) this.pinEngine(this.sessions.get(id)!, next);
    this.openSessionPanel(id, column);
    this.post({ kind: 'history', items: [] }, id);
    this.reportEngineIfChanged();
  }

  private closeTab(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s) return;
    s.stop();
    const p = this.panels.get(tabId);
    if (p) {
      try {
        p.dispose();
      } catch {
        /* noop */
      }
    }
    this.sessions.delete(tabId);
    this.contextOfTab.delete(tabId);
    this.requestedTabs.delete(tabId);
    this.tabMeta.delete(tabId);
    this.tabOrder = this.tabOrder.filter((x) => x !== tabId);
    if (this.activeTab === tabId) this.activeTab = this.tabOrder[this.tabOrder.length - 1] ?? '';
    this.postTabs();
  }

  private setTabStatus(tabId: string, status: 'idle' | 'busy' | 'error'): void {
    const m = this.tabMeta.get(tabId);
    if (m && m.status !== status) {
      m.status = status;
      this.postTabs();
    }
    this.updateStatusBar(this.anyBusy());
  }

  private setTabTitle(tabId: string, title: string): void {
    const m = this.tabMeta.get(tabId);
    if (m) {
      m.title = title;
      const p = this.panels.get(tabId);
      if (p) p.title = title || 'Tootega Cockpit';
      this.postTabs();
    }
  }

  private anyBusy(): boolean {
    for (const s of this.sessions.values()) if (s.busy) return true;
    return false;
  }

  private postTabs(): void {
    const tabs: TabInfo[] = this.tabOrder.map((id) => {
      const s = this.sessions.get(id);
      return {
        id,
        title: this.tabMeta.get(id)?.title || '',
        status: this.tabMeta.get(id)?.status || 'idle',
        sessionId: s?.sessionId ?? s?.resumeId,
        engine: s?.engine(),
      };
    });
    this.post({ kind: 'tabs', tabs, activeTab: this.activeTab });
  }

  /** Global side of a session's init: model discovery + default cache. */
  private onSessionInit(model?: string, slashCommands?: string[], tabId?: string): void {
    if (tabId) this.keepContext(tabId);
    if (tabId && isBridged(this.sessions.get(tabId)?.engine())) {
      this.onBridgedInit(tabId, model);
      return;
    }
    void this.researchSlash(slashCommands);
    // Re-reads ~/.claude/settings.json: `model`/`effortLevel` can change outside VS Code (the
    // CLI's own /config), and reading it only in the constructor made *Default (…)* show a
    // stale value until the window was reloaded. A session init is exactly when it matters —
    // the CLI has just resolved its default from that very file.
    this.defaults = readClaudeDefaults();
    // Same reasoning for the 1M switch: it lives in the environment / the settings `env` block
    // and decides where the CLI auto-compacts, so the meter's ceiling is re-read here too.
    setOneMContextDisabled(oneMContextDisabled(this.workspaceCwd()));
    this.refreshContextLimits();
    const s = tabId ? this.sessions.get(tabId) : undefined;
    // REAL model resolved by the CLI: the timing scope may have changed
    // ('default' -> real id). Recalibrates the gauge with the new scope's averages.
    if (tabId) {
      this.postTaskTimings(tabId);
      // the sessionId now exists: persists the override (when there is one) of this new session.
      if (s) this.saveSessionModel(s);
    }
    if (typeof model === 'string' && model) {
      // The init reports the id the CLI resolved, possibly with the [1m] suffix; the
      // catalogue is keyed by the bare id (as /v1/models returns it).
      const baseId = model.replace(/\[1m\]/i, '');
      if (!this.discoveredModels.has(baseId)) {
        // Seen live but not (yet) in the catalogue: registers it with no metadata, so a model
        // the account has before /v1/models answers is still selectable.
        this.discoveredModels.set(baseId, { id: baseId });
        this.sendConfig();
      }
      const settingsModel = this.cfg().get<string>('model', '') || 'default';
      // Only a session that ran WITHOUT a per-tab model override reveals the engine's real
      // default. A tab pinned to a concrete model (e.g. Opus 4.8 1M) reports that pinned id at
      // init — caching it as "default" is wrong and made "Default (…)" lie (it stuck on the
      // pinned model instead of the CLI's actual default, now Opus 5 on 2.1.219+).
      const overridden = !!s?.modelOverride && s.modelOverride !== 'default';
      if (
        settingsModel === 'default' &&
        !this.defaults.model &&
        !overridden &&
        this.observedDefaultModel !== model
      ) {
        this.observedDefaultModel = model;
        void this.memory.update('defaultModel', model);
        this.sendConfig();
      }
    }
    // A freshly started session already has a transcript on disk: refreshes the context grid.
    this.sendSessions();
  }

  /**
   * Init of a bridged tab. None of the Claude side applies: its models do not belong in Claude's
   * catalogue, and its commands need no AI research (skills carry their own description).
   */
  private onBridgedInit(tabId: string, model?: string): void {
    const s = this.sessions.get(tabId)!;
    const key = `${s.engine()}DefaultModel`;
    this.saveSessionModel(s);
    this.postTaskTimings(tabId);
    // The agent's own default (its config may name one): only a tab that picked none shows it.
    // An agent that does not say which model it runs reports its own id, which is no model.
    if (model && model !== s.engine() && s.model() === 'default' && this.memory.get(key) !== model) {
      void this.memory.update(key, model);
      this.sendConfig();
    }
    this.sendSessions();
  }

  /** The polled limits are the Claude account's; a bridged tab gets its own from its stream. */
  private applyAccountLimits(s: Session): void {
    if (!isBridged(s.engine()) && this.lastLimits) s.applyLimits(this.lastLimits, this.lastLimitsSource);
  }

  private lastLimits?: { fiveHour?: LimitWindow; sevenDay?: LimitWindow };
  private lastLimitsSource: 'real' | 'estimate' = 'estimate';
  // Origem detalhada p/ o modal Usage (api > statusline > estimate).
  private lastUsageSource: 'api' | 'statusline' | 'estimate' = 'estimate';
  private lastScoped?: ScopedBucket[];
  private usageStarted = false;

  /** Starts (once) the periodic computation of local usage (5h/7d). */
  private startUsageTimer(): void {
    if (this.usageStarted) return;
    this.usageStarted = true;
    void this.refreshUsage();
    setInterval(() => void this.refreshUsage(), 120_000);
  }

  private async refreshUsage(force = false): Promise<void> {
    const before = this.lastUsageSource;
    try {
      // 0) REAL account usage via the OAuth API (read-only, no token spend). It is the
      // mesma fonte do /usage do CLI — bate exatamente. Melhor fonte. Já resiliente:
      // retenta e reaproveita a última leitura boa antes de deixar cair na estimativa.
      const api = await fetchAccountUsage(force);
      if (api && (api.fiveHour || api.sevenDay)) {
        this.lastLimits = { fiveHour: api.fiveHour, sevenDay: api.sevenDay };
        this.lastScoped = api.weeklyScoped;
        this.lastLimitsSource = 'real';
        this.lastUsageSource = 'api';
      } else {
        // 1) Statusline cache (rate_limits). Only trusted when FRESH.
        const real = readUsageCache();
        const fresh = real != null && (real.ageMs == null || real.ageMs < USAGE_CACHE_MAX_AGE_MS);
        if (real && fresh && (real.fiveHour || real.sevenDay)) {
          this.lastLimits = { fiveHour: real.fiveHour, sevenDay: real.sevenDay };
          this.lastScoped = real.weeklyScoped;
          this.lastLimitsSource = 'real';
          this.lastUsageSource = 'statusline';
        } else {
          // 2) Fallback: local token usage (no %, only accumulated USD/tokens).
          const u = await computeLocalUsage(Date.now());
          this.lastLimits = {
            fiveHour: {
              usd: u.fiveHourUsd,
              tokens: u.fiveHourTokens,
              usedPct: undefined,
            },
            sevenDay: {
              usd: u.sevenDayUsd,
              tokens: u.sevenDayTokens,
              usedPct: undefined,
            },
          };
          this.lastScoped = undefined;
          this.lastLimitsSource = 'estimate';
          this.lastUsageSource = 'estimate';
        }
      }
      // Losing the real % is worth a line in the log — it is the difference between the panel
      // showing the account's actual percentage and showing a local USD estimate.
      if (before !== this.lastUsageSource) {
        const why = usageDiagnostics().lastError;
        log(`usage source: ${before} -> ${this.lastUsageSource}${why ? ` (${why})` : ''}`);
      }
      for (const [id, s] of this.sessions) {
        this.applyAccountLimits(s);
        this.post({ kind: 'stats', stats: s.snapshot() }, id);
      }
    } catch {
      /* ignora */
    }
  }

  private updateStatusBar(busy: boolean): void {
    if (!this.statusBar) return;
    this.statusBar.text = busy ? '$(loading~spin) Cockpit' : '$(sparkle) Cockpit';
    this.statusBar.tooltip = 'Tootega Cockpit';
    this.statusBar.command = 'tootega.open';
    this.statusBar.show();
  }

  /** Opens (or focuses) the active context as a WebviewPanel in the editor. */
  openInEditor(): void {
    const id = this.activeTab && this.sessions.has(this.activeTab) ? this.activeTab : this.createTab();
    this.openSessionPanel(id);
  }

  /** Opens (or focuses) a session's panel. Each context = one WebviewPanel. */
  private openSessionPanel(tabId: string, column = vscode.ViewColumn.Active): void {
    const existing = this.panels.get(tabId);
    if (existing) {
      try {
        existing.reveal();
        this.setActive(tabId);
        return;
      } catch {
        this.panels.delete(tabId);
        this.webviewSession.delete(existing.webview);
      }
    }
    const panel = vscode.window.createWebviewPanel(
      'tootega.cockpit.editor',
      this.tabMeta.get(tabId)?.title || 'Tootega Cockpit',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
      },
    );
    // Editor tabs don't mask the icon (raw render) -> colored version.
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon-color.svg');
    this.bindPanel(panel, tabId);
    this.setActive(tabId);
  }

  /** Binds a WebviewPanel to a specific session. */
  private bindPanel(panel: vscode.WebviewPanel, tabId: string): void {
    try {
      panel.webview.options = {
        enableScripts: true,
        localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
      };
      panel.webview.html = this.getHtml(panel.webview, 'chat', tabId);
    } catch {
      return;
    }
    this.panels.set(tabId, panel);
    this.webviewSession.set(panel.webview, tabId);
    this.updateReloadBar();
    const sub = panel.webview.onDidReceiveMessage((m: WebviewToHost) =>
      this.onWebviewMessage(m, panel.webview),
    );
    const vs = panel.onDidChangeViewState(() => {
      if (panel.active) this.setActive(tabId);
      // A dedicated context key for the refresh button in the title bar (more reliable than
      // activeWebviewPanelId for webview panels). True when THIS panel is active.
      void vscode.commands.executeCommand('setContext', 'tootega.cockpitActive', panel.active);
      // Shown again: timers were throttled while hidden — re-arms the clock so
      // the watchdog doesn't mistake the gap for a dead render.
      if (panel.visible) this.lastBeat.set(tabId, Date.now());
    });
    // A freshly created panel is born active: arm the context key right away.
    void vscode.commands.executeCommand('setContext', 'tootega.cockpitActive', true);
    this.lastBeat.set(tabId, Date.now()); // armed now: a freshly created panel hasn't beaten yet
    // Ref captured NOW: reading `panel.webview`/`panel.active` AFTER the dispose
    // throws "Webview is disposed" (assertNotDisposed getter) and aborts the rest of the
    // handler — vazando os listeners e os mapas de pulso. Captura evita o getter.
    const wv = panel.webview;
    panel.onDidDispose(() => {
      // A genuine close by the user (not a watchdog recreate): the map still
      // points to THIS panel. Stored for "reopen closed session".
      if (this.panels.get(tabId) === panel) {
        const s = this.sessions.get(tabId);
        this.lastClosed = { tabId, sessionId: s?.sessionId ?? s?.resumeId };
      }
      this.panels.delete(tabId);
      this.webviewSession.delete(wv);
      this.lastBeat.delete(tabId);
      this.reloadGuard.delete(tabId);
      this.updateReloadBar();
      // Doesn't read panel.active (the getter throws post-dispose): clears the context key directly.
      void vscode.commands.executeCommand('setContext', 'tootega.cockpitActive', false);
      sub.dispose();
      vs.dispose();
    });
  }

  /** Surface key for the watchdog: the panel's tabId, or HUB_SURFACE for the hub. */
  private surfaceKey(webview?: vscode.Webview): string | undefined {
    if (!webview) return undefined;
    const tab = this.webviewSession.get(webview);
    if (tab) return tab;
    if (webview === this.hubView?.webview) return HUB_SURFACE;
    return undefined;
  }

  /** Starts the periodic render checker (idempotent). */
  private startWatchdog(): void {
    if (!WATCHDOG_ENABLED) {
      if (!this.watchdogDisabledLogged) {
        this.watchdogDisabledLogged = true;
        log('Render watchdog DISABLED (usage evaluation) — no automatic webview reload');
      }
      return;
    }
    if (this.watchdog) return;
    this.watchdog = setInterval(() => this.checkSurfaces(), WATCHDOG_TICK_MS);
    // Window focus: Chromium FREEZES the renderer's timers when the VSCode window
    // goes to the background (background throttling) — the heartbeat stops even
    // with the panel "visible" and WITHOUT firing onDidChangeViewState. On regaining focus,
    // it re-arms the beat clock of every surface so the watchdog doesn't mistake
    // that gap for a dead render and close/reload the tab (and the Hub) unduly.
    this.windowStateSub ??= vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) this.rearmAllBeats();
    });
  }

  /** Re-arms the beat clock of every visible surface (now). */
  private rearmAllBeats(): void {
    const now = Date.now();
    for (const [tabId, panel] of this.panels) if (panel.visible) this.lastBeat.set(tabId, now);
    if (this.hubView?.visible) this.lastBeat.set(HUB_SURFACE, now);
    dlog('watchdog', 'janela reganhou foco — pulsos rearmados');
  }

  /** Sweeps VISIBLE surfaces; a hidden one is throttled/discarded, it doesn't count. */
  private checkSurfaces(): void {
    // Window in the background: the renderer's timers are frozen (this isn't a real
    // death). Nothing is reloaded — liveness is only evaluated with the window focused.
    if (!vscode.window.state.focused) {
      dlog('watchdog', 'tick skipped: window not focused');
      return;
    }
    const now = Date.now();
    for (const [tabId, panel] of this.panels) {
      if (panel.visible) this.maybeReload(tabId, panel.webview, now);
    }
    if (this.hubView?.visible) this.maybeReload(HUB_SURFACE, this.hubView.webview, now);
  }

  /**
   * Render presumed dead (beat stopped past the limit) → forces an HTML reload:
   * it remounts React, which re-sends 'init' and the host repaints via replayTab. The replay
   * cost (large timeline) is only paid HERE, in the recovery — never on the healthy path.
   * A cooldown + cap avoid a loop when the reload doesn't revive it (broken environment).
   */
  private maybeReload(key: string, webview: vscode.Webview, now: number): void {
    const beat = this.lastBeat.get(key);
    if (beat === undefined) {
      this.lastBeat.set(key, now); // first observation: arms the clock, doesn't act
      return;
    }
    const gap = now - beat;
    dlog('watchdog', `${key}: ${gap}ms since the last beat (limit ${HEARTBEAT_DEAD_MS}ms)`);
    if (gap < HEARTBEAT_DEAD_MS) return; // vivo
    const g = this.reloadGuard.get(key) ?? { at: 0, count: 0 };
    if (now - g.at < RELOAD_COOLDOWN_MS) {
      dlog('watchdog', `${key}: beat stopped (${gap}ms) but in cooldown — no reload`);
      return; // cooldown ativo
    }
    if (g.count >= RELOAD_MAX_TRIES) {
      dlog('watchdog', `${key}: beat stopped (${gap}ms) but hit the attempt cap — giving up`);
      return; // already tried too many times: gives up (no loop)
    }
    // Always logged (not only in debug): this is the ONLY place that restarts a webview.
    log(`Watchdog: beat of '${key}' stopped ${gap}ms ago (focus=${vscode.window.state.focused}) — reloading`);
    try {
      // A crashed renderer IGNORES a webview.html reassignment — only recreating the panel
      // respawns the process. The Hub is a WebviewView (owned by VSCode): only the html is left.
      if (key === HUB_SURFACE) {
        webview.html = this.getHtml(webview, 'hub');
      } else if (!this.recreatePanel(key)) {
        webview.html = this.getHtml(webview, 'chat', key); // fallback se recriar falhar
      }
    } catch {
      return;
    }
    this.reloadGuard.set(key, { at: now, count: g.count + 1 }); // after the recreate (survives the dispose)
    this.lastBeat.set(key, now); // grace window to remount and start beating again
    log(`Webview render dead (${key}) — recovered (try ${g.count + 1})`);
  }

  /**
   * Recreates a tab's WebviewPanel: dispose of the old one + a new createWebviewPanel,
   * keeping the SAME tabId/session (CLI and context untouched). The only path that
   * respawna um renderer morto. O painel novo manda 'init' → replayTab repinta.
   */
  private recreatePanel(tabId: string): boolean {
    const old = this.panels.get(tabId);
    if (!old) return false;
    const col = old.viewColumn ?? vscode.ViewColumn.Active;
    const title = this.tabMeta.get(tabId)?.title || 'Tootega Cockpit';
    // Unbinds before disposing: the old one's onDidDispose would erase the records
    // of the tabId that will belong to the new panel.
    this.panels.delete(tabId);
    this.webviewSession.delete(old.webview);
    try {
      old.dispose();
    } catch {
      /* already dead */
    }
    let panel: vscode.WebviewPanel;
    try {
      panel = vscode.window.createWebviewPanel('tootega.cockpit.editor', title, col, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
          vscode.Uri.joinPath(this.extensionUri, 'media'),
        ],
      });
    } catch {
      return false;
    }
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon-color.svg');
    this.justRecreated.add(tabId); // the new panel's init must force a replay even when busy
    log(`recreatePanel: painel da aba '${tabId}' recriado (renderer respawnado)`);
    this.bindPanel(panel, tabId);
    return true;
  }

  /**
   * Manual reload (refresh button in the tab's title bar): forces the same recovery
   * as the watchdog on the active tab, but IGNORING the cooldown/cap — it is an explicit
   * user request to resurrect a gray/blank panel (dead renderer). It runs in the host,
   * so it works even with the renderer stuck.
   */
  reloadActivePanel(): void {
    let tabId: string | undefined;
    for (const [id, p] of this.panels) {
      if (p.active) {
        tabId = id;
        break;
      }
    }
    tabId ??= this.activeTab;
    if (!tabId || !this.panels.has(tabId)) return;
    this.reloadGuard.delete(tabId); // clears the guard: user action, no cap
    try {
      if (!this.recreatePanel(tabId)) {
        const p = this.panels.get(tabId);
        if (p) p.webview.html = this.getHtml(p.webview, 'chat', tabId);
      }
    } catch {
      return;
    }
    this.lastBeat.set(tabId, Date.now()); // grace window to remount
    log(`Webview manual reload (${tabId})`);
  }

  /** A panel restored by the serializer has no session binding: discarded. */
  attachPanel(panel: vscode.WebviewPanel): void {
    try {
      panel.dispose();
    } catch {
      /* noop */
    }
  }

  // ---- Commands exposed to the extension ----

  newSession(): void {
    this.openNewTab();
  }

  /**
   * A request another extension hands over (`tootega.sendPrompt`), sent as if typed: in sight, and
   * under the permissions of its tab. Without `context` it opens a conversation of its own; with
   * one, every request of that name goes to the same conversation, found again after the tab is
   * closed or the window restarted. The one the user is in is never touched.
   * False when there is nothing to send, so that the caller can fall back to the clipboard.
   */
  sendPrompt(request: unknown): boolean {
    const r = (typeof request === 'string' ? { text: request } : (request ?? {})) as Record<string, unknown>;
    const said = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const text = said(r.text);
    if (!text) return false;
    const context = said(r.context).slice(0, 200);
    const title = said(r.title).slice(0, 60);
    const column = r.beside === true ? vscode.ViewColumn.Beside : undefined;

    let tab = context ? [...this.contextOfTab].find(([id, c]) => c === context && this.sessions.has(id))?.[0] : undefined;
    const saved = context && !tab ? this.promptContexts()[this.contextKey(context)] : undefined;
    if (saved) {
      // The user may have opened it from the list, where nothing says whose it is.
      tab = [...this.sessions].find(([, s]) => s.sessionId === saved || s.resumeId === saved)?.[0];
      if (!tab && loadTranscript(this.workspaceCwd(), saved, this.transcriptDir(this.engineOfSession(saved))).length) {
        tab = this.createTab();
        this.resumeInTab(tab, saved);
      }
    }
    if (!tab) {
      this.openNewTab(undefined, column, true);
      tab = this.activeTab;
      if (title) this.setTabTitle(tab, title);
    } else {
      const live = this.panels.get(tab);
      if (live && !this.pendingPrompt.has(tab)) {
        this.openSessionPanel(tab);
        this.contextOfTab.set(tab, context);
        this.trySend(live.webview, { kind: 'submitPrompt', text, tab });
        return true;
      }
      // Its page is not there yet: the request waits for it, after one that already does.
      const waiting = this.pendingPrompt.get(tab);
      this.pendingPrompt.set(tab, waiting ? `${waiting}\n\n${text}` : text);
      this.contextOfTab.set(tab, context);
      this.openSessionPanel(tab, column);
      return true;
    }
    if (context) this.contextOfTab.set(tab, context);
    this.pendingPrompt.set(tab, text);
    return true;
  }

  private contextKey(context: string): string {
    return `${this.workspaceCwd()}|${context}`;
  }

  /** The conversation of each named context, by folder: `sendPrompt` finds it again by this. */
  private promptContexts(): Record<string, string> {
    return this.memory.get<Record<string, string>>('promptContexts', {});
  }

  /** The conversation of a named tab got its id, or another one: noted, with its name in the list. */
  private keepContext(tabId: string): void {
    const context = this.contextOfTab.get(tabId);
    const id = this.sessions.get(tabId)?.sessionId;
    if (!context || !id) return;
    const key = this.contextKey(context);
    const { [key]: before, ...others } = this.promptContexts();
    if (before === id) return;
    // The last ones: a context nobody asked for in 200 others is over.
    void this.memory.update('promptContexts', Object.fromEntries([...Object.entries(others).slice(-199), [key, id]]));
    const names = this.memory.get<Record<string, string>>('sessionNames', {});
    const title = this.tabMeta.get(tabId)?.title;
    if (title && !names[id]) void this.memory.update('sessionNames', { ...names, [id]: title });
  }

  private workspaceCwd(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  }

  /**
   * Writes a plan-mode plan to `Planing/<timestamp>-<slug>.md` at the repo root and opens it in
   * the editor. Returns the workspace-relative path, or undefined when nothing could be written.
   *
   * The file is the plan's primary surface now — the permission card keeps only the approval
   * gate. The name carries a sortable timestamp plus a short slug taken from the first heading,
   * so the folder reads as a history rather than one overwritten file.
   */
  private savePlanFile(plan: string): string | undefined {
    const root = this.workspaceCwd();
    if (!root) return undefined;
    try {
      const dir = path.join(root, 'Planing');
      fs.mkdirSync(dir, { recursive: true });

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      const slug = planSlug(plan);
      const name = slug ? `${stamp}-${slug}.md` : `${stamp}.md`;
      const abs = path.join(dir, name);

      fs.writeFileSync(abs, plan.endsWith('\n') ? plan : plan + '\n', 'utf8');

      // Open it without stealing focus from the approval card the user is about to act on.
      void vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: true, preserveFocus: true });

      return path.relative(root, abs).split(path.sep).join('/');
    } catch (e) {
      log(`plan: could not save the plan file: ${(e as Error)?.message ?? e}`);
      return undefined;
    }
  }

  /** Path relative to the cwd when inside it; absolute otherwise. */
  private resolvePath(absPathRaw: string): string {
    const absPath = absPathRaw.normalize('NFC');
    const cwd = this.workspaceCwd().normalize('NFC');
    const rel = path.relative(cwd, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/'); // dentro do contexto -> relativo
    }
    return absPath; // fora do contexto -> absoluto
  }

  /** The Cockpit tab whose panel sits in this editor column under this title. */
  private panelInColumn(column: number, title: string): string | undefined {
    let fallback: string | undefined;
    for (const [tabId, panel] of this.panels) {
      if (panel.viewColumn !== column) continue;
      if (panel.title === title) return tabId;
      fallback ??= tabId;
    }
    return fallback;
  }

  /** Brings the panel back and puts the dropped files' paths at its composer's caret. */
  private deliverDroppedPaths(tabId: string, paths: string[]): void {
    const panel = this.panels.get(tabId);
    if (!panel) return;
    panel.reveal(panel.viewColumn, false);
    // Straight to that panel: the hub has no composer of its own to receive it.
    this.trySend(panel.webview, { kind: 'insertText', text: paths.map((p) => this.quoteResolved(p)).join(' ') });
  }

  /** Resolved path in quotes (handles spaces). */
  private quoteResolved(absPath: string): string {
    return `"${this.resolvePath(absPath)}"`;
  }

  /** Opens a link from the chat: external URL or file (relative to the cwd / absolute / by name). */
  private async openLink(href: string, preview = false): Promise<void> {
    if (!href) return;
    if (/^https?:\/\//i.test(href)) {
      void vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    let raw = href;
    // line anchor (#L12)
    let line: number | undefined;
    const lm = raw.match(/#L(\d+)\s*$/i);
    if (lm) {
      line = parseInt(lm[1], 10);
      raw = raw.slice(0, raw.length - lm[0].length);
    }
    raw = raw.replace(/^file:\/\//i, '').replace(/^["']|["']$/g, '');
    try {
      raw = decodeURIComponent(raw);
    } catch {
      /* already decoded */
    }
    raw = raw.normalize('NFC');

    const abs = path.isAbsolute(raw) ? raw : path.join(this.workspaceCwd(), raw);
    let uri = vscode.Uri.file(abs);

    if (!fs.existsSync(abs)) {
      // fallback: looks for the file name in the workspace
      const base = path.basename(raw);
      const safe = base.replace(/[*?[\]{}]/g, '');
      const found = safe
        ? await vscode.workspace.findFiles(`**/${safe}`, '**/node_modules/**', 1)
        : [];
      if (found.length) uri = found[0];
      else {
        void vscode.window.showWarningMessage(vscode.l10n.t('File not found: {0}', base));
        return;
      }
    }

    // Preview mode ("View" link): markdown -> native preview; the rest -> default opener.
    if (preview) {
      const cmd = /\.(md|markdown)$/i.test(uri.fsPath)
        ? 'markdown.showPreview'
        : 'vscode.open';
      try {
        await vscode.commands.executeCommand(cmd, uri);
      } catch {
        void vscode.commands.executeCommand('vscode.open', uri);
      }
      return;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (line) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } catch {
      void vscode.window.showWarningMessage(vscode.l10n.t('File not found: {0}', raw));
    }
  }

  /**
   * "Warms up" a chat tab's session: it starts the CLI process right when opening,
   * so the `init` event brings the slash commands before the first send. It only acts when
   * there is no process/commands yet and the CLI exists (avoids a useless spawn/error).
   */
  private primeCommands(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.cli || s.busy || s.slashCommands.length) return;
    if (!this.resolvedPaths.has(s.engine())) return; // resolved in reportCliStatus (earlier in init)
    try {
      s.ensureCli();
    } catch (e) {
      log(`primeCommands falhou: ${String(e)}`);
    }
  }

  /**
   * Enriquece os slash commands via IA (cache global ~/.claude/tootega) e envia os
   * metadata (category/hint/detail) to the webview. Best-effort: it only researches the ones
   * missing from the cache; a failure doesn't break the UI. Language = the Cockpit locale.
   */
  private async researchSlash(slashCommands?: string[]): Promise<void> {
    if (!slashCommands || slashCommands.length === 0) return;
    let started = false;
    try {
      const meta = await researchCommands({
        commands: slashCommands,
        locale: resolveLocale(),
        onResearchStart: () => {
          started = true;
          this.post({ kind: 'slashResearching', busy: true });
        },
      });
      if (Object.keys(meta).length) this.post({ kind: 'slashMeta', meta });
    } catch (e) {
      log(`researchSlash: ${String(e)}`);
    } finally {
      if (started) this.post({ kind: 'slashResearching', busy: false });
    }
  }

  private sendSessions(result?: 'done' | 'failed' | 'blocked'): void {
    const cwd = this.workspaceCwd();
    const names = this.memory.get<Record<string, string>>('sessionNames', {});
    // Every agent's conversations in one list, each marked with its own: opening one takes the
    // tab to the agent that wrote it, since no agent can resume another's.
    const sessions = [
      ...listSessions(cwd),
      ...BRIDGED.flatMap((e) => listSessions(cwd, 50, this.engineDir(e)).map((s) => ({ ...s, engine: e as string }))),
    ].map((s) => (names[s.id] ? { ...s, title: names[s.id] } : s));
    // LIVE sessions (in-memory tabs) may not have a listable transcript on
    // disk yet on the CLI's first response. They are merged so the hub reflects running
    // contexts right away, without waiting for the turn to end.
    // Only BUSY (running) tabs are merged: an idle tab with content already comes from
    // listSessions (the .jsonl exists on disk); an idle, empty tab must NOT
    // reappear — otherwise it becomes a "ghost" that returns after deleting everything.
    const known = new Set(sessions.map((s) => s.id));
    for (const tabId of this.tabOrder) {
      const s = this.sessions.get(tabId);
      if (!s || !s.busy) continue;
      const id = s.sessionId ?? s.resumeId;
      if (!id || known.has(id)) continue;
      known.add(id);
      const nowIso = new Date().toISOString();
      sessions.push({
        id,
        title: names[id] || this.tabMeta.get(tabId)?.title || '',
        updatedAt: nowIso,
        createdAt: nowIso,
        messageCount: 0,
        engine: s.engine(),
      });
    }
    sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const migration = folder?.scheme === 'file' ? result ?? inspectInstructions(cwd) : undefined;
    this.post({ kind: 'sessions', sessions, cwd, migration, skillIssues: inspectSkills(cwd) });
  }

  /**
   * The user allowed it in the Hub: a new conversation with the active tab's agent, opened on
   * the request to fix the skills. Measured again here, so the agent is told what is on disk
   * now and not what the Hub last showed.
   */
  private fixSkills(): void {
    const issues = inspectSkills(this.workspaceCwd());
    if (issues.length === 0) {
      this.sendSessions();
      return;
    }
    this.openNewTab();
    this.setTabTitle(this.activeTab, vscode.l10n.t('Fix skills'));
    this.pendingPrompt.set(
      this.activeTab,
      skillFixPrompt(issues, ({ en: undefined, 'pt-BR': 'Brazilian Portuguese', es: 'Spanish' })[resolveLocale()]),
    );
  }

  /** Lists plugins + marketplaces and sends them to the modal. force = re-validate URLs (Haiku). */
  private async sendPlugins(force = false): Promise<void> {
    this.post({ kind: 'pluginsBusy', busy: true });
    try {
      const data = await listPlugins(this.claudePath('claude'), force);
      this.post({ kind: 'pluginsData', data });
    } catch (e) {
      this.post({ kind: 'pluginsError', message: String(e) });
    } finally {
      this.post({ kind: 'pluginsBusy', busy: false });
    }
  }

  /** Runs a plugin action (install/uninstall/…); reloads the list at the end. */
  private async runPluginAction(
    action: 'install' | 'uninstall' | 'enable' | 'disable' | 'update' | 'marketAdd' | 'marketRemove',
    arg: string,
    scope?: string,
  ): Promise<void> {
    this.post({ kind: 'pluginsBusy', busy: true, label: `${action} ${arg}` });
    try {
      const r = await pluginAction(this.claudePath('claude'), action, arg, scope);
      if (!r.ok) this.post({ kind: 'pluginsError', message: r.message ?? 'failed' });
      const data = await listPlugins(this.claudePath('claude'));
      this.post({ kind: 'pluginsData', data });
    } catch (e) {
      this.post({ kind: 'pluginsError', message: String(e) });
    } finally {
      this.post({ kind: 'pluginsBusy', busy: false });
    }
  }

  /**
   * MCP servers (MCP button): merges the session's `init` inventory (tools per
   * server) with `claude mcp list` (pending approval + command/URL).
   * When the session hasn't done init yet (new tab), the panel shows only `mcp list`.
   */
  private async sendMcp(s: Session): Promise<void> {
    this.post({ kind: 'mcpBusy', busy: true });
    try {
      const engine = s.engine();
      if (isBridged(engine)) {
        const r = await this.askBridge(engine, 'mcp');
        this.post({ kind: 'mcpData', data: { servers: r?.servers ?? [], generatedAt: new Date().toISOString() } });
        return;
      }
      const list = await fetchMcpList(this.claudePath('claude'));
      const servers = mergeMcpStatus(s.lastTools, s.lastMcpServers, list, s.lastMcpErrors);
      this.post({ kind: 'mcpData', data: { servers, generatedAt: new Date().toISOString() } });
    } catch (e) {
      log(`sendMcp: ${String(e)}`);
      this.post({ kind: 'mcpData', data: { servers: [], generatedAt: new Date().toISOString() } });
    } finally {
      this.post({ kind: 'mcpBusy', busy: false });
    }
  }

  /** Gathers the account + real (hot) limits and sends them to the webview (Usage button). */
  private async sendUsage(): Promise<void> {
    const engine = currentEngine();
    if (isBridged(engine)) return this.sendBridgedUsage(engine);
    try {
      await this.refreshUsage(true); // forces a fresh API call (hot data on click)
      const account = await fetchAuthStatus(this.claudePath('claude'));
      const cache = readUsageCache();
      const scoped = this.lastScoped ?? cache?.weeklyScoped;
      // Session flags (fast mode, model label, effort) come only from the statusline
      // payload. Mark them stale when the cache is older than the trust window.
      if (account && cache?.session) {
        account.session = {
          ...cache.session,
          stale: cache.ageMs != null && cache.ageMs >= USAGE_CACHE_MAX_AGE_MS,
        };
      }
      // Detalhamento local 7d (por modelo / origem) — sempre estimativa de tabela,
      // independent of the account's real %. It scans this machine's transcripts.
      const [local, tokens] = await Promise.all([
        computeLocalUsage(Date.now()),
        computeDailyTokens(),
      ]);
      this.post({
        kind: 'usageData',
        data: {
          account,
          buckets: {
            fiveHour: toBucket(this.lastLimits?.fiveHour),
            sevenDay: toBucket(this.lastLimits?.sevenDay),
            weeklyScoped: scoped,
          },
          source: this.lastUsageSource,
          // Falling back to the estimate is never silent: the modal says why the real source
          // (OAuth API) didn't answer.
          sourceError:
            this.lastUsageSource === 'estimate' ? usageDiagnostics().lastError : undefined,
          trackingEnabled: usageTrackingEnabled(),
          breakdown: local.breakdown,
          attribution: local.attribution,
          tokens,
          otel: this.otel.stats(),
          generatedAt: new Date().toISOString(),
        },
      });
    } catch (e) {
      log(`sendUsage: ${String(e)}`);
    }
  }

  /** The Usage modal of a bridged tab: the agent's own account and limits, from the agent itself. */
  private async sendBridgedUsage(engine: BridgedEngine): Promise<void> {
    const r = await this.askBridge(engine, 'usage');
    const { fiveHour, sevenDay, weeklyScoped, planBuckets, error, ...account } = r ?? { loggedIn: false, error: engine };
    const live = !!(fiveHour || sevenDay || planBuckets?.length);
    this.post({
      kind: 'usageData',
      data: {
        account,
        buckets: { fiveHour, sevenDay, weeklyScoped, plan: planBuckets },
        source: live ? 'api' : 'estimate',
        sourceError: live ? undefined : error,
        trackingEnabled: true, // nothing to install: the limits come from the agent or not at all
        generatedAt: new Date().toISOString(),
      },
    });
  }

  // ---- bridged agents (Codex, Antigravity, Copilot) ----

  private bridgedModels = new Map<BridgedEngine, BridgeModel[]>();
  private bridgedModelsTried = new Set<BridgedEngine>();

  private bridgePath(engine: BridgedEngine): string {
    return path.join(this.extensionUri.fsPath, 'dist', SPECS[engine].bridge);
  }

  /** Where this folder's conversations of a bridged agent are. */
  private engineDir(engine: BridgedEngine): string {
    return bridgedTranscriptDir(engine, encodeCwd(this.workspaceCwd()));
  }

  private askBridge<K extends BridgeQuestion>(engine: BridgedEngine, what: K, extra: string[] = []) {
    return bridgeQuery<K>(this.bridgePath(engine), engine, this.claudePath(engine), this.workspaceCwd(), what, extra);
  }

  /** Transcript folder of an engine's conversations; undefined = Claude's own. */
  private transcriptDir(engine: EngineId): string | undefined {
    return isBridged(engine) ? this.engineDir(engine) : undefined;
  }

  /** The agent that owns a saved conversation: a transcript in a bridge's folder is that agent's. */
  private engineOfSession(sessionId: string): EngineId {
    return BRIDGED.find((e) => fs.existsSync(path.join(this.engineDir(e), `${sessionId}.jsonl`))) ?? 'claude';
  }

  /** An agent's model catalogue: asked once per window (and after a sign-in), cached for the next. */
  private async discoverBridgedModels(engine: BridgedEngine, force = false): Promise<void> {
    if (this.bridgedModelsTried.has(engine) && !force) return;
    this.bridgedModelsTried.add(engine);
    const r = await this.askBridge(engine, 'models');
    if (!r?.models?.length) return;
    this.bridgedModels.set(engine, r.models);
    void this.memory.update(`${engine}Models`, r.models);
    this.registerBridgedContexts();
    this.refreshContextLimits();
    this.sendConfig();
  }

  private registerBridgedContexts(): void {
    for (const models of this.bridgedModels.values()) {
      for (const m of models) if (m.contextTokens) registerModelContext(m.id, m.contextTokens);
    }
  }

  /**
   * The Model and Effort pickers of a bridged tab. No agent publishes a price: that column is
   * empty. Until an agent's catalogue answers, the tab offers only its default and a typed id.
   */
  private bridgedPicker(s: Session, engine: BridgedEngine) {
    const models = this.bridgedModels.get(engine) ?? [];
    const current = s.model();
    const defaultModel = this.memory.get<string>(`${engine}DefaultModel`) ?? models.find((m) => m.isDefault)?.id;
    const active = models.find((m) => m.id === (current === 'default' ? defaultModel : current));
    const meta: Record<string, ModelMeta> = {};
    for (const m of models) meta[m.id] = { label: m.label, contextTokens: m.contextTokens, maxContextTokens: m.maxContextTokens };
    // A model the catalogue names with no levels has none to pick (Antigravity's orchestrators).
    const efforts = active ? active.efforts : SPECS[engine].efforts;
    return {
      models: ['default', ...models.map((m) => m.id)],
      modelMeta: meta,
      defaultModel,
      efforts: ['default', ...efforts],
      defaultEffort: active?.defaultEffort,
    };
  }

  /** Deletes conversations in the agent itself: our transcript is only a copy of them. */
  private deleteFromAgent(engine: BridgedEngine, ids: string[]): void {
    for (let i = 0; i < ids.length; i += 200) {
      const batch = ids.slice(i, i + 200);
      void this.askBridge(engine, 'delete', ['--ids', batch.join(',')]).then((r) =>
        log(`${engine}: ${r?.deleted ?? 0}/${batch.length} conversation(s) deleted`),
      );
    }
  }

  private autoResumeDone = false;

  /** Resumes the most recent session ONCE (on the first init). Sessions created later
   *  by the user ("New Session") must start empty, not resume the last one. */
  private autoResumeLast(): void {
    if (this.autoResumeDone) return;
    // A tab opened on a request (sendPrompt) is a conversation of its own: the last one is not put in it.
    if (this.pendingPrompt.has(this.activeTab)) return;
    this.autoResumeDone = true;
    if (!this.cfg().get<boolean>('autoResumeLastSession', true)) return;
    const s = this.active();
    if (s.resumeId || s.cli || s.sessionId) return; // there is already an active session
    // The most recent conversation of any agent; the tab goes to the one that wrote it.
    let engine: EngineId = 'claude';
    let last = latestSession(this.workspaceCwd());
    for (const e of BRIDGED) {
      const mine = latestSession(this.workspaceCwd(), this.engineDir(e));
      if (mine && mine.m > (last?.m ?? 0)) {
        last = mine;
        engine = e;
      }
    }
    const id = last?.id;
    if (id) {
      this.pinEngine(s, engine);
      s.resume(id);
      this.restoreSessionModel(s, id); // restaura model/effort salvos
      this.sendConfig(); // reflects the restored model/effort in the dropdowns
    }
  }

  /**
   * Re-sends a tab's conversation (from the transcript) to ALL surfaces — to
   * populate a freshly opened panel or when switching tabs. It is skipped when the tab is
   * busy (live streaming) so the turn in progress isn't overwritten.
   */
  private replayTab(tabId: string, force = false): void {
    const s = this.sessions.get(tabId);
    // Normal: skipped when busy (doesn't overwrite the live turn). Recovery (force):
    // the panel has just remounted blank — repaints the persisted history; the
    // deltas em voo continuam chegando e se anexam.
    if (!s || (s.busy && !force)) return;
    const id = s.sessionId ?? s.resumeId;
    if (!id) return;

    // The local engine keeps its own transcript (the agent writes it after
    // every turn, because it exits when idle). Repainting from it is what makes
    // a hidden panel survive: VSCode destroys a hidden webview and re-mounts it
    // empty, and answering with an empty list would look like the turn vanished
    // — which is exactly what happened while this read `items: []`.
    const items =
      s.engine() === 'tootega'
        ? loadTootegaTranscript(id)
        : loadTranscript(this.workspaceCwd(), id, this.transcriptDir(s.engine()));
    if (!this.tabMeta.get(tabId)?.title) {
      const names = this.memory.get<Record<string, string>>('sessionNames', {});
      this.setTabTitle(tabId, names[id] || this.titleFromItems(items));
    }
    this.post({ kind: 'history', items }, tabId);
  }

  /**
   * Opens a session (double click in the list): focuses the tab that already has it; otherwise
   * opens it in a NEW tab. It never overwrites the active tab's conversation.
   */
  private openSession(sessionId: string): void {
    for (const [id, s] of this.sessions) {
      if (s.sessionId === sessionId || s.resumeId === sessionId) {
        this.openSessionPanel(id); // foca o painel existente
        return;
      }
    }
    const tab = this.createTab();
    this.resumeInTab(tab, sessionId);
    this.openSessionPanel(tab); // opens the context in its own webview
    this.reportEngineIfChanged();
    this.sendConfig();
  }

  /**
   * Reload (↻ button on the card): recovers the context's gray/dead webview. When the
   * panel is open, it recreates it (same tabId/session untouched) and reveals it; otherwise
   * it opens fresh. It runs in the host → it works even with the renderer stuck.
   */
  private reloadSession(sessionId: string): void {
    for (const [id, s] of this.sessions) {
      if (s.sessionId === sessionId || s.resumeId === sessionId) {
        if (this.panels.has(id)) {
          this.reloadGuard.delete(id); // explicit request: ignores cooldown/cap
          if (this.recreatePanel(id)) this.panels.get(id)?.reveal();
        } else {
          this.openSessionPanel(id);
        }
        return;
      }
    }
    this.openSession(sessionId); // it wasn't loaded: opens it from scratch
  }

  /**
   * Publishes the session for remote control (follow/interact from the phone).
   *
   * It does NOT go through `/remote-control`: that command only exists in an INTERACTIVE
   * session. Our session is headless (`-p --input-format stream-json`, which is what gives us
   * the stream), and there the CLI answers *"/remote-control isn't available in this
   * environment"* — the command isn't even in the `slash_commands` of that init. Measured on
   * CLI 2.1.223.
   *
   * So the Cockpit hands the conversation over to an interactive session in a visible
   * terminal: `claude --remote-control --resume <id>` continues THIS conversation and prints
   * the pairing URL/QR. The tab's headless process is stopped first — two processes owning the
   * same session would duplicate the context on disk — and the tab keeps showing the
   * transcript, repainted while the remote session runs.
   */
  private remoteControl(sessionId: string): void {
    const owner = this.engineOfSession(sessionId);
    if (isBridged(owner)) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Remote Control is a Claude Code feature; {0} conversations do not have it.', engineName(owner)),
      );
      return;
    }
    this.openSession(sessionId); // makes sure the session is open/loaded
    const entry = [...this.sessions].find(
      ([, s]) => s.sessionId === sessionId || s.resumeId === sessionId,
    );
    if (!entry) return;
    const [tabId, s] = entry;

    // Toggle, like the official extension: clicking again disconnects. Closing the terminal
    // ends the interactive session, and `onDidCloseTerminal` clears the tab's remote mode.
    // Nothing is lost — the conversation is on disk, and turning it on again resumes it.
    const open = this.remoteTerms.get(tabId);
    if (open) {
      open.dispose();
      this.endRemoteControl(tabId);
      return;
    }

    s.stop(); // hands the conversation over: only one process owns it at a time
    const title = this.tabMeta.get(tabId)?.title || sessionId.slice(0, 8);
    const term = vscode.window.createTerminal({
      name: `Claude Remote Control · ${title}`,
      cwd: this.workspaceCwd(),
    });
    term.show(false); // visible while the remote session is up — never a hidden terminal
    term.sendText(`${this.cliCmd('claude')} --remote-control --resume ${sessionId}`);
    this.remoteTerms.set(tabId, term);
    this.remotePhase.set(tabId, 'connecting');
    this.post({ kind: 'remoteState', active: true, phase: 'connecting' }, tabId);
    this.post(
      {
        kind: 'engineNotice',
        id: `remote:${sessionId}`,
        text: vscode.l10n.t(
          'Remote Control: this conversation now runs in the terminal. The pairing link/QR is there; the timeline keeps following it. Type in the terminal, on the phone or at claude.ai/code — the Cockpit takes over again when you close the terminal.',
        ),
        topic: 'remote_control',
      },
      tabId,
    );

    // The timeline follows what happens remotely: the interactive session writes to the same
    // transcript, so repainting from it shows the remote turns next to the local history. The
    // same tick confirms the handover really happened.
    const ids = [sessionId, s.sessionId, s.resumeId];
    const since = Date.now();
    const poll = setInterval(() => {
      this.replayTab(tabId, true);
      void this.watchRemote(tabId, ids, since);
    }, 3000);
    this.remoteWatch.set(tabId, poll);
  }

  /**
   * Confirms — or denies — the handover, instead of assuming it worked. The interactive process
   * registers itself in the CLI's live-session registry at startup, so its presence there is the
   * evidence: while it is missing we are still `connecting`; once it shows up we are `active`;
   * if it never appears, or disappears while we still believe we are connected, the session is
   * down and the user has to be told, with the terminal left open so the error is readable.
   */
  private static readonly REMOTE_CONNECT_MS = 45_000;

  private async watchRemote(tabId: string, ids: (string | undefined)[], since: number) {
    if (!this.remoteWatch.has(tabId)) return; // toggled off between ticks
    const where = await locateSession(...ids);
    if (!this.remoteWatch.has(tabId)) return; // …or during the read
    const phase = this.remotePhase.get(tabId);

    if (where === 'local') {
      if (phase !== 'active') {
        this.remotePhase.set(tabId, 'active');
        this.post({ kind: 'remoteState', active: true, phase: 'active' }, tabId);
      }
      return;
    }

    // A cloud/phone peer took the session over: it is running, just not in our terminal. This
    // is not a failure — keep following the transcript, only relabel so the composer stops
    // saying "active" (which implies our terminal). We keep watching: it may come back local,
    // or later go offline.
    if (where === 'cloud') {
      if (phase !== 'cloud') {
        this.remotePhase.set(tabId, 'cloud');
        this.post({ kind: 'remoteState', active: true, phase: 'cloud' }, tabId);
        this.post(
          {
            kind: 'engineNotice',
            id: `remote-cloud:${Date.now()}`,
            text: vscode.l10n.t(
              'Remote Control is running in the cloud: the session left this terminal and is being driven from claude.ai/code or the phone. The timeline keeps following it.',
            ),
            topic: 'remote_control',
          },
          tabId,
        );
        this.replayTab(tabId, true);
      }
      return;
    }

    // Nobody owns it (`offline`). Still within the startup window and never seen up: keep waiting.
    if (phase === 'connecting' && Date.now() - since < ChatViewProvider.REMOTE_CONNECT_MS) return;

    // A handover that was live and then went offline is the 2.1.229 `offline` state: the
    // connection dropped rather than the session never starting. Same recovery as `failed`
    // (terminal left open, button reconnects) but named so the user knows which happened.
    const wasUp = phase === 'active' || phase === 'cloud';
    this.failRemoteControl(
      tabId,
      wasUp
        ? vscode.l10n.t(
            'Remote Control is offline: the session dropped its connection and no one is running it now. The conversation is intact on disk — check the terminal for the reason and click the button to reconnect.',
          )
        : vscode.l10n.t(
            'Remote Control did not connect: the interactive session never started. The terminal is still open with the reason (login, network or a CLI error) — fix it and click the button to try again.',
          ),
      wasUp ? 'offline' : 'failed',
    );
  }

  /**
   * Failure state: stops following, keeps the terminal open (it holds the reason) and leaves the
   * tab ready for another attempt — the remote button reconnects instead of toggling off.
   */
  private failRemoteControl(
    tabId: string,
    detail: string,
    phase: 'failed' | 'offline' = 'failed',
  ): void {
    const poll = this.remoteWatch.get(tabId);
    if (poll) clearInterval(poll);
    this.remoteWatch.delete(tabId);
    this.remoteTerms.delete(tabId); // not disposed: the error stays on screen
    this.remotePhase.set(tabId, phase);
    this.post({ kind: 'remoteState', active: false, phase, detail }, tabId);
    this.post(
      { kind: 'engineNotice', id: `remote-fail:${Date.now()}`, text: detail, topic: 'remote_control' },
      tabId,
    );
    this.replayTab(tabId, true);
  }

  /**
   * Ends the tab's remote mode: stops following and repaints one last time. Idempotent —
   * disposing the terminal also fires `onDidCloseTerminal`, so this runs twice on a toggle.
   */
  private endRemoteControl(tabId: string): void {
    if (!this.remoteTerms.has(tabId) && !this.remoteWatch.has(tabId)) return;
    const poll = this.remoteWatch.get(tabId);
    if (poll) clearInterval(poll);
    this.remoteWatch.delete(tabId);
    this.remoteTerms.delete(tabId);
    this.remotePhase.delete(tabId);
    this.post({ kind: 'remoteState', active: false }, tabId);
    this.post(
      {
        kind: 'engineNotice',
        id: `remote-off:${Date.now()}`,
        text: vscode.l10n.t(
          'Remote Control off: the conversation is back in the Cockpit. The next message resumes it here.',
        ),
        topic: 'remote_control',
      },
      tabId,
    );
    this.replayTab(tabId, true);
  }

  /** Reopens the last session the user closed (Ctrl+Shift+T). */
  reopenClosed(): void {
    const lc = this.lastClosed;
    if (!lc) return;
    this.lastClosed = undefined;
    // Session still alive in memory (only the panel was closed): reopens its panel.
    if (this.sessions.has(lc.tabId)) {
      this.openSessionPanel(lc.tabId);
    } else if (lc.sessionId) {
      this.openSession(lc.sessionId); // recarrega do transcript
    }
  }

  /** Loads a session's history into a specific tab and arms --resume. */
  private resumeInTab(tab: string, sessionId: string): void {
    const s = this.sessions.get(tab);
    const engine = this.engineOfSession(sessionId);
    if (s) this.pinEngine(s, engine);
    s?.resume(sessionId);
    if (s) this.restoreSessionModel(s, sessionId); // model/effort saved for this session
    const items = loadTranscript(this.workspaceCwd(), sessionId, this.transcriptDir(engine));
    const names = this.memory.get<Record<string, string>>('sessionNames', {});
    this.setTabTitle(tab, names[sessionId] || this.titleFromItems(items));
    this.post({ kind: 'history', items }, tab);
    this.postTabs();
    log(`Resuming session ${sessionId} (${items.length} items) in ${tab}`);
  }

  // ---- Skills ----

  /**
   * Overrides de listing de skills, guardados POR WORKSPACE: `.claude/skills/` é do
   * projeto (o engine reporta `projectSettings`), então um override de skill daqui não
   * deve vazar para outra pasta. Persiste no globalState — sobrevive a reiniciar o VS
   * Code — e é aplicado via `--settings` no spawn: o `~/.claude/settings.json` do usuário
   * NUNCA é tocado e o CLI fora do Cockpit segue intacto.
   */
  private skillOverrideMap(): Record<string, Record<string, SkillOverride>> {
    return this.memory.get<Record<string, Record<string, SkillOverride>>>('skillOverrides', {});
  }

  private applySkillOverrides(s: Session): void {
    const all = this.skillOverrideMap();
    s.skillOverrides = { ...(all[this.workspaceCwd()] ?? {}) };
    s.stats.setSkillOverrides(s.skillOverrides);
  }

  /** Muda o override de uma skill e reinicia os CLIs para o novo listing valer. */
  private setSkillOverride(name: string, value: SkillOverride): void {
    const all = this.skillOverrideMap();
    const key = this.workspaceCwd();
    const map = { ...(all[key] ?? {}) };
    if (value === 'on') delete map[name];
    else map[name] = value;
    all[key] = map;
    void this.memory.update('skillOverrides', all);
    for (const s of this.sessions.values()) s.setSkillOverride(name, value);
  }

  /** Relê os metadados de skills da sessão (control_request: sem turno, sem tokens). */
  private async sendSkills(s: Session): Promise<void> {
    this.post({ kind: 'skillsBusy', busy: true });
    try {
      await s.refreshSkills();
    } catch (e) {
      log(`sendSkills: ${String(e)}`);
    } finally {
      this.post({ kind: 'skillsBusy', busy: false });
    }
  }

  /** Persists a session's model/effort (override) by sessionId, to restore later. */
  private saveSessionModel(s: Session): void {
    const id = s.sessionId ?? s.resumeId;
    if (!id) return; // a new session without an id yet: saved when init brings the id
    const map = this.memory.get<Record<string, SessionPrefs>>('sessionModels', {});
    map[id] = {
      model: s.modelOverride,
      effort: s.effortOverride,
      permission: s.permissionOverride,
    };
    void this.memory.update('sessionModels', map);
  }

  /** Restores a session's saved model/effort (without restarting — there is no CLI yet). */
  private restoreSessionModel(s: Session, id: string): void {
    const map = this.memory.get<Record<string, SessionPrefs>>('sessionModels', {});
    const o = map[id];
    if (!o) return;
    if (o.model) s.modelOverride = o.model;
    if (o.effort) s.effortOverride = o.effort;
    if (o.permission) s.permissionOverride = o.permission;
  }

  /**
   * Rewinds the conversation to the (index)-th user prompt: cuts the transcript
   * at that prompt (removing it and everything after), re-arms --resume of the truncated session and
   * reloads the history in the webview. The next message continues from that point.
   */
  private rewind(tabId: string, index: number): void {
    const s = this.sessions.get(tabId);
    if (!s || s.busy) return; // doesn't rewind a turn in progress
    const id = s.sessionId ?? s.resumeId;
    if (!id) return;
    const cwd = this.workspaceCwd();
    const dir = this.transcriptDir(s.engine());
    const users = loadTranscript(cwd, id, dir).filter((i) => i.kind === 'user');
    const target = users[index];
    if (!target) return;
    if (!truncateTranscriptAt(cwd, id, target.id, dir)) {
      log(`rewind: prompt #${index} (uuid ${target.id}) not found in the transcript`);
      return;
    }
    s.resume(id); // limpa a conversa e rearma --resume a partir do transcript truncado
    this.replayTab(tabId); // reloads the (already cut) history in the webview
    this.postTabs();
    this.sendSessions();
    log(`rewind: session ${id} cut at prompt #${index}`);
  }

  /**
   * Inicia o ditado por voz (STT) p/ a aba: abre o WS OAuth, captura o mic NO
   * HOST (via ffmpeg — the webview blocks getUserMedia) and routes the transcriptions
   * back to the surface. It ends a previous session, when there is one.
   */
  private async startVoice(tabId: string, language?: string): Promise<void> {
    this.stopVoice();
    // Language: an explicit setting (tootega.voiceLanguage) wins; otherwise the
    // webview locale; otherwise the Cockpit locale. Normalized to short (pt-BR->pt).
    const forced = this.cfg().get<string>('voiceLanguage', '').trim();
    const lang = ((forced || language || this.voiceLanguage()).split('-')[0] || 'en').toLowerCase();
    // Account dictionary: terms bias the STT (keyterms) + replacements applied
    // to the text. The key is resolved (cached) to match what the modal saved.
    // Reloaded from disk on every dictation (reflects modal edits immediately).
    this.voiceDict = loadDictionary();
    // Keyterms = the user's dictionary (priority) + the project name + terms
    // harvested from the workspace (deps + tech glossary). Since the STT runs monolingual
    // (the proxy rejects language=multi), keyterms is the anchor for the literal spelling of
    // jargon/English dictated inside pt-BR.
    const cwd = this.workspaceCwd();
    const keyterms = buildKeyterms(this.voiceDict, [path.basename(cwd), ...workspaceTerms(cwd)]);
    dlog(
      'voice',
      `dict: ${this.voiceDict.terms.length} terms, ${this.voiceDict.replacements.length} replacements | keyterms="${keyterms.slice(0, 240)}"`,
    );
    const capture = new AudioCapture({
      ffmpegPath: this.cfg().get<string>('ffmpegPath', '') || undefined,
    });
    this.voiceCapture = capture;
    let firstFrame = false; // sinaliza 'pronto' no 1º PCM real (mic vivo + WS aberto)
    this.voice = new VoiceSession(lang, keyterms, {
      onOpen: () => {
        // WS ready: start capturing and pushing PCM.
        void capture.start(
          (buf) => {
            if (!firstFrame) {
              firstFrame = true;
              // Only now is the dictation REALLY valid (WS + audio flowing):
              // the webview drops the spinner and enables "you may speak". Avoids losing
              // as 1ªs palavras faladas durante o setup do WS/ffmpeg.
              this.post({ kind: 'voiceReady' }, tabId);
            }
            this.voice?.pushAudio(buf);
          },
          (message) => {
            this.post({ kind: 'voiceError', message }, tabId);
            this.stopVoice();
          },
          () => {
            /* ffmpeg saiu: o stop() do WS cuida do encerramento */
          },
        );
      },
      onTranscript: (text, isFinal) => {
        const fixed = applyReplacements(text, this.voiceDict);
        if (isFinal && fixed !== text) dlog('voice', `replacement applied: "${text}" → "${fixed}"`);
        this.post({ kind: 'voiceTranscript', text: fixed, isFinal }, tabId);
      },
      onError: (message) => this.post({ kind: 'voiceError', message }, tabId),
      onClose: () => {
        this.voiceCapture?.stop();
        this.voiceCapture = undefined;
        this.voice = undefined;
        this.post({ kind: 'voiceClosed' }, tabId);
      },
    });
    this.voice.start();
  }

  /** Encerra a captura e o WS de voz, se ativos. */
  private stopVoice(): void {
    this.voiceCapture?.stop();
    this.voiceCapture = undefined;
    this.voice?.stop();
  }

  /** Corrects the dictated text via Haiku (isolated one-shot) and returns it to the surface. */
  private async correctVoice(tabId: string, text: string): Promise<void> {
    const t = text.trim();
    if (!t) {
      this.post({ kind: 'voiceCorrectError' }, tabId);
      return;
    }
    // Applies the dictionary replacements BEFORE and steers Haiku to preserve
    // the account's terms (not to "fix" proper nouns/jargon).
    const dict = loadDictionary();
    const pre = applyReplacements(t, dict);
    const corrected = await correctText(pre, correctorHints(dict));
    if (corrected) this.post({ kind: 'voiceCorrected', text: corrected }, tabId);
    else this.post({ kind: 'voiceCorrected', text: pre }, tabId); // Haiku failed: at least the replacements
  }

  /**
   * Exporta a conversa p/ a RAIZ do projeto. mode 'direct' grava o snapshot .html que o
   * webview montou a partir do DOM vivo — a timeline como está na tela, com CSS e imagens
   * embutidos; 'ai' rewrites the markdown via the CLI (same model/effort as the tab, spends
   * tokens) into a .md. Unique name (avoids overwriting); opens the file at the end.
   */
  private async exportConversation(
    tabId: string,
    markdown: string | undefined,
    html: string | undefined,
    fileName: string | undefined,
    mode: 'direct' | 'ai' | 'timeline',
  ): Promise<void> {
    try {
      let content: string;
      if (mode === 'ai') {
        const gen = markdown ? await this.generateDocAI(tabId, markdown) : undefined;
        if (!gen) {
          void vscode.window.showErrorMessage(
            say('Failed to generate the document with AI.', 'Falha ao gerar o documento com IA.', 'No se pudo generar el documento con IA.'),
          );
          return;
        }
        content = gen;
      } else {
        // The snapshot is built in the webview (only there is the rendered DOM); without it
        // there is nothing to write — never fall back to the markdown, which would silently
        // hand the user a different format than the one requested.
        if (!html) {
          // 'timeline' is fired automatically at the end of every turn; a failed capture there
          // is not something to interrupt the user about — the next turn will try again.
          if (mode !== 'timeline') {
            void vscode.window.showErrorMessage(
              say('Failed to capture the timeline.', 'Falha ao capturar a timeline.', 'No se pudo capturar la cronología.'),
            );
          }
          return;
        }
        content = html;
      }
      // 'timeline' goes to a dedicated, stable location and is NOT opened in the editor: it is
      // the auto-saved snapshot, overwritten each turn under one name (the tab title), so the
      // folder holds one file per conversation rather than a growing pile. 'direct'/'ai' keep
      // the old behaviour — a uniquely-named file at the project root, opened for the user.
      if (mode === 'timeline') {
        const dir = path.join(this.workspaceCwd(), '.cockpit', 'TimeLine');
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
        const target = path.join(dir, fileName || 'conversa.html');
        await vscode.workspace.fs.writeFile(vscode.Uri.file(target), Buffer.from(content, 'utf8'));
        return;
      }
      const fallback = mode === 'ai' ? 'conversa.md' : 'conversa.html';
      const target = uniqueFilePath(path.join(this.workspaceCwd(), fileName || fallback));
      await vscode.workspace.fs.writeFile(vscode.Uri.file(target), Buffer.from(content, 'utf8'));
      await vscode.window.showTextDocument(vscode.Uri.file(target), { preview: false });
    } catch (e) {
      log(`exportConversation: ${String(e)}`);
      if (mode !== 'timeline') {
        void vscode.window.showErrorMessage(say('Failed to export the conversation.', 'Falha ao exportar a conversa.', 'No se pudo exportar la conversación.'));
      }
    }
  }

  /**
   * Generates the document via a CLI one-shot (a separate process — it does NOT pollute the tab),
   * with the session's SAME effective model/effort. It spends subscription tokens.
   * Retorna o Markdown gerado, ou undefined em falha.
   */
  private generateDocAI(tabId: string, sourceMd: string): Promise<string | undefined> {
    const s = this.sessions.get(tabId) ?? this.active();
    const model = s.model();
    const effort = s.effort();
    const prompt = `${DOC_PROMPT}\n\n--- REGISTRO DA CONVERSA ---\n\n${sourceMd}`;
    // The prompt goes through STDIN (not argv): the conversation can be long and blow the
    // command-line limit (Windows ~32k). `claude -p` with no arg reads stdin.
    // On a Codex tab it is `codex exec -`: same idea, and only the final answer on stdout.
    // Copilot reads a piped prompt the same way. Antigravity only takes it as an argument, so
    // its executable is started directly (no shell) and a conversation too long for a command
    // line is refused rather than cut.
    const engine = s.engine();
    const codex = engine === 'codex';
    const plain = isBridged(engine); // the answer is the whole of stdout
    const inArg = engine === 'antigravity';
    if (inArg && prompt.length > 30_000) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('This conversation is too long for {0} to turn into a document in one go.', engineName(engine)),
      );
      return Promise.resolve(undefined);
    }
    const args = codex
      ? ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only']
      : engine === 'copilot'
        ? ['-s', '--no-ask-user']
        : inArg
          ? []
          : ['-p', '--output-format', 'json'];
    if (model && model !== 'default') args.push('--model', model);
    if (effort && effort !== 'default') {
      if (codex) args.push('-c', `model_reasoning_effort=${effort}`);
      else if (engine === 'copilot') args.push('--reasoning-effort', effort);
      else args.push('--effort', effort);
    }
    if (codex) args.push('-');
    if (inArg) args.push('--print', prompt);
    const useShell = process.platform === 'win32' && !inArg;
    const cli = this.claudePath(isBridged(engine) ? engine : 'claude');
    const exe = useShell && /\s/.test(cli) ? `"${cli}"` : cli;

    return Promise.resolve(vscode.window.withProgress<string | undefined>(
      { location: vscode.ProgressLocation.Notification, title: this.docProgressTitle(model, effort), cancellable: true },
      (_p, token) =>
        new Promise((resolve) => {
          let out = '';
          const proc = spawn(exe, args, { cwd: this.workspaceCwd(), env: process.env, shell: useShell });
          const killer = setTimeout(() => { try { proc.kill(); } catch { /* noop */ } }, 180_000);
          token.onCancellationRequested(() => { try { proc.kill(); } catch { /* noop */ } });
          try {
            if (!inArg) proc.stdin?.write(prompt);
            proc.stdin?.end();
          } catch { /* pipe fechou: o close devolve o que houver */ }
          proc.stdout?.setEncoding('utf8');
          proc.stdout?.on('data', (c: string) => (out += c));
          proc.on('error', (e) => { clearTimeout(killer); log(`generateDocAI spawn: ${String(e)}`); resolve(undefined); });
          proc.on('close', () => {
            clearTimeout(killer);
            resolve(plain ? out.trim() || undefined : extractCliResult(out));
          });
        }),
    ));
  }

  private docProgressTitle(model: string, effort: string): string {
    const own = say('default', 'padrão', 'predeterminado');
    const m = model && model !== 'default' ? model : own;
    const e = effort && effort !== 'default' ? effort : own;
    return say(
      `Generating document with AI (model ${m}, effort ${e})…`,
      `Gerando documento com IA (modelo ${m}, effort ${e})…`,
      `Generando el documento con IA (modelo ${m}, esfuerzo ${e})…`,
    );
  }

  /** Loads the machine dictionary (dictation + spell-checker) and sends it to the modal. */
  private sendVoiceDict(tabId: string): void {
    const d = loadDictionary();
    this.post({ kind: 'voiceDict', data: { ...d, spellWords: this.getSpeller().userDict() } }, tabId);
  }

  /** Saves dictation + spell-checker dictionary (single per-machine file). */
  private saveVoiceDict(
    tabId: string,
    terms: string[],
    replacements: VoiceReplacement[],
    spellWords?: string[],
  ): void {
    if (spellWords) this.getSpeller().setUserDict(spellWords);
    // The dictation terms changed: reflected in the spell-checker (they aren't errors).
    this.getSpeller().setProjectTerms([...workspaceTerms(this.workspaceCwd()), ...terms]);
    const words = this.getSpeller().userDict();
    saveDictionary({ terms, replacements, spellWords: words });
    this.voiceDict = loadDictionary(); // applied right away to the next transcriptions
    this.post({ kind: 'voiceDict', data: { ...this.voiceDict, spellWords: words } }, tabId);
  }

  /** Spell-checker (lazy). Dictionaries in dict/ (data files). */
  private getSpeller(): Speller {
    if (!this.speller) {
      const dir = vscode.Uri.joinPath(this.extensionUri, 'dict').fsPath;
      // The spell-checker words come from the single per-machine file (~/.claude/tootega).
      const dict = loadDictionary();
      this.speller = new Speller(dir, dict.spellWords ?? []);
      // Technical terms (workspace deps/glossary + dictation dictionary terms)
      // count as known: the spell-checker doesn't flag them as errors.
      this.speller.setProjectTerms([...workspaceTerms(this.workspaceCwd()), ...dict.terms]);
    }
    return this.speller;
  }

  /** Checks a batch of words and returns the wrong ones to the tab that asked. */
  private async handleSpellCheck(tabId: string, words: string[]): Promise<void> {
    const sp = this.getSpeller();
    await sp.ensure();
    this.post({ kind: 'spellResult', bad: sp.check(words) }, tabId);
  }

  /** Correction suggestions (per language) for a word. */
  private async handleSpellSuggest(tabId: string, requestId: string, word: string): Promise<void> {
    const sp = this.getSpeller();
    await sp.ensure();
    const s = sp.suggest(word);
    this.post({ kind: 'spellSuggestResult', requestId, word, pt: s.pt, en: s.en }, tabId);
  }

  /** Dictation language: Cockpit locale -> short BCP47 code (pt-BR -> pt). */
  private voiceLanguage(): string {
    const loc = resolveLocale();
    return (loc.split('-')[0] || 'en').toLowerCase();
  }

  /**
   * Language of the agent's questions (AskUserQuestion). Same priority as dictation:
   * explicit `tootega.voiceLanguage` setting > Cockpit locale. Short code.
   */
  private askLanguageCode(): string {
    const forced = this.cfg().get<string>('voiceLanguage', '').trim();
    return ((forced || resolveLocale()).split('-')[0] || 'en').toLowerCase();
  }

  /** Short title from the user's first utterance in the transcript. */
  private titleFromItems(items: { kind: string; text?: string }[]): string {
    const first = items.find((i) => i.kind === 'user' && i.text)?.text ?? '';
    return first.replace(/\s+/g, ' ').trim().slice(0, 28);
  }

  /** Current file content (for the Write diff). Empty when new/unreadable/large. */
  private currentFileText(tool: string, input: unknown): string | undefined {
    if (tool !== 'Write') return undefined;
    const fp = (input as { file_path?: unknown })?.file_path;
    if (typeof fp !== 'string' || !fp) return undefined;
    try {
      const abs = path.isAbsolute(fp) ? fp : path.join(this.workspaceCwd(), fp);
      if (!fs.existsSync(abs)) return ''; // arquivo novo -> tudo adicionado
      const st = fs.statSync(abs);
      if (st.size > 512 * 1024) return undefined; // grande demais p/ diff
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return undefined;
    }
  }

  // Auto-save: before the agent reads/writes a file, it saves the open buffer when
  // dirty (prevents the agent from working on an old version). Setting tootega.autosave.
  private autoSaveForTool(tool: string, input: unknown): void {
    if (!this.cfg().get<boolean>('autosave', true)) return;
    if (!/^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(tool)) return;
    const fp = (input as { file_path?: unknown })?.file_path;
    if (typeof fp !== 'string' || !fp) return;
    const abs = path.isAbsolute(fp) ? fp : path.join(this.workspaceCwd(), fp);
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isDirty && doc.uri.fsPath === abs) {
        void doc.save();
        return;
      }
    }
  }

  // Virtual content (the "proposed" side) of the native diff, per URI.
  private diffContent = new Map<string, string>();
  private diffProviderReg?: vscode.Disposable;
  private diffSeq = 0;

  /** Abre o diff proposto (Edit/Write/MultiEdit) no diff nativo do VS Code. */
  private async openNativeDiff(tool: string, input: unknown): Promise<void> {
    const inp = (input ?? {}) as Record<string, unknown>;
    const fp = typeof inp.file_path === 'string' ? inp.file_path : '';
    if (!fp) return;
    const abs = path.isAbsolute(fp) ? fp : path.join(this.workspaceCwd(), fp);
    let oldText = '';
    try {
      oldText = fs.readFileSync(abs, 'utf8');
    } catch {
      /* arquivo novo */
    }
    const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
    let newText = oldText;
    if (tool === 'Write') newText = str(inp.content);
    else if (tool === 'Edit') newText = oldText.split(str(inp.old_string)).join(str(inp.new_string));
    else if (tool === 'MultiEdit' && Array.isArray(inp.edits)) {
      for (const e of inp.edits as Record<string, unknown>[]) {
        newText = newText.split(str(e.old_string)).join(str(e.new_string));
      }
    }
    // Provider lazy do esquema virtual p/ o lado "proposto".
    if (!this.diffProviderReg) {
      this.diffProviderReg = vscode.workspace.registerTextDocumentContentProvider('cockpit-diff', {
        provideTextDocumentContent: (uri) => this.diffContent.get(uri.toString()) ?? '',
      });
    }
    const fileExists = fs.existsSync(abs);
    const rightUri = vscode.Uri.parse(`cockpit-diff:/${this.diffSeq++}/${path.basename(abs)}`);
    this.diffContent.set(rightUri.toString(), newText);
    const leftUri = fileExists
      ? vscode.Uri.file(abs)
      : (() => {
          const u = vscode.Uri.parse(`cockpit-diff:/${this.diffSeq++}/old-${path.basename(abs)}`);
          this.diffContent.set(u.toString(), oldText);
          return u;
        })();
    const title = `${path.basename(abs)} — proposed (${tool})`;
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  }

  /**
   * Busca resultados p/ o autocomplete de @-mention: sessões vivas (por nome) + arquivos do
   * workspace (fuzzy por path). As sessões vêm primeiro — são poucas e mais específicas que a
   * varredura de arquivos, e é o que o CLI 2.1.232 passou a resolver como `@nome` -> SendMessage.
   * A própria conversa é excluída: mencionar a si mesma não faz sentido.
   */
  private async searchMentions(tabId: string, requestId: string, query: string): Promise<void> {
    const items: MentionItem[] = [];
    // Sessões vivas com nome, que casem a query (prefixo, case-insensitive), menos a atual.
    try {
      const self = this.sessions.get(tabId);
      const selfIds = new Set([self?.sessionId, self?.resumeId].filter((i): i is string => !!i));
      const q = query.toLowerCase();
      for (const s of await liveSessions()) {
        if (!s.name || selfIds.has(s.sessionId)) continue;
        if (q && !s.name.toLowerCase().includes(q)) continue;
        items.push({ label: s.name, kind: 'session' });
      }
      items.sort((a, b) => a.label.length - b.label.length);
    } catch {
      /* registry unavailable: fall through to files */
    }
    // Arquivos do workspace.
    try {
      const glob = query ? `**/*${query.replace(/[^\w./-]/g, '')}*` : '**/*';
      const uris = await vscode.workspace.findFiles(glob, '**/node_modules/**', 30);
      const files = uris
        .map((u) => vscode.workspace.asRelativePath(u, false))
        .sort((a, b) => a.length - b.length)
        .map((label): MentionItem => ({ label, kind: 'file' }));
      items.push(...files);
    } catch {
      /* no workspace */
    }
    this.post({ kind: 'mentionResults', requestId, items: items.slice(0, 12) }, tabId);
  }

  private notifyComplete(tabId: string): void {
    if (!this.cfg().get<boolean>('notifyOnComplete', true)) return;
    // Notifies when no chat panel is visible.
    for (const p of this.panels.values()) if (p.visible) return;
    void vscode.window.showInformationMessage(vscode.l10n.t('{0} finished responding.', engineName(this.sessions.get(tabId)?.engine())));
  }

  private renameSession(id: string, name: string): void {
    const names = this.memory.get<Record<string, string>>('sessionNames', {});
    const next = { ...names };
    const trimmed = name.trim();
    if (trimmed) next[id] = trimmed;
    else delete next[id];
    void this.memory.update('sessionNames', next);
    // Immediately updates the title of that session's open tab/webview (when there is one).
    // Matched by sessionId (a turn already ran) OR resumeId (resumed without a turn yet).
    for (const [tabId, s] of this.sessions) {
      if (s.sessionId === id || s.resumeId === id) {
        this.setTabTitle(tabId, trimmed);
        break;
      }
    }
    this.sendSessions();
  }

  /**
   * Shuts down a tab's live CLI before deleting its transcript. Without this the
   * open session's `claude` process holds the `.jsonl` handle (on Windows the
   * unlink fails and the file survives) OR recreates it on the next flush/keep-alive —
   * the "ghost session" that reappears in the hub. clearConversation() kills the process
   * e zera sessionId/resumeId, detachando a aba do transcript apagado.
   * `all=true` detacha todas as abas vivas (usado no "apagar tudo").
   */
  private detachLiveSessions(sessionId?: string, all = false): void {
    for (const [tabId, s] of this.sessions) {
      const match = all || s.sessionId === sessionId || s.resumeId === sessionId;
      if (!match) continue;
      const wasOpen = !!(s.sessionId || s.resumeId || s.cli);
      s.clearConversation();
      if (!wasOpen) continue;
      // Reflete a limpeza na webview aberta desta aba (se houver).
      this.setTabTitle(tabId, '');
      this.post({ kind: 'history', items: [] }, tabId);
    }
  }

  // They reflect the active tab (tab override ?? settings default).
  private currentModel(): string {
    return this.active().model();
  }
  private currentEffort(): string {
    return this.active().effort();
  }
  private currentPermissionMode(): string {
    return this.active().permission();
  }

  private userName(): string {
    const set = this.cfg().get<string>('userName', '').trim();
    if (set) return set;
    try {
      return os.userInfo().username || '';
    } catch {
      return '';
    }
  }

  /**
   * Queries /v1/models once. It uses the API key (when present) or the subscription's
   * OAuth token — so a model released to the account shows up on its own, with no list to
   * edit. It is a no-op only when there is no credential at all.
   */
  private async tryDiscoverModels(): Promise<void> {
    // The price is independent of the credential (public docs) — fetched in parallel.
    void this.tryFetchPricing();
    if (this.discoveryTried) return;
    this.discoveryTried = true;
    const creds = resolveCreds(await this.getApiKey());
    if (!creds) return; // no credential: the picker lives off the cached catalogue
    try {
      const models = await discoverModels(creds);
      if (models.length === 0) return; // offline/denied: keeps the cached catalogue
      this.discoveryComplete = true;
      for (const m of models) {
        this.discoveredModels.set(m.id, m);
        registerModelContext(m.id, m.contextTokens); // fonte p/ o limite da barra (1M nativo)
      }
      void this.memory.update('modelCatalog', models);
      log(`Discovered ${models.length} models via /v1/models`);
      this.sendConfig();
      this.refreshContextLimits(); // post-init discovery: fixes the bar of the 1M models
    } catch {
      /* silent — the cached catalogue already covers it */
    }
  }

  /**
   * Last successful /v1/models result, cached in globalState. It is what the picker shows
   * before discovery answers (and when it can't: offline, no credential) — the alternative
   * would be a hardcoded list, which goes stale exactly when a new model ships.
   */
  private restoreDiscovery(): void {
    const cached = this.memory.get<DiscoveredModel[]>('modelCatalog');
    if (!Array.isArray(cached) || cached.length === 0) return;
    for (const m of cached) {
      if (!m?.id) continue;
      this.discoveredModels.set(m.id, m);
      registerModelContext(m.id, m.contextTokens);
    }
    this.discoveryComplete = true;
  }

  /** Loads prices from the docs (cached once a day). No-op after the first time. */
  private async tryFetchPricing(): Promise<void> {
    if (this.pricingTried || !this.globalStorageDir) return;
    this.pricingTried = true;
    try {
      const map = await ensurePricing(this.globalStorageDir);
      if (Object.keys(map).length > 0) {
        this.pricing = map;
        log(`Loaded pricing for ${Object.keys(map).length} models`);
        this.sendConfig();
      }
    } catch {
      /* silent — the price column stays empty */
    }
  }

  // Reapplies the (auto) context limit of every tab and re-emits the stats of the
  // ones that changed. Used when discovery arrives after the session init.
  private refreshContextLimits(): void {
    for (const [tab, s] of this.sessions) {
      if (s.stats.refreshContextLimit()) {
        this.post({ kind: 'stats', stats: s.snapshot() }, tab);
      }
    }
  }

  private sendConfig(): void {
    const activeEngine = this.active().engine();
    const bridged = isBridged(activeEngine) ? this.bridgedPicker(this.active(), activeEngine) : undefined;
    // The picker: 'default' (no --model flag) plus the account's catalogue, straight from
    // discovery. Nothing is hardcoded — see the header comment.
    const models = dedupe(['default', ...pickerIds([...this.discoveredModels.values()])]);
    // The tab's current model may be an id the catalogue doesn't offer (a pinned bare id, a
    // custom one): it still needs a label/context, hence it goes into the meta too.
    const defaultModel = this.defaults.model ?? this.observedDefaultModel;
    const meta = this.buildModelMeta(
      dedupe([...models, this.currentModel(), ...(defaultModel ? [defaultModel] : [])]),
      defaultModel,
    );
    this.post({
      kind: 'config',
      config: {
        engine: this.active().engine(),
        engines: availableEngines(),
        model: this.currentModel(),
        effort: this.currentEffort(),
        models,
        modelMeta: meta,
        efforts: EFFORT_OPTIONS,
        defaultModel,
        defaultEffort: this.defaults.effort,
        permissionMode: this.currentPermissionMode(),
        permissionModes: PERMISSION_MODES,
        showThinking: this.cfg().get<boolean>('showThinking', false),
        spellCheck: this.cfg().get<boolean>('spellCheck', false),
        expandToolCards: this.cfg().get<boolean>('expandToolCards', false),
        pendingRestart: this.pendingRestart,
        userName: this.userName(),
        voiceCorrect: this.cfg().get<boolean>('voiceCorrect', false),
        verbosity: this.cfg().get<string>('verbosity', 'verbose') || 'verbose',
        ...bridged,
      },
    });
  }

  /**
   * Per-model metadata for the selector columns. The label and the context are REAL from the
   * Models API (display_name / max_input_tokens); the price comes from the docs (base id,
   * without the [1m] suffix). The multiplier reads "relative to your default model" (1x = the
   * default): anchoring it on a model pinned in the code would be one more thing to go stale.
   */
  private buildModelMeta(models: string[], anchorId?: string): Record<string, ModelMeta> {
    const priceOf = (id: string): PricingMap[string] | undefined =>
      // Price key: without the [1m] suffix and without a dated snapshot (-YYYYMMDD).
      this.pricing[id.replace(/\[1m\]/i, '').replace(/-\d{8}$/, '')];
    // No known default (or no price for it): falls back to the priciest model on offer.
    const anchor =
      (anchorId ? priceOf(anchorId)?.inMTok : undefined) ??
      Math.max(0, ...models.map((id) => priceOf(id)?.inMTok ?? 0));
    const meta: Record<string, ModelMeta> = {};
    for (const id of models) {
      if (id === 'default') continue;
      const known = this.discoveredModels.get(id.replace(/\[1m\]/i, ''));
      const price = priceOf(id);
      meta[id] = {
        label: known?.displayName,
        contextTokens: known?.contextTokens ?? (/\[1m\]/i.test(id) || /muse-spark/i.test(id) || /(?:fable|sonnet|opus|haiku|mythos|spark)-5\b/i.test(id) ? ONE_M : 200_000),
        inMTok: price?.inMTok,
        outMTok: price?.outMTok,
        priceMult:
          price && anchor > 0 ? Math.round((price.inMTok / anchor) * 100) / 100 : undefined,
      };
    }
    return meta;
  }

  interrupt(): void {
    this.active().interrupt();
  }

  pushLocale(): void {
    this.post({ kind: 'locale', locale: resolveLocale() });
  }

  /** Retries model discovery (e.g. after changing the API key). */
  refreshModels(): void {
    this.discoveryTried = false;
    void this.tryDiscoverModels();
  }

  /** API key da descoberta de modelos, lida do SecretStorage (cifrada). '' se ausente. */
  private async getApiKey(): Promise<string> {
    if (!this.secrets) return '';
    try {
      return (await this.secrets.get(API_KEY_SECRET)) ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Asks the user for the API key (masked input) and writes it to SecretStorage.
   * Empty = removes the key. It re-runs model discovery at the end.
   * Comando `tootega.setApiKey`.
   */
  async setApiKeyInteractive(): Promise<void> {
    if (!this.secrets) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('SecretStorage unavailable — cannot store the API key on this host.'),
      );
      return;
    }
    const current = await this.getApiKey();
    const value = await vscode.window.showInputBox({
      title: vscode.l10n.t('Anthropic API key (model discovery)'),
      prompt: vscode.l10n.t('Stored encrypted in the OS keychain. Leave empty to remove.'),
      password: true,
      value: current,
      ignoreFocusOut: true,
      placeHolder: 'sk-ant-…',
    });
    if (value === undefined) return; // cancelou
    const trimmed = value.trim();
    if (trimmed) {
      await this.secrets.store(API_KEY_SECRET, trimmed);
      void vscode.window.showInformationMessage(vscode.l10n.t('API key saved to the OS keychain.'));
    } else {
      await this.secrets.delete(API_KEY_SECRET);
      void vscode.window.showInformationMessage(vscode.l10n.t('API key removed.'));
    }
    this.refreshModels();
  }

  /** Remove a API key do SecretStorage. Comando `tootega.clearApiKey`. */
  async clearApiKey(): Promise<void> {
    if (this.secrets) await this.secrets.delete(API_KEY_SECRET);
    void vscode.window.showInformationMessage(vscode.l10n.t('API key removed.'));
    this.refreshModels();
  }

  /**
   * One-off migration: the first `systemPrompt.quiet` default reached the model but was too
   * weak to override the CLI's own instinct to summarize its work, so the agent kept narrating
   * even with the box filled. The default was rewritten to a stronger, imperative form. A user
   * who never touched the box has the OLD text persisted, so the new default never reaches them;
   * this rewrites it — but ONLY when the saved value is byte-for-byte the old default, so a real
   * customization is never clobbered. Best-effort, silent.
   */
  async migrateQuietPromptDefault(): Promise<void> {
    const OLD_DEFAULT =
      'Work silently. While executing the task, do not narrate it: no commentary on what you are about to do, what you are doing, or what you have just done, and no running explanation between tool calls. When the work is finished, do not produce a report, a summary, or a list of the changes — state only that it is finished. Answer direct questions normally; this rule is about narration and closing reports, not about replying to the user.';
    try {
      const cfg = this.cfg();
      const inspected = cfg.inspect<string>('systemPrompt.quiet');
      const newDefault = inspected?.defaultValue ?? '';
      // Rewrite only the scopes whose EXPLICIT value is the old default (an untouched user has
      // no explicit value at all — that one already gets the new default for free).
      const scopes: Array<[string | undefined, vscode.ConfigurationTarget]> = [
        [inspected?.globalValue, vscode.ConfigurationTarget.Global],
        [inspected?.workspaceValue, vscode.ConfigurationTarget.Workspace],
        [inspected?.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder],
      ];
      for (const [value, target] of scopes) {
        if (value === OLD_DEFAULT) {
          await cfg.update('systemPrompt.quiet', newDefault, target);
          log(`[quiet] stale default rewritten to the stronger form (scope ${target})`);
        }
      }
    } catch (e) {
      log(`[quiet] default migration failed: ${String(e)}`);
    }
  }

  /**
   * One-off migration: when the old `tootega.apiKey` setting (plain text) has a value,
   * move p/ o SecretStorage e apaga a setting. Best-effort, silencioso.
   */
  async migrateApiKeyFromSettings(): Promise<void> {
    if (!this.secrets) return;
    const legacy = this.cfg().get<string>('apiKey', '').trim();
    if (!legacy) return;
    try {
      if (!(await this.secrets.get(API_KEY_SECRET))) {
        await this.secrets.store(API_KEY_SECRET, legacy);
      }
      // Cleared from all 3 scopes so no plain-text trace is left.
      const cfg = this.cfg();
      await cfg.update('apiKey', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('apiKey', undefined, vscode.ConfigurationTarget.Workspace);
      await cfg.update('apiKey', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
      log('[apiKey] migrada da setting p/ SecretStorage; setting removida');
      this.refreshModels();
    } catch (e) {
      log(`[apiKey] migration failed: ${String(e)}`);
    }
  }

  /** Applies the internal model (tootega.internalModel) to the AI helper. */
  applyInternalModel(): void {
    setInternalModel(this.cfg().get<string>('internalModel', ''));
  }

  /** Recomputes local usage (e.g. after changing the budget in the settings). */
  refreshUsageNow(): void {
    void this.refreshUsage();
  }

  /**
   * A CLI path, the local engine's switch or its server changed. The live processes belong to the
   * old binaries: they go, and the next message respawns each tab, resuming its conversation.
   */
  applyEngineChange(): void {
    this.resolvedPaths.clear();
    // The switch went off: a tab pinned to Tootega would keep talking to the local server with
    // no way back (the picker is gone), so the pin is dropped and the tab falls to Claude.
    if (!tootegaEnabled()) {
      for (const s of this.sessions.values()) {
        if (s.engine() === 'tootega') s.setEngine('claude');
      }
    }
    for (const s of this.sessions.values()) s.stop();
    this.reportCliStatus();
    this.reportAuth();
    this.pushConfig();
  }

  /**
   * A setting that only reaches the engine at spawn changed (`enableTodoTools`, `allowAgents`).
   * It gets to a live tab through a respawn: stopping is enough, the next message resumes the
   * same conversation with the new value (same path as a model switch).
   */
  applySpawnSettingChange(): void {
    for (const s of this.sessions.values()) s.stop();
  }

  /** The engine the Hub last reported on. */
  private reportedEngine?: EngineId;

  /** The Hub is about the active tab's agent: re-reports when a tab switch or a pick changes it. */
  private reportEngineIfChanged(): void {
    if (currentEngine() === this.reportedEngine) return;
    this.reportCliStatus();
    this.reportAuth();
  }

  /** Puts a tab on the agent that owns the conversation it is about to open. */
  private pinEngine(s: Session, engine: EngineId): void {
    if (s.engine() !== engine) {
      s.setEngine(engine);
      this.applyLastChoice(s); // model and effort are the ones of the new agent
    }
    this.applyAccountLimits(s);
  }

  /**
   * A pick in the panel's Agent combo. A conversation belongs to the agent that wrote it, so a
   * tab that has one keeps it and the pick opens a new tab beside it — which is how two agents
   * work at the same time. An empty tab just changes agent.
   *
   * Only ONE tab may be on Tootega at a time, and that is not a UI whim: the
   * local server answers one request at a time AND keeps a single KV cache, so
   * a second tab would both queue behind the first and destroy its prefix
   * cache on every turn — at ~11 tok/s of prefill that is minutes per turn, in
   * both tabs. Slots (M3) are what lifts this.
   */
  private setTabEngine(tabId: string, engine: EngineId): void {
    const s = this.sessions.get(tabId);
    if (!s) return;

    if (engine === 'tootega') {
      // Master switch off: the local engine does not exist here. Guarded in the host, not
      // just in the UI, so a stale message or a leftover override can't spawn `agent.exe`.
      if (!tootegaEnabled()) {
        this.sendConfig();
        return;
      }
      for (const [id, other] of this.sessions) {
        if (id !== tabId && other.engine() === 'tootega') {
          void vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Only one Tootega tab at a time: the local server answers one request at a time and keeps a single cache.',
            ),
          );
          this.sendConfig();
          return;
        }
      }
    }

    if (s.engine() === engine) return;
    if (!this.isRequested(tabId)) rememberEngine(engine);
    if (s.hasConversation() || s.busy) {
      this.openNewTab(engine);
      this.sendConfig();
      return;
    }
    this.pinEngine(s, engine);
    if (this.comboBaseline?.tab === tabId) this.comboBaseline = undefined;
    this.pendingRestart = false; // nothing is running to restart
    log(`tab ${tabId}: engine ${engine}`);
    this.postTabs();
    this.post({ kind: 'stats', stats: s.snapshot() }, tabId);
    this.reportEngineIfChanged();
    if (this.panels.has(tabId)) this.primeCommands(tabId); // the `/` menu is the new agent's
    this.sendConfig();
  }

  /**
   * A default was written in the settings: a choice too, and the latest. What was picked before for
   * the same thing is forgotten, and the tabs with no conversation yet follow the setting.
   */
  applyDefaultsFromSettings(changed: (key: string) => boolean): void {
    const forget = (engines: EngineId[], what: keyof Choice) => {
      for (const e of engines) this.lastChoice.keep(e, { [what]: undefined });
      for (const s of this.sessions.values()) {
        if (!s.hasConversation() && engines.includes(s.engine())) s[`${what}Override`] = undefined;
      }
    };
    if (changed('model')) forget(['claude', 'tootega'], 'model');
    if (changed('effort')) forget(['claude', 'tootega'], 'effort');
    if (changed('permissionMode')) forget(['claude', 'tootega', ...BRIDGED], 'permission');
    for (const e of BRIDGED) {
      if (changed(SPECS[e].modelKey)) forget([e], 'model');
      if (changed(SPECS[e].effortKey)) forget([e], 'effort');
    }
    this.active().stop();
    this.sendConfig();
  }

  /** UI-only prefs (thinking/tool cards/name/verbosity): re-pushes the config without touching the session. */
  pushConfig(): void {
    this.sendConfig();
    if (this.activeTab) this.postTaskTimings(this.activeTab); // verbosity muda o escopo do gauge
  }

  /** Opens the session list in the UI (command/shortcut). */
  openSessions(): void {
    this.post({ kind: 'openSessions' });
    this.sendSessions();
  }

  // Escopo (modelo, effort) p/ segmentar os tempos: prefere o modelo REAL
  // resolved by the CLI (snapshot), falling back to the selected one. Effort: the CLI doesn't
  // echo the level in the stream, so we resolve 'default' to the Cockpit setting and,
  // when still 'default', to the CLI's REAL effortLevel (~/.claude/settings.json) —
  // that way the key doesn't stay on an ambiguous 'default'.
  private timingScope(s: Session): { model: string; effort: string; verbosity: string } {
    const model = s.stats.snapshot().model || s.model() || 'default';
    let effort = s.effort() || 'default';
    const engine = s.engine();
    if (isBridged(engine)) {
      if (effort === 'default') effort = this.bridgedPicker(s, engine).defaultEffort ?? 'default';
      return { model, effort, verbosity: this.cfg().get<string>('verbosity', 'verbose') || 'verbose' };
    }
    if (effort === 'default') effort = this.cfg().get<string>('effort', 'default') || 'default';
    if (effort === 'default') effort = this.defaults.effort || 'default';
    const verbosity = this.cfg().get<string>('verbosity', 'verbose') || 'verbose';
    return { model, effort, verbosity };
  }

  /** Sends the averages of the tab's current scope to the surface(s) (calibrated gauge). */
  private postTaskTimings(tabId: string): void {
    const s = this.sessions.get(tabId) ?? this.active();
    const { model, effort, verbosity } = this.timingScope(s);
    this.post({ kind: 'taskTimings', timings: taskTimingsScoped(model, effort, verbosity) }, tabId);
  }

  // ---- Mensagens vindas do webview ----

  private onWebviewMessage(m: WebviewToHost, webview?: vscode.Webview): void {
    // Any message proves the render is alive: arms the watchdog clock.
    const sk = this.surfaceKey(webview);
    if (sk) {
      this.lastBeat.set(sk, Date.now());
      const g = this.reloadGuard.get(sk);
      if (g && Date.now() - g.at > RELOAD_COOLDOWN_MS) this.reloadGuard.delete(sk); // recuperou: zera o cap
    }
    // Origin session: chat panel -> its session; hub/unbound -> the active one.
    const bound = webview ? this.webviewSession.get(webview) : undefined;
    const srcTab = bound && this.sessions.has(bound) ? bound : this.activeTab;
    const srcSession = (): Session => this.sessions.get(srcTab) ?? this.active();
    switch (m.kind) {
      case 'heartbeat':
        this.startWatchdog(); // idempotente: garante o checador rodando
        break;
      case 'init':
        if (this.tabOrder.length === 0) this.createTab();
        this.startWatchdog();
        this.post({ kind: 'ready', locale: resolveLocale() });
        this.sendConfig();
        this.reportCliStatus();
        void this.tryDiscoverModels();
        this.startUsageTimer();
        this.reportAuth(); // login state for the Sign in/out button
        this.postTaskTimings(bound ?? this.activeTab); // scope averages to calibrate the gauge
        this.autoResumeLast();
        this.postTabs();
        // init = a freshly mounted panel (open/reopen/recreate). It ALWAYS forces a replay
        // of the history, even with the session busy: otherwise reopening a running
        // context would show only the part that arrives after reopening. The deltas in flight
        // append to the repainted history.
        this.justRecreated.delete(bound ?? this.activeTab);
        this.replayTab(bound ?? this.activeTab, true);
        // A context panel whose tab has no session yet still has to hear "history loaded,
        // empty" — replayTab has nothing to send for it. The 'history' openNewTab posts can
        // reach the panel before its page loads and be dropped; the tab then never counted as
        // loaded, and the moment the CLI assigned a sessionId the loader replaced the live
        // conversation. Only to THIS freshly mounted panel: it has nothing on screen to lose,
        // unlike the same tab elsewhere mid-turn. (Cockpit4VS's ReplayTab does the same.)
        if (bound) {
          const bs = this.sessions.get(bound);
          if (bs && !(bs.sessionId ?? bs.resumeId) && webview) {
            this.trySend(webview, { kind: 'history', items: [], tab: bound });
          }
          // After "loaded, empty", or the loader would replace the prompt it is about to show.
          const prompt = this.pendingPrompt.get(bound);
          if (prompt && webview) {
            this.pendingPrompt.delete(bound);
            this.trySend(webview, { kind: 'submitPrompt', text: prompt, tab: bound });
          }
        }
        if (bound) this.primeCommands(bound); // loads slash commands without waiting for the first send
        // Recupera o rascunho/ditado espelhado (ex.: tela branca durante o ditado).
        {
          const draft = this.draftByTab.get(bound ?? this.activeTab);
          if (draft) this.post({ kind: 'draftRestore', text: draft }, bound ?? this.activeTab);
        }
        break;
      case 'sendMessage': {
        // Minimum effort gate: resolved NOW from the CLAUDE.md applicable to the session's
        // working folder (it doesn't live in the config — different folders, different
        // values). Below the minimum and without 'force' → asks for confirmation and does NOT send.
        // Handed over to Remote Control: sending from here would respawn the headless process
        // over a conversation the interactive session already owns.
        const remote = this.remoteTerms.get(srcTab);
        if (remote) {
          remote.show(false); // o terminal é a entrada agora: traz de volta à vista
          this.post(
            {
              kind: 'engineNotice',
              id: `remote-busy:${Date.now()}`,
              text: vscode.l10n.t(
                'This conversation is under Remote Control: type in the terminal, on the phone or at claude.ai/code. Close the terminal to drive it from the Cockpit again.',
              ),
              topic: 'remote_control',
            },
            srcTab,
          );
          break;
        }
        const s = srcSession();
        const cwd = this.workspaceCwd();
        const min = resolveMinEffort(cwd, cwd);
        const eff = this.timingScope(s).effort;
        log(`sendMessage: effort=${eff} minEffort=${min ?? 'none'} force=${!!m.force}`);
        if (
          !m.force &&
          min &&
          eff in EFFORT_RANK &&
          EFFORT_RANK[eff] < (EFFORT_RANK[min] ?? 0)
        ) {
          this.post({ kind: 'effortGate', selected: eff, min }, srcTab);
          break; // blocked: the webview confirms and re-sends with force
        }
        const body = m.text;
        if (!this.tabMeta.get(srcTab)?.title && body.trim()) {
          this.setTabTitle(srcTab, body.replace(/\s+/g, ' ').trim().slice(0, 28));
        }
        // Enviar prompt confirma as escolhas de combo na aba atual: descarta o
        // baseline (there is no pending revert for a new context anymore).
        if (this.comboBaseline?.tab === srcTab) this.comboBaseline = undefined;
        if (this.pendingRestart) {
          // The model/effort/permission change is applied now (restart): the warning goes away.
          this.pendingRestart = false;
          this.sendConfig();
        }
        s.send(body, m.images);
        this.draftByTab.delete(srcTab); // enviado: descarta o rascunho espelhado
        break;
      }
      case 'resolvePaths':
        this.post({
          kind: 'resolvedPath',
          requestId: m.requestId,
          text: m.absPaths.map((p) => this.quoteResolved(p)).join(' '),
        });
        break;
      case 'readClipboardFiles': {
        const paths = readClipboardFiles();
        this.post({
          kind: 'resolvedPath',
          requestId: m.requestId,
          text: paths.map((p) => this.quoteResolved(p)).join(' '),
        });
        break;
      }
      case 'dropFiles': {
        // Dropped from the OS's explorer: the webview never sees the path. It is recovered from
        // the Explorer selection when possible; otherwise a copy is pointed at.
        let paths: string[] = [];
        try {
          paths = resolveDroppedFiles(m.files);
        } catch (e) {
          log(`[drop] could not save the dropped files: ${String(e)}`);
        }
        this.post({ kind: 'resolvedPath', requestId: m.requestId, text: paths.map((p) => this.quoteResolved(p)).join(' ') });
        break;
      }
      case 'interrupt':
        srcSession().interrupt();
        break;
      case 'newSession':
        this.newSession();
        break;
      case 'permissionDecision':
        srcSession().decide(m.requestId, m.decision, m.message);
        break;
      case 'askResponse':
        srcSession().answer(m.requestId, m.answers);
        break;
      case 'setModel':
        this.snapComboBaseline(srcTab);
        srcSession().setModel(m.model);
        this.keepChoice(srcTab, { model: m.model });
        this.saveSessionModel(srcSession()); // persiste por contexto
        this.pendingRestart = true;
        this.sendConfig();
        this.postTaskTimings(srcTab); // novo escopo: recalibra o gauge
        break;
      case 'removeModel': {
        const baseId = m.model.replace(/\[1m\]/i, '');
        const key = baseId.toLowerCase();
        // Só remove modelos que foram adicionados (custom/observados): não apaga o catálogo descoberto real
        // mas a remoção é permitida para qualquer entrada — descoberta recria os oficiais no próximo tryDiscoverModels.
        let removed = false;
        for (const k of [...this.discoveredModels.keys()]) {
          if (k.toLowerCase() === key) {
            this.discoveredModels.delete(k);
            removed = true;
          }
        }
        // Também remove a variante [1m] se existir
        for (const k of [...this.discoveredModels.keys()]) {
          if (k.toLowerCase() === `${key}[1m]`.toLowerCase()) {
            this.discoveredModels.delete(k);
            removed = true;
          }
        }
        // A removed model is no choice for the next conversation either.
        const agent = srcSession().engine();
        if (this.lastChoice.of(agent).model?.replace(/\[1m\]/i, '').toLowerCase() === key) this.lastChoice.keep(agent, { model: undefined });
        // Se a sessão estava pinada no modelo removido, volta para default (mesmo se não estava no catálogo)
        const cur = srcSession().modelOverride;
        let curCleared = false;
        if (cur && cur.replace(/\[1m\]/i, '').toLowerCase() === key) {
          srcSession().setModel('default');
          this.saveSessionModel(srcSession());
          this.pendingRestart = true;
          curCleared = true;
        }
        if (removed) {
          const remaining = [...this.discoveredModels.values()];
          void this.memory.update('modelCatalog', remaining);
        }
        if (removed || curCleared) this.sendConfig();
        break;
      }
      case 'setEffort':
        this.snapComboBaseline(srcTab);
        srcSession().setEffort(m.effort);
        this.keepChoice(srcTab, { effort: m.effort });
        this.saveSessionModel(srcSession()); // persiste por contexto
        this.pendingRestart = true;
        this.sendConfig();
        this.postTaskTimings(srcTab); // novo escopo: recalibra o gauge
        break;
      case 'setPermissionMode':
        this.snapComboBaseline(srcTab);
        srcSession().setPermission(m.mode);
        this.saveSessionModel(srcSession());
        this.keepChoice(srcTab, { permission: m.mode });
        this.pendingRestart = true;
        this.sendConfig();
        break;
      case 'setEngine':
        this.setTabEngine(srcTab, toEngineId(m.engine));
        break;
      case 'renameSession':
        this.renameSession(m.sessionId, m.name);
        break;
      case 'migrateInstructions': {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (folder?.scheme === 'file' && folder.fsPath === m.cwd && webview === this.hubView?.webview) {
          this.sendSessions(migrateInstructions(folder.fsPath));
        } else {
          this.sendSessions();
        }
        break;
      }
      case 'fixSkills':
        if (webview === this.hubView?.webview) this.fixSkills();
        break;
      case 'listSessions':
        this.sendSessions();
        break;
      case 'resumeSession':
        this.openSession(m.sessionId);
        break;
      case 'reloadSession':
        this.reloadSession(m.sessionId);
        break;
      case 'remoteControl':
        this.remoteControl(m.sessionId);
        break;
      case 'deleteSession':
        // Confirmation already done in the webview (elegant modal). Detaches the live tab
        // (releases the handle / prevents recreation) and then deletes the transcript.
        this.detachLiveSessions(m.sessionId);
        {
          const owner = BRIDGED.find((e) => deleteSession(this.workspaceCwd(), m.sessionId, this.engineDir(e)));
          if (owner) this.deleteFromAgent(owner, [m.sessionId]);
          else deleteSession(this.workspaceCwd(), m.sessionId);
        }
        this.sendSessions();
        break;
      case 'deleteAllSessions':
        // Confirmation already done in the webview. Detaches ALL live tabs before
        // deleting — otherwise the open session holds/recreates its .jsonl and it reappears.
        this.detachLiveSessions(undefined, true);
        deleteAllSessions(this.workspaceCwd());
        for (const e of BRIDGED) {
          const ids = listSessions(this.workspaceCwd(), Infinity, this.engineDir(e)).map((s) => s.id);
          deleteAllSessions(this.workspaceCwd(), this.engineDir(e));
          if (ids.length) this.deleteFromAgent(e, ids);
        }
        this.sendSessions();
        break;
      case 'newTab':
        this.openNewTab();
        break;
      case 'closeTab':
        this.closeTab(m.tabId);
        break;
      case 'switchTab':
        this.setActive(m.tabId);
        break;
      case 'openSettings':
        // Single entry point: the command resolves the extension id from the manifest.
        void vscode.commands.executeCommand('tootega.settings');
        break;
      case 'openLink':
        void this.openLink(m.href, m.preview);
        break;
      case 'installCli':
        this.installCli();
        break;
      case 'updateCli':
        this.updateCli();
        break;
      case 'recheckCli':
        this.reportCliStatus();
        this.reportAuth();
        break;
      case 'loginCli':
        this.loginCli();
        break;
      case 'logoutCli':
        this.logoutCli();
        break;
      case 'clearContext': {
        // Limpa o contexto do contexto de origem (conversa nova).
        srcSession().clearConversation();
        this.setTabTitle(srcTab, '');
        this.post({ kind: 'history', items: [] }, srcTab);
        break;
      }
      case 'compactContext':
        // Compacta o contexto via slash command do CLI.
        srcSession().send('/compact');
        break;
      case 'setKeepCacheAlive':
        // Liga/desliga o keep-alive de cache do contexto de origem (persistido).
        srcSession().setKeepCacheAlive(m.value);
        break;
      case 'mentionSearch':
        void this.searchMentions(srcTab, m.requestId, m.query);
        break;
      case 'openDiff':
        void this.openNativeDiff(m.tool, m.input);
        break;
      case 'draftChanged':
        // Mirrors the draft/dictation in the host (survives the renderer's death).
        if (m.text) this.draftByTab.set(srcTab, m.text);
        else this.draftByTab.delete(srcTab);
        break;
      case 'setLocale':
        this.post({ kind: 'locale', locale: m.locale });
        break;
      case 'openEditor':
        this.openInEditor();
        break;
      case 'openFolder':
        // Abre a pasta no gerenciador de arquivos do SO (Explorer/Finder).
        void vscode.env.openExternal(vscode.Uri.file(m.path));
        break;
      case 'saveImage':
        void this.saveImage(m.mediaType, m.data);
        break;
      case 'spellCheck':
        void this.handleSpellCheck(srcTab, m.words);
        break;
      case 'spellSuggest':
        void this.handleSpellSuggest(srcTab, m.requestId, m.word);
        break;
      case 'spellAdd': {
        // Persists into the single per-machine file (preserves the existing dictation data).
        this.getSpeller().addWord(m.word);
        const cur = loadDictionary();
        saveDictionary({ ...cur, spellWords: this.getSpeller().userDict() });
        break;
      }
      case 'taskDuration': {
        // Duration sample: aggregated/persisted segmented by (model, effort,
        // verbosity, type) and returns the current scope's averages to the tab's surface.
        const { model, effort, verbosity } = this.timingScope(srcSession());
        recordTaskTiming(model, effort, verbosity, m.type, m.ms);
        this.postTaskTimings(srcTab);
        break;
      }
      case 'rewind':
        this.rewind(srcTab, m.index);
        break;
      case 'voiceStart':
        log('[voice] start requested by webview');
        void this.startVoice(srcTab, m.language);
        break;
      case 'voiceStop':
        log('[voice] webview requested stop');
        this.stopVoice();
        break;
      case 'voiceCorrect':
        void this.correctVoice(srcTab, m.text);
        break;
      case 'exportMd':
        void this.exportConversation(srcTab, m.markdown, m.html, m.fileName, m.mode);
        break;
      case 'voiceDictGet':
        this.sendVoiceDict(srcTab);
        break;
      case 'voiceDictSave':
        this.saveVoiceDict(srcTab, m.data.terms, m.data.replacements, m.data.spellWords);
        break;
      case 'pluginsRefresh':
        void this.sendPlugins(m.force);
        break;
      case 'mcpRefresh':
        void this.sendMcp(srcSession());
        break;
      case 'skillsRefresh':
        void this.sendSkills(srcSession());
        break;
      case 'skillOverrideSet':
        this.setSkillOverride(m.name, m.value);
        break;
      case 'pluginAction':
        void this.runPluginAction(m.action, m.arg, m.scope);
        break;
      case 'fetchUsage':
        void this.sendUsage(); // hot data: fetches account + limits + breakdown on click
        break;
      case 'enableUsageTracking': {
        // Installs the statusline wrapper (captures the real rate_limits on the next render).
        const r = enableUsageTracking(this.memory);
        const msg =
          r === 'ok'
            ? vscode.l10n.t('Usage tracking enabled. Real limits appear after Claude refreshes the statusline.')
            : r === 'unsupported'
              ? vscode.l10n.t('Live usage tracking is only available on Windows for now.')
              : vscode.l10n.t('Could not enable usage tracking (settings.json could not be updated).');
        void vscode.window.showInformationMessage(msg);
        void this.sendUsage(); // reflete o novo estado de tracking no modal
        break;
      }
      case 'credsLoad':
      case 'credsEnrollBegin':
      case 'credsEnrollConfirm':
      case 'credsAdd':
      case 'credsEdit':
      case 'credsUse':
      case 'credsDelete':
        void this.handleCreds(m);
        break;
    }
  }

  /** Credential vault (TOTP 2FA). Every sensitive action validates the code in the host. */
  private async handleCreds(m: WebviewToHost): Promise<void> {
    const tab = this.activeTab;
    const store = this.creds;
    if (!store) {
      this.post({ kind: 'credsError', message: vscode.l10n.t('Secret storage is unavailable.') }, tab);
      return;
    }
    const sendData = async () => {
      this.post(
        { kind: 'credsData', enrolled: await store.isEnrolled(), items: await store.list() },
        tab,
      );
    };
    try {
      switch (m.kind) {
        case 'credsLoad':
          await sendData();
          break;
        case 'credsEnrollBegin': {
          const setup = await store.beginEnroll();
          this.post({ kind: 'credsSetup', ...setup }, tab);
          break;
        }
        case 'credsEnrollConfirm': {
          const ok = await store.confirmEnroll(m.code);
          this.post({ kind: 'credsResult', ok, action: 'enroll' }, tab);
          if (ok) await sendData();
          break;
        }
        case 'credsAdd': {
          const r = await store.add(m.code, {
            name: m.name,
            username: m.username,
            value: m.value,
            note: m.note,
          });
          this.post(
            { kind: 'credsResult', ok: r.ok, action: 'add', message: r.reason },
            tab,
          );
          if (r.ok) await sendData();
          break;
        }
        case 'credsEdit': {
          const r = await store.edit(m.code, m.id, {
            name: m.name,
            username: m.username,
            value: m.value,
            note: m.note,
          });
          this.post({ kind: 'credsResult', ok: r.ok, action: 'edit', message: r.reason }, tab);
          if (r.ok) await sendData();
          break;
        }
        case 'credsUse': {
          const r = await store.use(m.code, m.id);
          if (!r.ok) {
            this.post({ kind: 'credsResult', ok: false, action: 'use', message: r.reason }, tab);
            break;
          }
          const meta = (await store.list()).find((c) => c.id === m.id);
          this.post(
            { kind: 'credsValue', id: m.id, name: meta?.name ?? '', value: r.value ?? '' },
            tab,
          );
          break;
        }
        case 'credsDelete': {
          const r = await store.remove(m.code, m.id);
          this.post({ kind: 'credsResult', ok: r.ok, action: 'delete', message: r.reason }, tab);
          if (r.ok) await sendData();
          break;
        }
      }
    } catch (e) {
      // Never log values/secrets: only the error's generic message.
      this.post({ kind: 'credsError', message: String((e as Error)?.message ?? e) }, tab);
    }
  }

  /** Saves a pasted image (base64) to disk via VSCode's native dialog. */
  private async saveImage(mediaType: string, data: string): Promise<void> {
    const ext = (mediaType.split('/')[1] || 'png').replace('+xml', '').replace('jpeg', 'jpg');
    const def = `image-${Date.now()}.${ext}`;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(this.workspaceCwd(), def)),
      filters: { [vscode.l10n.t('Images')]: [ext] },
    });
    if (!uri) return; // the user cancelled
    try {
      fs.writeFileSync(uri.fsPath, Buffer.from(data, 'base64'));
    } catch (e) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t('Failed to save image: {0}', String(e)),
      );
    }
  }

  // ---- CLI ----

  private cfg() {
    return vscode.workspace.getConfiguration('tootega');
  }

  // Resolved path per engine: with tabs on different engines, both binaries
  // have to be findable at the same time.
  private resolvedPaths = new Map<EngineId, string>();
  private pathFixed = false; // already tried adding ~/.local/bin to the user's PATH

  /** Caminho efetivo do CLI de um motor (resolvido) — usado p/ spawn/pesquisa/install. */
  private claudePath(engine: EngineId = 'claude'): string {
    return this.resolvedPaths.get(engine) ?? enginePath(engine);
  }

  /** Comando p/ rodar o CLI de um motor num TERMINAL (PATH ou ~/.local/bin fora do PATH).
   *  Without spaces: runs directly (PowerShell and cmd). With spaces: uses the call operator. */
  private cliCmd(engine: EngineId): string {
    const exe = this.claudePath(engine);
    if (!/\s/.test(exe)) return exe;
    return process.platform === 'win32' ? `& "${exe}"` : `"${exe}"`;
  }

  /** Status of the CLI of every agent in use: each panel shows its own tab's, the Hub the active. */
  private reportCliStatus(): void {
    this.reportedEngine = currentEngine();
    const inUse = new Set<EngineId>([this.reportedEngine]);
    for (const s of this.sessions.values()) inUse.add(s.engine());
    for (const engine of inUse) this.reportCli(engine);
  }

  private reportCli(engine: EngineId): void {
    const r = CliProcessManager.resolve(enginePath(engine), engine);
    if (r.ok) this.resolvedPaths.set(engine, r.path);
    else this.resolvedPaths.delete(engine);
    const cockpitVersion = this.cockpitVersion();
    this.post({ kind: 'cliStatus', engine, available: r.ok, version: r.version, error: r.error, cockpitVersion });
    if (r.ok) {
      log(`${engineLabel(engine)} detected: ${r.version} @ ${r.path}`);
      if (engine === 'tootega') return; // ships with its engine: no npm package to compare with
      if (engine === 'claude') this.ensureLocalBinOnPath(r.path); // native installer: ~/.local/bin in the user's PATH
      else void this.discoverBridgedModels(engine);
      // Latest version (npm) in the background → repost with `latest` to flag it as outdated.
      // An agent that is not published there (Antigravity updates itself) has none to compare.
      const pkg = isBridged(engine) ? SPECS[engine].pkg : CLAUDE_PKG;
      if (!pkg) return;
      void getLatestCliVersion(pkg).then((latest) => {
        if (latest) {
          this.post({ kind: 'cliStatus', engine, available: true, version: r.version, latest, cockpitVersion });
        }
      });
    } else {
      log(`${engineLabel(engine)} not found: ${r.error}`);
    }
  }

  /**
   * Makes sure the native installer's dir (~/.local/bin) is in the USER's PATH
   * (Windows). Idempotent, User scope only (it doesn't touch the system PATH). It only
   * acts when claude was resolved from that dir and it isn't in the PATH yet.
   */
  private ensureLocalBinOnPath(exePath: string): void {
    if (process.platform !== 'win32' || this.pathFixed) return;
    const bin = path.dirname(exePath);
    if (!/[\\/]\.local[\\/]bin$/i.test(bin)) return; // only the native installer's dir
    if ((process.env.PATH ?? '').toLowerCase().includes(bin.toLowerCase())) return; // already in the PATH
    this.pathFixed = true;
    const ps =
      `$b='${bin.replace(/'/g, "''")}'; ` +
      `$p=[Environment]::GetEnvironmentVariable('Path','User'); if(-not $p){$p=''}; ` +
      `if(($p -split ';') -notcontains $b){ [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';')+';'+$b), 'User') }`;
    try {
      spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        timeout: 8000,
      });
      log(`Added to user PATH: ${bin}`);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Added Claude to your PATH: {0}. Restart open terminals to use it.', bin),
      );
    } catch (e) {
      log(`PATH update failed: ${String(e)}`);
    }
  }

  /** Runs `claude update` in a visible terminal (the user follows the progress). */
  private updateCli(): void {
    const engine = currentEngine();
    if (isBridged(engine)) {
      const term = vscode.window.createTerminal(`${SPECS[engine].label} · update`);
      term.show();
      term.sendText(SPECS[engine].update);
      return;
    }
    const term = vscode.window.createTerminal('Claude Update');
    term.show();
    term.sendText(`${this.cliCmd('claude')} update`);
  }

  /** This extension's version (read from the bundle's package.json). */
  private cockpitVersion(): string | undefined {
    try {
      const p = path.join(this.extensionUri.fsPath, 'package.json');
      return JSON.parse(fs.readFileSync(p, 'utf8')).version as string;
    } catch {
      return undefined;
    }
  }

  /** On activation: when the CLI is missing, it asks (with consent) and installs. */
  async promptInstallIfMissing(): Promise<void> {
    if (defaultEngine() !== 'claude') return; // this window works on another agent: its tab says what is missing
    const path = this.cfg().get<string>('claudePath', 'claude');
    if (CliProcessManager.detect(path).ok) return;
    const install = vscode.l10n.t('Install');
    const docs = vscode.l10n.t('Documentation');
    const pick = await vscode.window.showWarningMessage(
      vscode.l10n.t('Claude Code CLI not found. The Cockpit needs it to run.'),
      install,
      docs,
    );
    if (pick === install) this.installCli();
    else if (pick === docs) {
      void vscode.env.openExternal(
        vscode.Uri.parse('https://docs.claude.com/en/docs/claude-code/overview'),
      );
    }
  }

  /** Instala o Claude Code CLI globalmente num terminal integrado (guiado). */
  private installCli(): void {
    const engine = currentEngine();
    if (isBridged(engine)) {
      const term = vscode.window.createTerminal(`${SPECS[engine].label} · install`);
      term.show();
      term.sendText(SPECS[engine].install);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Installing {0}… it will be detected automatically when ready. Then use Sign in.', SPECS[engine].label),
      );
      this.pollForCli();
      return;
    }
    const term = vscode.window.createTerminal('Claude Code · install');
    term.show();
    // Official NATIVE installer: it doesn't depend on Node/npm (solves the "npm not
    // recognized" case). It brings Claude Code's own runtime.
    const cmd =
      process.platform === 'win32'
        ? 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"'
        : 'curl -fsSL https://claude.ai/install.sh | bash';
    term.sendText(cmd);
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Installing Claude Code CLI… it will be detected automatically when ready.'),
    );
    this.pollForCli();
  }

  /** After installing: re-probes the CLI (including ~/.local/bin) until it is found; then refreshes. */
  private pollForCli(): void {
    const engine = currentEngine();
    let tries = 0;
    const iv = setInterval(() => {
      tries++;
      const r = CliProcessManager.resolve(enginePath(engine), engine);
      if (r.ok || tries > 60) {
        clearInterval(iv);
        if (r.ok) {
          this.reportCliStatus(); // validates + restores version/latest in the Cockpit
          void vscode.window.showInformationMessage(
            vscode.l10n.t('{0} detected: {1}', engineLabel(engine), r.version ?? ''),
          );
        }
      }
    }, 4000);
  }

  /**
   * Login NATIVO do CLI via OAuth no browser (`claude auth login`, default
   * --claudeai = subscription). A dedicated subcommand drives the flow; there is no need
   * to open the REPL or type /login. The Cockpit never touches credentials.
   */
  loginCli(): void {
    const engine = currentEngine();
    const spec = isBridged(engine) ? SPECS[engine] : undefined;
    const term = vscode.window.createTerminal(spec ? `${spec.label} · login` : 'Claude Code · login');
    term.show();
    // A bridged agent's login replaces one that expired, too — no sign-out needed first.
    term.sendText(spec ? `${this.cliCmd(engine)} ${spec.login}` : `${this.cliCmd('claude')} auth login`); // abre OAuth no browser; --console p/ API billing
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Signing in via your browser. Approve the request, then click "Re-check".'),
    );
    this.scheduleAuthRefresh(); // the flow is asynchronous in the terminal: re-check right after
  }

  /** Native CLI logout (`claude auth logout`) in a terminal. The Cockpit never touches credentials. */
  logoutCli(): void {
    const engine = currentEngine();
    const spec = isBridged(engine) ? SPECS[engine] : undefined;
    const term = vscode.window.createTerminal(spec ? `${spec.label} · logout` : 'Claude Code · logout');
    term.show();
    if (spec && !spec.logout) {
      // No sign-out subcommand (Copilot): the CLI does it from inside a session.
      term.sendText(this.cliCmd(engine));
      void vscode.window.showInformationMessage(
        vscode.l10n.t('{0} signs out from inside its own session: type /logout in the terminal.', spec.label),
      );
      this.scheduleAuthRefresh();
      return;
    }
    term.sendText(spec ? `${this.cliCmd(engine)} ${spec.logout}` : `${this.cliCmd('claude')} auth logout`);
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Signing out in the terminal. Use Sign in when you want to log back in.'),
    );
    this.scheduleAuthRefresh();
  }

  /** Fetches the login state and pushes it to the webview (shows Sign in OR Sign out). */
  reportAuth(): void {
    // The local engine has no account: it is always "logged in", and saying so
    // keeps the Sign in button out of the way.
    const engine = currentEngine();
    if (!engineCaps(engine).account) {
      this.post({ kind: 'auth', engine, loggedIn: true });
      return;
    }
    if (isBridged(engine)) {
      // No answer = not installed (or broken): the CLI status already says so.
      void this.askBridge(engine, 'account').then((a) => {
        if (a) this.post({ kind: 'auth', engine, loggedIn: a.loggedIn });
      });
      return;
    }
    resetAccountKey(); // login/logout may have changed the account → re-resolve the dictionary
    void resolveAccountKey(this.claudePath('claude'));
    void fetchAuthStatus(this.claudePath('claude')).then((a) =>
      this.post({ kind: 'auth', engine, loggedIn: a.loggedIn }),
    );
  }

  /** Re-checa o login algumas vezes (o fluxo de login/logout roda no terminal). */
  private scheduleAuthRefresh(): void {
    for (const ms of [3000, 8000, 15000, 40000]) setTimeout(() => this.reportAuth(), ms);
    // A sign-in can change the models the account has.
    const engine = currentEngine();
    if (isBridged(engine)) setTimeout(() => void this.discoverBridgedModels(engine, true), 40000);
  }

  // ---- util ----

  private post(msg: HostToWebview, tab?: string): void {
    const payload = tab ? { ...msg, tab } : msg;
    // The hub receives everything (it mirrors the global state + the active session).
    this.trySend(this.hubView?.webview, payload);
    if (tab) {
      // Message from one session: only that session's panel.
      this.trySend(this.panels.get(tab)?.webview, payload);
    } else {
      // Global (config/cli/tabs/locale): every chat panel.
      for (const p of this.panels.values()) this.trySend(p.webview, payload);
    }
  }

  private trySend(w: vscode.Webview | undefined, payload: unknown): void {
    if (!w) return;
    try {
      void w.postMessage(payload);
    } catch {
      /* webview descartado */
    }
  }

  private getHtml(webview: vscode.Webview, mode: 'chat' | 'hub' = 'chat', sessionTab?: string): string {
    const base = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'main.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'main.css'));
    // The extension icon for the activity indicator (img in the webview). media/ isn't
    // in localResourceRoots by default — included alongside dist/webview.
    const iconUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'icon.png'));
    const nonce = makeNonce();
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="${resolveLocale()}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Tootega Cockpit</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}">window.__TOOTEGA_VIEW__ = ${JSON.stringify(mode)}; window.__TOOTEGA_SESSION__ = ${JSON.stringify(sessionTab ?? '')}; window.__TOOTEGA_REGION__ = ${JSON.stringify(osRegionLocale())}; window.__TOOTEGA_ICON__ = ${JSON.stringify(iconUri.toString())};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  /** Provider da view na Activity Bar (hub). Mesma bundle, modo 'hub'. */
  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
    };
    view.webview.html = this.getHtml(view.webview, 'hub');
    this.hubView = view;
    this.lastBeat.set(HUB_SURFACE, Date.now());
    dlog('watchdog', 'hub-view montado (resolveWebviewView)');
    const sub = view.webview.onDidReceiveMessage((m: WebviewToHost) =>
      this.onWebviewMessage(m, view.webview),
    );
    const visSub = view.onDidChangeVisibility(() => {
      if (view.visible) this.lastBeat.set(HUB_SURFACE, Date.now()); // shown again: re-arms the clock
    });
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => this.sendSessions());
    view.onDidDispose(() => {
      folders.dispose();
      sub.dispose();
      visSub.dispose();
      this.lastBeat.delete(HUB_SURFACE);
      this.reloadGuard.delete(HUB_SURFACE);
      if (this.hubView === view) this.hubView = undefined;
    });
  }
}

function dedupe(arr: string[]): string[] {
  return Array.from(new Set(arr.filter(Boolean)));
}

/**
 * A short filename slug from a plan's first meaningful line — the first heading when there is
 * one, otherwise the first non-empty line. Lowercased, ASCII words joined by '-', capped so the
 * path stays sane. Empty when the plan has no usable text (the caller then names by timestamp only).
 */
function planSlug(plan: string): string {
  const lines = plan.split('\n').map((l) => l.trim());
  const heading = lines.find((l) => /^#{1,6}\s+/.test(l));
  const first = heading ? heading.replace(/^#{1,6}\s+/, '') : lines.find((l) => l.length > 0) ?? '';
  return first
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
}

// Instruction for the "Generate with AI" option: it produces an organized, coherent document
// from the conversation record. It focuses on the reasoning/decisions and the outcome;
// it omits technical noise. It keeps the conversation's language.
const DOC_PROMPT = [
  'You are a technical editor. From the conversation record below (between a developer and an AI assistant),',
  'write a DOCUMENT in Markdown — organized, high level and coherent — telling the story of the work:',
  'what was asked, what was thought and decided, what was done, WHY and HOW, and the final outcome.',
  'Prioritize the reasoning, the decisions and the motivation. OMIT technical noise (commands, tool output, raw diffs).',
  'Structure it with headings, sections and lists when that helps reading. Be faithful to the content — do not invent.',
  'Write in the SAME language that predominates in the conversation.',
  'Answer ONLY with the document Markdown — no comments, no code fence around the whole thing.',
].join(' ');

/** Unique path: when the file already exists, it inserts -2, -3… before the extension. */
function uniqueFilePath(full: string): string {
  if (!safeExistsSync(full)) return full;
  const dir = path.dirname(full);
  const ext = path.extname(full);
  const base = path.basename(full, ext);
  for (let i = 2; i < 1000; i++) {
    const cand = path.join(dir, `${base}-${i}${ext}`);
    if (!safeExistsSync(cand)) return cand;
  }
  return full;
}

function safeExistsSync(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** Extrai o texto do resultado do `claude -p --output-format json`. Tolerante. */
function extractCliResult(out: string): string | undefined {
  const trimmed = out.trim();
  if (!trimmed) return undefined;
  try {
    const j = JSON.parse(trimmed);
    const arr = Array.isArray(j) ? j : [j];
    for (const o of arr) {
      if (typeof o?.result === 'string' && o.result.trim()) return stripWrappingFence(o.result.trim());
    }
  } catch {
    /* non-JSON: uses the raw text as a fallback */
  }
  return stripWrappingFence(trimmed);
}

/** Removes a code fence wrapping the whole document (```markdown … ```). */
function stripWrappingFence(s: string): string {
  const m = s.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  return m ? m[1] : s;
}

/** LimitWindow (interno) -> UsageBucket (protocolo do modal Usage). */
function toBucket(w?: LimitWindow): UsageBucket | undefined {
  if (!w) return undefined;
  return { usedPct: w.usedPct, resetsAt: w.resetsAt, tokens: w.tokens, usd: w.usd };
}

// The OS REGION locale (date/time format), NOT the UI language.
// On Windows VS Code forces Node's locale to the display language (en),
// so Node's Intl is useless — we read the regional culture via PowerShell
// `(Get-Culture).Name` (= "pt-BR", the same the taskbar uses). Memoized.
let cachedRegion: string | undefined;
function osRegionLocale(): string {
  if (cachedRegion) return cachedRegion;
  let loc = '';
  if (process.platform === 'win32') {
    try {
      const r = spawnSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '[System.Globalization.CultureInfo]::CurrentCulture.Name'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true },
      );
      loc = (r.stdout || '').trim();
    } catch {
      /* fallback abaixo */
    }
  }
  if (!loc) {
    try {
      loc = new Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
      loc = 'en';
    }
  }
  cachedRegion = loc || 'en';
  return cachedRegion;
}

function makeNonce(): string {
  let t = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));
  return t;
}
