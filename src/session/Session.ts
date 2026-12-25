// A conversation runtime: it wraps a CLI process, its statistics and
// all the streaming state. It emits UI messages through a callback (the provider
// tags them with the tab id and forwards them to the webview). Several instances run
// in parallel — one per tab.
import { CliProcessManager } from '../cli/CliProcessManager';
import { isBridged, type BridgedEngine, type EngineId } from '../cli/Engine';
import { StatsAggregator } from '../stats/StatsAggregator';
import { loadStats, saveStats } from '../stats/StatsStore';
import { log, dlog } from '../util/logger';
import type {
  ClaudeEvent,
  AssistantEvent,
  UserEvent,
  ContentBlock,
  ToolUseBlock,
  ToolResultBlock,
} from '../../shared/events';
import { parseContextUsage } from '../cli/ContextUsage';
import { matchSkillBody, skillNamesOnDisk } from '../cli/SkillBodyIndex';
import { parseMcpErrors } from '../cli/McpInventory';
import type { HostToWebview, LimitWindow, SkillOverride } from '../../shared/protocol';
import { randomBytes } from 'crypto';
import { ContextGuard, type GuardConfig } from './ContextGuard';
import { BgOutputTail, parseBgLaunch, type BgOutputSink } from './BgOutputTail';

export interface SessionHooks {
  emit: (msg: HostToWebview) => void;
  onBusy: (busy: boolean) => void;
  onResult: () => void;
  onInteraction: () => void;
  onInit: (model?: string, slashCommands?: string[]) => void;
  onAuthRequired: () => void;
  // The turn ended abnormally: the host locates it and shows the warning in the tab.
  //  - 'aborted': the CLI process died mid-turn (no result).
  //  - 'error':   the CLI reported an error result (the CLI's own text).
  //  - 'transient': drop/stall (the CLI retries); soft warning.
  onTurnError?: (info: { kind: 'aborted' | 'error' | 'transient'; code?: number | null; text?: string }) => void;
  fileText: (tool: string, input: unknown) => string | undefined;
  // Each tool_use (before execution): enables autosaving read/write files.
  onToolUse?: (tool: string, input: unknown) => void;
  // Plan mode (ExitPlanMode): persist the proposed plan as a markdown file under Planing/ at the
  // repo root and open it in the editor. Returns the workspace-relative path written, or undefined
  // when nothing could be saved (no workspace, write error). The approval gate stays in the UI.
  savePlan?: (plan: string) => string | undefined;
  /** Executable for an engine. Without an argument: the window's default. */
  claudePath: (engine?: EngineId) => string;
  cwd: () => string;
  // Default engine of the window, when the tab has no override.
  engine?: () => EngineId;
  engineServer?: () => string | undefined;
  // Bridged tabs: the bundled bridge that is spawned, and where it keeps the conversations.
  bridge?: (engine: BridgedEngine) => { bridgePath: string; transcriptDir: string };
  // Defaults coming from the settings (what 'default' resolves to when there is no override).
  settings: () => {
    model: string;
    effort: string;
    permission: string;
    allowAgents: boolean;
    enableTodoTools?: boolean;
    /** Defaults of the bridged tabs, per agent: a Claude model or effort means nothing there. */
    bridged?: Partial<Record<BridgedEngine, { model?: string; effort?: string }>>;
  };
  // Language (short code: pt, en…) for the agent's questions (AskUserQuestion).
  askLanguage: () => string;
  // Texto do usuário para o system prompt, já expandido (vazio = não injeta).
  // Vale em TODO spawn (inclusive respawn com --resume): se saísse no respawn, a
  // diretiva sumiria no meio da conversa sem ninguém perceber.
  extraSystemPrompt: () => string | undefined;
  // Diretiva "quiet" (settings): vai no início do texto injetado. Vazio = não injeta.
  quietPrompt: () => string | undefined;
  // Context guard settings (save + /compact past the threshold). Absent = guard off.
  contextGuard?: () => GuardConfig;
  // Live output of background commands (run_in_background). Absent = not shown anywhere.
  bgOutput?: BgOutputSink;
}

export class Session {
  cli?: CliProcessManager;
  stats: StatsAggregator;
  resumeId?: string;
  busy = false;
  private compacting = false; // the CLI is condensing the context right now (S11)
  slashCommands: string[] = [];
  sessionId?: string;
  // Latest `system/init` inventory (tools + MCP servers). The MCP panel's source:
  // it says which tools each server exposes — something `claude mcp list` doesn't report.
  lastTools?: string[];
  lastMcpServers?: { name: string; status: string }[];
  // Servers the CLI skipped at config validation (init `mcp_server_errors`, 2.1.219).
  lastMcpErrors?: import('../cli/McpInventory').McpServerError[];
  // Skills anunciadas pelo `system/init` (campo `skills`). Serve para reconhecer
  // um /nome digitado no composer como acionamento de skill.
  lastSkills?: string[];
  // Overrides de listing por skill desta aba. Vão para o CLI via --settings no spawn.
  skillOverrides: Record<string, SkillOverride> = {};
  // `/nome` enviados antes de o init dizer quais nomes são skills.
  private pendingSlashSkills: string[] = [];
  // Engine warnings already shown (the CLI may repeat the same one every turn).
  private noticesSeen = new Set<string>();

  // Background tasks still running (Workflow / tool with run_in_background).
  // The turn that launches them ends (`result` clears busy), but the work goes on;
  // we keep the "running" indicator alive while this map isn't empty.
  // Key = the engine's `task_id`; value = {tool, label} shown to the user.
  //
  // The source of truth is the stream's `system` events (`background_tasks_changed`,
  // `task_started`, `task_updated`, `task_notification`). It can NOT be deduced from the
  // `<task-notification>` text: when a task finishes with a turn in flight, the CLI queues
  // the notification and it never reaches stdout as a message — only the `system` event arrives.
  private bgTasks = new Map<string, { tool: string; label: string }>();

  // tool_use id → tool name, to name the task when `task_started` arrives
  // (the event brings the tool_use id, not the name). It only keeps what can still become a task.
  private toolNames = new Map<string, string>();
  // tool_use id → the command it runs (Bash/PowerShell `command`), echoed as the first line of
  // the task's terminal so it reads like one.
  private toolCommands = new Map<string, string>();
  // task id → command, once `task_started` tied the task to its tool_use.
  private bgCommands = new Map<string, string>();

  // Follows the `.output` file the engine writes for each background command and hands the new
  // bytes to `hooks.bgOutput` (see BgOutputTail.ts). `bgBegun` = tasks the sink already knows.
  private bgOutput = new BgOutputTail((id, chunk) => this.bgWrite(id, chunk));
  private bgBegun = new Set<string>();

  // PER-TAB overrides (in memory). Empty = uses the settings default.
  // Engine of THIS tab. Per tab and not global because agents side by side is the
  // intended use: different processes, nothing shared between them.
  engineOverride?: EngineId;
  /** Empty history already announced for this tab (local engine only). */
  private historyAnnounced = false;
  modelOverride?: string;
  effortOverride?: string;
  permissionOverride?: string;

  // Streaming state
  private currentAssistantId?: string;
  private streamedText = new Set<string>();
  private blockKind = new Map<number, string>();
  private toolBuffers = new Map<number, { id: string; name: string; json: string }>();
  private emittedTools = new Set<string>();
  // Subagent parents whose text arrived via partial deltas — so the later full `assistant`
  // event isn't emitted a second time (same guard as `streamedText` for the main agent).
  private subagentStreamed = new Set<string>();
  private pendingPerm = new Map<string, { tool: string; input: unknown; suggestions?: unknown[] }>();

  // Saves the state and compacts when the context passes the threshold (see ContextGuard.ts).
  private guard: ContextGuard;

  constructor(private hooks: SessionHooks) {
    this.stats = this.newStats();
    this.guard = new ContextGuard(
      {
        send: (text, newTurn) => this.guardSend(text, newTurn),
        notify: (n) => this.emit({ kind: 'contextGuard', ...n }),
        nonce: () => randomBytes(4).toString('hex'),
        log: (m) => log(`[session] ${m} (${this.sessionId ?? this.resumeId ?? '?'})`),
      },
      () => {
        const c = this.hooks.contextGuard?.() ?? { enabled: false, threshold: 0.8 };
        // The local engine has no Claude `/compact`: the guard would ask for something it can't do.
        return this.engine() === 'tootega' ? { ...c, enabled: false } : c;
      },
    );
  }

  /**
   * Carries out a guard message. `newTurn`: the session is idle, so the message opens a turn and
   * is accounted for as one (busy + stopwatch) — exactly like send(). Otherwise a turn is running
   * and the message rides inside it: the CLI hands it to the model at the next tool boundary,
   * and the turn still ends in ONE `result`, so nothing here may count a second turn.
   */
  private guardSend(text: string, newTurn: boolean): void {
    if (newTurn) {
      this.ensureCli();
      this.setBusy(true);
      this.stats.beginTurn();
    }
    if (!this.cli) return;
    log(`[session] guard -> CLI (${newTurn ? 'new turn' : 'mid-turn'}): ${text.split('\n')[0].slice(0, 120)}`);
    this.cli.sendUserMessage(text);
  }

  /**
   * Agregador com o reconhecedor de skill por corpo já ligado: hooks injetam contexto sem
   * emitir `tool_use Skill`, e essa é a única forma de saber QUAL skill entrou por ali.
   * A lista do `system/init` é a fonte boa, mas o hook de SessionStart chega antes dele —
   * até lá vale o que existe em disco.
   */
  private newStats(): StatsAggregator {
    const stats = new StatsAggregator(0);
    stats.setSkillBodyResolver((text) => {
      const cwd = this.hooks.cwd();
      return matchSkillBody(text, this.lastSkills ?? skillNamesOnDisk(cwd), cwd);
    });
    return stats;
  }

  // ---- lifecycle ----

  // Effective values (tab override ?? settings default).
  engine(): EngineId {
    return this.engineOverride ?? this.hooks.engine?.() ?? 'claude';
  }
  /** A conversation exists (live or on disk). It belongs to the engine that wrote it. */
  hasConversation(): boolean {
    return !!(this.sessionId ?? this.resumeId);
  }
  /**
   * Changing engine changes which program answers, and no engine knows another's conversations,
   * models, commands or skills: the tab starts over. The host only does this to a tab with no
   * conversation yet (see setTabEngine).
   */
  setEngine(v: EngineId): void {
    if (this.engine() === v) return;
    this.clearConversation();
    this.engineOverride = v;
    this.modelOverride = undefined;
    this.effortOverride = undefined;
    this.slashCommands = [];
    this.lastSkills = undefined;
    this.lastTools = undefined;
    this.lastMcpServers = undefined;
    this.lastMcpErrors = undefined;
  }

  model(): string {
    if (this.modelOverride) return this.modelOverride;
    const s = this.hooks.settings();
    const e = this.engine();
    return isBridged(e) ? (s.bridged?.[e]?.model ?? 'default') : s.model;
  }
  effort(): string {
    if (this.effortOverride) return this.effortOverride;
    const s = this.hooks.settings();
    const e = this.engine();
    return isBridged(e) ? (s.bridged?.[e]?.effort ?? 'default') : s.effort;
  }
  permission(): string {
    return this.permissionOverride ?? this.hooks.settings().permission;
  }
  /** Subagents and workflows (`tootega.allowAgents`): a setting only, off by default. */
  allowAgents(): boolean {
    return this.hooks.settings().allowAgents;
  }

  setModel(m: string): void {
    this.modelOverride = m;
    this.stop();
  }
  setEffort(e: string): void {
    this.effortOverride = e;
    this.stop();
  }
  setPermission(p: string): void {
    this.permissionOverride = p;
    this.stop();
  }

  ensureCli(): void {
    if (this.cli) return;
    const model = this.model();
    const effort = this.effort();
    const engine = this.engine();
    this.stats.unpriced = isBridged(engine);
    this.cli = new CliProcessManager({
      claudePath: this.hooks.claudePath(engine),
      cwd: this.hooks.cwd(),
      engine,
      server: engine === 'tootega' ? this.hooks.engineServer?.() : undefined,
      ...(isBridged(engine) ? this.hooks.bridge?.(engine) : undefined),
      model: model && model !== 'default' ? model : undefined,
      effort: effort && effort !== 'default' ? effort : undefined,
      permissionMode: this.permission(),
      // Blocks subagents/workflows when off (token saving).
      disallowedTools: this.allowAgents() ? undefined : ['Task', 'Workflow'],
      // Com agentes liberados, encaminha o texto dos subagentes p/ mostrá-lo no card do Task.
      forwardSubagentText: this.allowAgents(),
      enableTodoTools: this.hooks.settings().enableTodoTools,
      // resumeId ?? sessionId: a defense against any path that knows the
      // sessionId but hasn't pinned the resumeId — avoids a spawn without --resume
      // (which would duplicate the context). clearConversation() clears both for a new conversation.
      resumeSessionId: this.resumeId ?? this.sessionId,
      askLanguage: this.hooks.askLanguage(),
      extraSystemPrompt: this.hooks.extraSystemPrompt(),
      quietPrompt: this.hooks.quietPrompt(),
      // 'on' é o default do CLI: mandar não muda nada e só suja o --settings.
      skillOverrides: Object.fromEntries(
        Object.entries(this.skillOverrides).filter(([, v]) => v !== 'on'),
      ),
    });
    this.cli.on('event', (e: ClaudeEvent) => this.onCliEvent(e));
    this.cli.on('stderr', (t: string) => {
      log(`[cli stderr] ${t.trim()}`);
      // A bridged agent logs auth noise on stderr even when it goes on to answer; when it
      // matters, the turn itself fails with the way out in its text.
      if (!isBridged(this.engine()) && isAuthError(t)) this.hooks.onAuthRequired();
    });
    this.cli.on('exit', (code) => {
      log(`CLI exited (${code})`);
      // Death mid-turn (busy still on = it wasn't stop()/interrupt(),
      // which clear busy first): the process aborted without emitting `result`. Without a warning the
      // indicator disappears and the user thinks it is still running. Finish and warn.
      const abortedMidTurn = this.busy;
      this.guard.reset(); // the process a guard run was talking to is gone
      if (abortedMidTurn) {
        if (this.currentAssistantId) this.emit({ kind: 'assistantDone', id: this.currentAssistantId });
        this.stats.endTurn();
        this.persist();
        this.resetStreamingState();
      }
      this.setBusy(false);
      this.resetBgTasks(); // processo morto → nenhuma tarefa em background sobrevive
      if (abortedMidTurn) {
        this.hooks.onTurnError?.({ kind: 'aborted', code });
        this.emit({ kind: 'stats', stats: this.stats.snapshot() });
      }
    });
    this.cli.start();
  }

  send(text: string, images?: { mediaType: string; data: string }[]): void {
    this.ensureCli();
    this.setBusy(true);
    this.stats.beginTurn(); // stopwatch of the active execution time (excludes idleness)
    // State BEFORE the turn: mainly the cache (age/life), to understand what
    // each prompt finds (warm vs. cold cache = re-paying the cacheWrite).
    const s = this.stats.snapshot();
    const cacheState =
      s.cacheExpiresInMs == null
        ? 'frio (sem turno anterior)'
        : s.cacheAlive
          ? `quente, expira em ${(s.cacheExpiresInMs / 60_000).toFixed(1)}m (idade ${((s.cacheAgeMs ?? 0) / 60_000).toFixed(1)}m)`
          : `VENCIDO há ${((-(s.cacheExpiresAt ?? 0) + Date.now()) / 60_000).toFixed(1)}m → re-cache neste turno`;
    log(
      `[session] send (${this.sessionId ?? this.resumeId ?? 'nova'}): ${text.length} chars, ${images?.length ?? 0} img | ` +
        `ctx=${s.contextUsed}/${s.contextLimit} | cache: ${cacheState} | ` +
        `hit=${(s.cacheHitRate * 100).toFixed(0)}%${s.lastTurnHitRate != null ? ` (últ. ${(s.lastTurnHitRate * 100).toFixed(0)}%)` : ''} read=${s.cacheReadTokens} write=${s.cacheCreateTokens} resets=${s.cacheResetCount ?? 0} | ` +
        `custo=$${s.sessionCostUsd.toFixed(4)}${s.costIsEstimate ? '~' : ''} turnos=${s.turnCount ?? 0}`,
    );
    this.noteSlashSkill(text);
    this.cli!.sendUserMessage(text, images);
  }

  /**
   * `/nome` de uma skill conhecida = acionamento pelo USUÁRIO. Provado na Fase 1: esse
   * caminho NÃO emite nada no stream (nem tool_use, nem system) — o corpo é injetado em
   * silêncio. Como fomos nós que enviamos, marcamos aqui. Sem tokens: o engine não informa.
   */
  private noteSlashSkill(text: string): void {
    const m = /^\/([A-Za-z0-9_:-]+)/.exec(text.trim());
    if (!m) return;
    const name = m[1];
    // O init (que traz a lista de skills) só chega DEPOIS da primeira mensagem: numa aba
    // nova ainda não sabemos se `/foo` é skill. Guarda e confirma quando o init chegar —
    // sem isso, um /skill como primeira mensagem da aba nunca era marcado.
    if (!this.lastSkills) {
      this.pendingSlashSkills.push(name);
      return;
    }
    if (this.lastSkills.includes(name)) this.stats.markSkillActive(name, 'user');
  }

  /** Resolve os `/nome` enviados antes de o init revelar quais são skills. */
  private resolvePendingSlashSkills(): void {
    if (this.pendingSlashSkills.length === 0) return;
    const pending = this.pendingSlashSkills;
    this.pendingSlashSkills = [];
    for (const name of pending) {
      if (this.lastSkills?.includes(name)) this.stats.markSkillActive(name, 'user');
    }
  }

  interrupt(): void {
    this.guard.onUserInterrupt(); // Stop also stops a guard run: nothing is compacted after it
    this.cli?.interrupt();
    this.stats.endTurn();
    this.persist();
    this.setBusy(false);
    this.resetBgTasks(); // interromper mata o processo → tarefas em background morrem
    dlog('session', `interrupt (${this.sessionId ?? '?'})`);
  }

  /** Stops the process; keeps the statistics. The next message respawns it. */
  stop(): void {
    // A guard run belongs to this process: a respawn (model/effort change, new conversation)
    // must not inherit a half-done save or compaction.
    this.guard.reset();
    this.resetStreamingState();
    this.pendingPerm.clear();
    this.stats.endTurn(); // closes the turn in flight (idle time after it isn't counted)
    this.persist();
    if (this.cli) dlog('session', `stop (${this.sessionId ?? this.resumeId ?? '?'})`);
    this.cli?.stop();
    this.cli = undefined;
    this.setBusy(false);
    this.resetBgTasks();
  }

  /** Clears the conversation entirely (new/resume): also resets the statistics. */
  clearConversation(): void {
    this.stop();
    this.sessionId = undefined;
    // Also clears the resumeId: a REALLY new conversation. Without this, after "clear
    // context" on a resumed session the next send() would respawn with --resume of the
    // old session (it wouldn't clear) — and the init pinning would keep that id glued on.
    this.resumeId = undefined;
    this.stats = this.newStats();
    // A new conversation gets a new session id, and the webview goes back to
    // waiting for history — so it has to be announced again.
    this.historyAnnounced = false;
  }

  resume(sessionId: string): void {
    this.clearConversation();
    this.resumeId = sessionId;
    // Hydrates the persisted accumulators: the session KEEPS being coherent (the CLI doesn't
    // re-emit the usage of old turns on --resume).
    const persisted = loadStats(sessionId);
    if (persisted) this.stats.hydrate(persisted);
    this.stats.markReopen(); // contador de reaberturas do contexto
    const snap = this.stats.snapshot();
    dlog(
      'session',
      `resume ${sessionId}: ${persisted ? 'hidratado' : 'sem stats salvos'}, reopen=${snap.reopenCount}, ctx=${snap.contextUsed}, turnos=${snap.turnCount}, cacheAlive=${snap.cacheAlive ?? false}`,
    );
    this.emit({ kind: 'stats', stats: this.stats.snapshot() }); // restaura a barra de imediato
    this.emitTimeline();
  }

  /** Persists this session's statistics (debounced/atomic). Requires a sessionId. */
  private persist(): void {
    const id = this.sessionId ?? this.resumeId;
    if (id) saveStats(this.stats.serialize(id, this.hooks.cwd()));
  }

  /**
   * Keep-alive ping through this session's LIVE CLI (not through a parallel --resume, which
   * would conflict with the open process). It reuses the normal turn flow: the
   * `result` stops the stopwatch and persists lastTurnTs → restarting the cache life.
   * Returns false when busy (a turn in progress already keeps the cache warm).
   */
  keepAlivePing(): boolean {
    if (this.busy) return false;
    this.ensureCli();
    this.setBusy(true);
    this.stats.beginTurn();
    dlog('session', `keep-alive ping (${this.sessionId ?? this.resumeId ?? '?'})`);
    this.cli!.sendUserMessage('keep-alive: answer only "ok". Do not use tools and do not change files.');
    return true;
  }

  /** Turns this context's cache keep-alive on/off and persists the state. */
  setKeepCacheAlive(value: boolean): void {
    this.stats.setKeepCacheAlive(value);
    this.persist();
    this.emit({ kind: 'stats', stats: this.stats.snapshot() });
    dlog('session', `keepCacheAlive=${value} (${this.sessionId ?? this.resumeId ?? '?'})`);
  }

  /** Sends the timeline/compactions (heavy) — per turn, not per token. */
  private emitTimeline(): void {
    const { timeline, compactions } = this.stats.timelineSnapshot();
    this.emit({ kind: 'statsTimeline', timeline, compactions });
  }

  applyLimits(limits: { fiveHour?: LimitWindow; sevenDay?: LimitWindow }, source: 'real' | 'estimate'): void {
    this.stats.setLimits(limits, source);
  }

  snapshot() {
    return this.stats.snapshot();
  }

  // ---- Skills ----

  /**
   * Relê os metadados de skills via `get_context_usage` (control_request). É cálculo
   * local do engine: NÃO cria turno, não gasta token e não entra no transcript. Sem CLI
   * vivo não faz nada — spawnar só para ler inflaria a conta com um processo à toa.
   */
  async refreshSkills(): Promise<void> {
    if (!this.cli?.isRunning()) return;
    const info = parseContextUsage(await this.cli.requestControl('get_context_usage'));
    if (!info) return; // CLI sem o subtype / payload em formato novo: mantém o que já havia
    this.stats.applyContextUsage(info);
    this.emit({ kind: 'stats', stats: this.stats.snapshot() });
  }

  /**
   * Define o override de listing de uma skill. O efeito é real (o listing encolhe), mas
   * só vale a partir do próximo spawn: para o CLI, isso é settings de inicialização.
   * O stop() faz o respawn silencioso com --resume no próximo send — o mesmo caminho
   * usado na troca de modelo/effort. O contexto já carregado é preservado: um corpo de
   * skill que já entrou NÃO sai daqui.
   */
  setSkillOverride(name: string, value: SkillOverride): void {
    if (value === 'on') delete this.skillOverrides[name];
    else this.skillOverrides[name] = value;
    this.stats.setSkillOverrides(this.skillOverrides);
    this.stop();
    this.emit({ kind: 'stats', stats: this.stats.snapshot() });
    dlog('session', `skillOverride ${name}=${value}`);
  }

  /** Re-sends this session's timeline/compactions (when switching/opening the tab). */
  sendTimeline(): void {
    this.emitTimeline();
  }

  // ---- control protocol (permission / AskUserQuestion) ----

  decide(requestId: string, decision: 'allow' | 'deny' | 'allow_always', message?: string): void {
    const pend = this.pendingPerm.get(requestId);
    this.pendingPerm.delete(requestId);
    if (pend?.tool) {
      // On denials, records the reason (the user's feedback) in the denial log.
      this.stats.recordDecision(pend.tool, decision, decision === 'deny' ? message : undefined);
      this.emit({ kind: 'stats', stats: this.stats.snapshot() });
    }
    if (decision === 'deny') {
      // `message` = the user's feedback (e.g. notes in editable plan mode).
      this.cli?.sendControlResponse(requestId, {
        behavior: 'deny',
        message: message?.trim() || 'Denied by user',
      });
      return;
    }
    const resp: Record<string, unknown> = { behavior: 'allow', updatedInput: pend?.input ?? {} };
    if (decision === 'allow_always' && pend?.suggestions?.length) {
      resp.updatedPermissions = pend.suggestions;
    }
    this.cli?.sendControlResponse(requestId, resp);
  }

  answer(requestId: string, answers: Record<string, string>): void {
    const pend = this.pendingPerm.get(requestId);
    this.pendingPerm.delete(requestId);
    const base = (pend?.input as Record<string, unknown>) ?? {};
    this.cli?.sendControlResponse(requestId, {
      behavior: 'allow',
      updatedInput: { ...base, answers },
    });
  }

  // ---- internals ----

  private setBusy(b: boolean): void {
    this.busy = b;
    // A turn that ends without a boundary (interrupted, or an error while compacting) must not
    // leave the indicator lit — nothing is being condensed after the turn is over.
    if (!b) this.setCompacting(false);
    this.hooks.onBusy(b);
  }

  /** Announces (once) that the CLI is condensing the context — the `compacting` status repeats. */
  private setCompacting(active: boolean): void {
    if (this.compacting === active) return;
    this.compacting = active;
    this.emit({ kind: 'compaction', active });
  }

  /**
   * Seals the compaction with what the CLI measured: `compact_metadata` gives the trigger, the
   * size before and (when it knows it) after. Shape-tolerant — a version that stops sending a
   * field just makes that number disappear from the banner.
   */
  private emitCompactBoundary(meta: any): void {
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    this.emit({
      kind: 'compaction',
      active: false,
      pre: num(meta?.pre_tokens ?? meta?.preTokens),
      post: num(meta?.post_tokens ?? meta?.postTokens),
      trigger: typeof meta?.trigger === 'string' ? meta.trigger : undefined,
      durationMs: num(meta?.duration_ms ?? meta?.durationMs),
    });
  }

  /** Inserts or refines it (`task_started` arrives later and knows the real tool). */
  private addBgTask(id: string, tool: string, label: string): void {
    const cur = this.bgTasks.get(id);
    if (cur && cur.tool === tool && cur.label === label) return;
    this.bgTasks.set(id, { tool, label });
    this.emitBackground();
  }

  private clearBgTask(id: string): void {
    if (!this.bgTasks.delete(id)) return;
    this.emitBackground();
  }

  /**
   * `background_tasks_changed` brings the COMPLETE list of what is running now — it is the source of
   * truth. Reconcile against it: whatever died disappears (including tasks killed by the
   * agent, which emit no notification) and whatever the UI didn't see being born appears (e.g. a session
   * resumed with a task already in progress).
   */
  private syncBgTasks(tasks: any[]): void {
    const live = new Map<string, any>();
    for (const t of tasks) if (t?.task_id != null) live.set(String(t.task_id), t);
    let changed = false;
    for (const id of [...this.bgTasks.keys()]) {
      if (!live.has(id)) {
        const label = this.bgTasks.get(id);
        this.bgTasks.delete(id);
        // Killed tasks emit no notification: this is the only place they end.
        void this.finishBgOutput(id, 'killed', undefined, label);
        changed = true;
      }
    }
    for (const [id, t] of live) {
      if (this.bgTasks.has(id)) continue;
      this.bgTasks.set(id, { tool: taskTool(t.task_type), label: String(t.description ?? id) });
      changed = true;
    }
    if (changed) this.emitBackground();
  }

  /** Clears the background state (session stop/cleanup). */
  private resetBgTasks(): void {
    this.toolNames.clear();
    this.toolCommands.clear();
    this.bgOutput.stopAll();
    for (const id of this.bgBegun) this.hooks.bgOutput?.end(id, { status: 'killed' });
    this.bgBegun.clear();
    this.bgCommands.clear();
    if (this.bgTasks.size === 0) return;
    this.bgTasks.clear();
    this.emitBackground();
  }

  /** Tells the sink about a task the first time there is something to show for it. */
  private bgBegin(id: string, known?: { tool: string; label: string }): void {
    if (this.bgBegun.has(id) || !this.hooks.bgOutput) return;
    const t = known ?? this.bgTasks.get(id) ?? { tool: 'Bash', label: id };
    this.bgBegun.add(id);
    this.hooks.bgOutput.begin(id, { tool: t.tool, label: t.label, command: this.bgCommands.get(id) });
  }

  private bgWrite(id: string, chunk: string): void {
    this.bgBegin(id, this.bgEnding.get(id));
    this.hooks.bgOutput?.write(id, chunk);
  }

  // Tasks being drained after they left `bgTasks` — their name is still needed if the sink
  // only hears of them now (a task too quick to have been followed live).
  private bgEnding = new Map<string, { tool: string; label: string }>();

  /**
   * Last read of a finished task's output, then its verdict. `task_updated` and
   * `task_notification` both end a task — the first one drains the file, the second only
   * carries the exit code (in its summary), so the verdict goes out once, with the code.
   */
  private async finishBgOutput(id: string, status: string, s: any, known?: { tool: string; label: string }): Promise<void> {
    if (known) this.bgEnding.set(id, known);
    const path = typeof s?.output_file === 'string' ? s.output_file : undefined;
    await this.bgOutput.finish(id, path);
    const code = /exit code (-?\d+)/i.exec(String(s?.summary ?? ''))?.[1];
    // Wait for the event that knows the exit code; `killed`/`stopped` never get one. If it
    // does not come (it is not guaranteed), close the terminal's story without the code.
    if (code === undefined && s?.subtype === 'task_updated' && (status === 'completed' || status === 'failed')) {
      setTimeout(() => void this.finishBgOutput(id, status, undefined), 3000);
      return;
    }
    this.bgEnding.delete(id);
    this.bgCommands.delete(id);
    if (!this.bgBegun.delete(id)) return;
    this.hooks.bgOutput?.end(id, { status, exitCode: code !== undefined ? Number(code) : undefined });
  }

  private emitBackground(): void {
    const tasks = [...this.bgTasks.entries()].map(([id, v]) => ({ id, tool: v.tool, label: v.label }));
    this.emit({ kind: 'background', tasks });
  }

  private emit(msg: HostToWebview): void {
    this.hooks.emit(msg);
  }

  private onCliEvent(ev: ClaudeEvent): void {
    // Subagent event (--forward-subagent-text): tagged with parent_tool_use_id. Route its
    // text to the launching Task card and stop here — it must NOT reach the main bubble nor
    // stats (subagent cost stays sourced from the authoritative result total / 7d breakdown,
    // so the live counters don't change from what they were without forwarding).
    const parentId = (ev as any).parent_tool_use_id;
    if (typeof parentId === 'string' && parentId && ev.type !== 'control_request') {
      // A subagent's permission prompt (`control_request`) MUST still reach the normal
      // handler — only its narration (assistant/stream/user/result) is diverted here.
      this.onSubagentEvent(parentId, ev);
      return;
    }
    const snap = this.stats.ingest(ev);
    this.emit({ kind: 'stats', stats: snap });
    // Every API call (also mid-turn) carries the real prompt size: that is where the guard
    // measures, not only at the end of the turn — one turn can be the whole problem.
    if (ev.type === 'stream_event' && (ev as any).event?.type === 'message_start') {
      this.guard.onApiCall();
      this.guard.onContext(snap.contextUsed, snap.contextLimit, this.busy, this.compacting);
    }
    // Corpo de skill que acabou de entrar no contexto: vira selo no card do Skill.
    for (const load of this.stats.takeSkillLoads()) {
      this.emit({ kind: 'skillLoaded', toolUseId: load.toolUseId, name: load.name, tokens: load.tokens });
    }
    // Contexto injetado por hook: não tem card para selar, então é item próprio.
    for (const h of this.stats.takeHookLoads()) {
      this.emit({ kind: 'hookInjected', hook: h.hook, event: h.event, skill: h.skill, tokens: h.tokens });
    }

    switch (ev.type) {
      case 'system': {
        const s = ev as any;
        if (s.subtype === 'background_tasks_changed') {
          this.syncBgTasks(Array.isArray(s.tasks) ? s.tasks : []);
          break;
        }
        if (s.subtype === 'task_started') {
          const tool = this.toolNames.get(s.tool_use_id) ?? taskTool(s.task_type);
          this.toolNames.delete(s.tool_use_id);
          const command = this.toolCommands.get(s.tool_use_id);
          this.toolCommands.delete(s.tool_use_id);
          if (command) this.bgCommands.set(String(s.task_id), command);
          this.addBgTask(String(s.task_id), tool, String(s.description ?? s.task_id));
          break;
        }
        if (s.subtype === 'task_notification' || s.subtype === 'task_updated') {
          // Any state other than `running` = the task is gone (finished,
          // failed, killed by the agent). `background_tasks_changed` covers this too,
          // but closing here avoids depending on the order between the two events.
          const status = String(s.status ?? s.patch?.status ?? '');
          if (status && status !== 'running') {
            const id = String(s.task_id);
            const known = this.bgTasks.get(id);
            this.clearBgTask(id);
            void this.finishBgOutput(id, status, s, known);
          }
          // Task finished with the session idle: the CLI opens a turn on its own
          // to react to the notification. Without marking busy, that turn's `result` would fall into
          // the "stray/replay" discard and wouldn't be counted. A killed task (`stopped`/
          // `killed`) generates no turn — marking busy there would leave the spinner stuck.
          if (s.subtype === 'task_notification' && !this.busy && (status === 'completed' || status === 'failed')) {
            this.setBusy(true);
            this.stats.beginTurn();
          }
          break;
        }
        // Compaction stopped being a silent pause: the CLI reports it while it happens
        // (`status: compacting`, repeated every 30s) and seals it with `compact_boundary`
        // carrying how much context was condensed. 2.1.224 started showing both to its own
        // attached clients; here they are the S11 event and the reason the turn stalls.
        if (s.subtype === 'status') {
          const status = String(s.status ?? '');
          if (status === 'compacting') this.setCompacting(true);
          else if (s.compact_result !== undefined || s.compact_error !== undefined) {
            this.setCompacting(false);
            // The only trustworthy verdict on a compaction: a blocked one still ends the turn
            // with a successful `result` (measured with a PreCompact hook).
            const ok = s.compact_result === 'success' && !s.compact_error;
            this.guard.onCompactStatus(ok, s.compact_error ? String(s.compact_error) : undefined);
          }
          break;
        }
        if (s.subtype === 'compact_boundary') {
          this.setCompacting(false);
          const meta = s.compact_metadata ?? s.compactMetadata;
          this.emitCompactBoundary(meta);
          const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
          this.guard.onCompactBoundary(
            typeof meta?.trigger === 'string' ? meta.trigger : undefined,
            n(meta?.pre_tokens ?? meta?.preTokens),
            n(meta?.post_tokens ?? meta?.postTokens),
          );
          break;
        }
        const notice = engineNotice(s);
        if (notice) {
          // Once per session per warning: the CLI may repeat it every turn.
          if (!this.noticesSeen.has(notice.id)) {
            this.noticesSeen.add(notice.id);
            this.emit({ kind: 'engineNotice', ...notice });
          }
          break;
        }
        // A bridge learns the window with the first usage, around the init.
        if (s.subtype === 'context_window') {
          if (typeof s.context_window === 'number') this.stats.setContextLimit(s.context_window);
          break;
        }
        if (s.subtype === 'init') {
          if (Array.isArray(s.slash_commands)) this.slashCommands = s.slash_commands;
          // Stores the init inventory: the MCP panel needs it at any moment,
          // not only at the instant the event goes by.
          this.lastTools = Array.isArray(s.tools) ? s.tools : undefined;
          this.lastMcpServers = Array.isArray(s.mcp_servers) ? s.mcp_servers : undefined;
          this.lastMcpErrors = parseMcpErrors(s.mcp_server_errors);
          // `skills` existe desde 2.1.x; ausente em versões antigas → segue sem o painel.
          this.lastSkills = Array.isArray(s.skills) ? s.skills.filter((x: unknown) => typeof x === 'string') : undefined;
          // Engine that knows its own window says so (the Tootega agent reads it
          // from the server it talks to). Without this the meter would show the
          // Claude default of 200K over a context that is really 16K, and the
          // bar would never leave 1%.
          if (typeof s.context_window === 'number' && s.context_window > 0) {
            this.stats.setContextLimit(s.context_window);
          }
          // The local engine keeps no transcript under ~/.claude: its
          // conversation IS the timeline. Saying "history loaded, and it is
          // empty" right here is what lets the view paint — the webview hides
          // everything while `sessionId` is set and history never arrived, and
          // `replayTab` cannot answer because the session is busy mid-turn.
          if (this.engine() === 'tootega' && !this.historyAnnounced) {
            this.historyAnnounced = true;
            this.emit({ kind: 'history', items: [] });
          }
          this.resolvePendingSlashSkills();
          this.sessionId = s.session_id;
          if (s.session_id) {
            this.cli?.setResumeId(s.session_id); // a silent respawn continues THIS session
            // Pins the resume id at SESSION LEVEL: a stop() (model/effort/permission
            // change) discards the CliProcessManager, and the next
            // send() respawns via ensureCli() reading `this.resumeId`. Without this, that
            // respawn would start WITHOUT --resume and the CLI would create a NEW .jsonl — a
            // DUPLICATED context in the Hub. With it, it always continues the same session.
            this.resumeId = s.session_id;
            this.persist(); // sessionId conhecido: cria/atualiza o arquivo de stats
            dlog('session', `init: sessionId=${s.session_id} model=${s.model ?? '?'} mode=${s.permissionMode ?? '?'}`);
          }

          this.emit({
            kind: 'sessionInit',
            sessionId: s.session_id,
            model: s.model,
            cwd: s.cwd,
            mode: s.permissionMode,
            tools: s.tools,
            mcpServers: s.mcp_servers,
            slashCommands: this.slashCommands,
          });
          this.hooks.onInit(typeof s.model === 'string' ? s.model : undefined, this.slashCommands);
        }
        break;
      }
      case 'stream_event':
        this.onRawStream((ev as any).event);
        break;
      case 'assistant':
        this.onAssistant(ev as AssistantEvent);
        break;
      case 'user':
        this.onUser(ev as UserEvent);
        break;
      case 'control_request': {
        const r = ev as any;
        if (r.request?.subtype === 'can_use_tool') {
          const reqId = r.request_id as string;
          const tool = (r.request.tool_name as string) ?? 'tool';
          const input = r.request.input;
          const suggestions = r.request.permission_suggestions as unknown[] | undefined;
          this.pendingPerm.set(reqId, { tool, input, suggestions });
          this.hooks.onInteraction();
          // Bypass means "stop asking", but some CLI checks reach the host anyway:
          // `blockReadsOutsideWorkingDirectories` (CLI 2.1.271+) prompts even under
          // --permission-mode bypassPermissions, and so does any Bash line the checker
          // cannot fully analyse (`find -exec`, wildcards, chained `cd`). Those arrive
          // here as a normal can_use_tool, so the dropdown only keeps its promise if we
          // answer them ourselves. AskUserQuestion is exempt: it rides the same request
          // but is a question to the user, and auto-answering it sends empty answers.
          if (this.permission() === 'bypassPermissions' && tool !== 'AskUserQuestion') {
            // ExitPlanMode still saves the plan before it is approved — the file in
            // Planing/ is the record, and losing it to the auto-allow would be a
            // silent regression.
            if (tool === 'ExitPlanMode') {
              const plan = typeof (input as any)?.plan === 'string' ? (input as any).plan : '';
              if (plan) this.hooks.savePlan?.(plan);
            }
            this.decide(reqId, 'allow');
            break;
          }
          if (tool === 'AskUserQuestion') {
            const questions = ((input as any)?.questions ?? []) as any[];
            this.emit({ kind: 'askRequest', requestId: reqId, questions });
          } else {
            // Plan mode: persist the plan to Planing/ and open it in the editor. The file is the
            // primary surface now; the permission card keeps only the approval gate.
            let planFile: string | undefined;
            if (tool === 'ExitPlanMode') {
              const plan = typeof (input as any)?.plan === 'string' ? (input as any).plan : '';
              if (plan) planFile = this.hooks.savePlan?.(plan);
            }
            this.emit({
              kind: 'permissionRequest',
              requestId: reqId,
              tool,
              displayName: r.request.display_name,
              description: r.request.description,
              input,
              suggestions: suggestions as any,
              oldText: this.hooks.fileText(tool, input),
              planFile,
            });
          }
        }
        break;
      }
      case 'control_response': {
        // Response to the `initialize` handshake: it already brings the slash commands BEFORE the
        // first send. (The `system init` only arrives after the first message.)
        const r = ev as any;
        const resp = r.response;
        const cmds = extractSlashCommands(resp?.response) || extractSlashCommands(resp);
        if (cmds.length && this.slashCommands.length === 0) {
          this.slashCommands = cmds;
          this.emit({ kind: 'slashCommands', commands: cmds });
          this.hooks.onInit(undefined, cmds); // dispara pesquisa IA + grade de contextos
        }
        break;
      }
      case 'result': {
        const r = ev as any;
        // Only counts what WE started: send()/keepAlivePing() set busy=true. A
        // `result` with busy=false is stray/replay (e.g. the CLI re-emits turns on
        // `--resume`) — processing it would inflate local turns/cost and pollute the UI.
        if (!this.busy) {
          dlog('session', `result ignored (busy=false): CLI stray/replay`);
          break;
        }
        const errText = String(r.result ?? r.error ?? '').trim();
        if (r.is_error && !isBridged(this.engine()) && isAuthError(errText)) {
          this.hooks.onAuthRequired();
        } else if (r.is_error) {
          // Error reported by the CLI at the end of the turn. A transient one (drop/stall, CLI
          // 2.1.179+ preserves the partial) gets a soft warning; the rest get an error warning
          // with the CLI's own text. Without this the turn "dies" with no explanation.
          const transient = isTransientError(errText, r.subtype);
          log(`[session] result ${transient ? 'transient' : 'error'} (${this.sessionId ?? '?'}): ${errText.slice(0, 160)}`);
          this.hooks.onTurnError?.({ kind: transient ? 'transient' : 'error', text: errText || undefined });
        }
        this.stats.endTurn(); // stops the prompt's stopwatch (real execution time)
        {
          const s = this.stats.snapshot();
          log(
            `[session] result (${this.sessionId ?? '?'}): turnos=${s.turnCount}, ctx=${s.contextUsed}/${s.contextLimit}, ` +
              `custo=$${s.sessionCostUsd.toFixed(4)}${s.costIsEstimate ? '~' : ''}, activeMs=${s.activeMs ?? 0}, ` +
              `hit=${(s.cacheHitRate * 100).toFixed(0)}%${s.lastTurnHitRate != null ? ` (últ. ${(s.lastTurnHitRate * 100).toFixed(0)}%)` : ''} read=${s.cacheReadTokens} write=${s.cacheCreateTokens} resets=${s.cacheResetCount ?? 0}`,
          );
        }
        this.emit({ kind: 'turnComplete', costUsd: r.total_cost_usd, usage: r.usage });
        this.emit({ kind: 'stats', stats: this.stats.snapshot() }); // activeMs consolidado
        this.emitTimeline(); // nova amostra de timeline (1x por turno)
        this.persist(); // saves the session state (stays coherent on reopen)
        this.setBusy(false);
        this.hooks.onResult();
        this.resetStreamingState();
        // Last, once the turn is fully closed: the guard may open the next turn itself
        // (/compact, the retry, the resume) or announce that the CLI will run a queued one.
        const action = this.guard.onResult(String(r.result ?? ''), r.is_error === true);
        if (action === 'expect-queued-turn') {
          // The guard's message is still in the CLI's queue and runs now as a turn we did not
          // start with send(): own it, or its `result` would be discarded as a stray.
          this.setBusy(true);
          this.stats.beginTurn();
        } else if (!this.busy) {
          this.guard.onContext(this.stats.snapshot().contextUsed, this.stats.snapshot().contextLimit, false, this.compacting);
        }
        break;
      }
      case 'rate_limit_event':
        this.onRateLimit((ev as any).rate_limit_info);
        break;
    }
  }

  /**
   * Account limit coming from the engine in the stream. Automatic channel (no statusline):
   * status + reset + window always; % (`utilization`) only close to the limit.
   */
  private onRateLimit(info: any): void {
    if (!info || typeof info !== 'object') return;
    const type = info.rateLimitType ?? info.rate_limit_type;
    const which = type === 'five_hour' ? 'fiveHour' : type === 'seven_day' ? 'sevenDay' : undefined;
    if (!which) return; // seven_day_opus/sonnet/overage: outside the 2 displayed windows
    let pct: number | undefined =
      typeof info.utilization === 'number' && Number.isFinite(info.utilization)
        ? info.utilization
        : undefined;
    if (pct != null && pct > 1.5) pct = pct / 100; // defensivo (caso venha 0..100)
    const resetRaw = info.resetsAt ?? info.resets_at;
    let resetsAt: string | undefined;
    if (typeof resetRaw === 'number' && Number.isFinite(resetRaw)) {
      const ms = resetRaw > 1e12 ? resetRaw : resetRaw * 1000;
      try {
        resetsAt = new Date(ms).toISOString();
      } catch {
        /* invalid epoch */
      }
    }
    const status =
      info.status === 'allowed' || info.status === 'allowed_warning' || info.status === 'rejected'
        ? info.status
        : undefined;
    this.stats.setStreamLimit(which, { usedPct: pct, resetsAt, status });
    this.emit({ kind: 'stats', stats: this.stats.snapshot() });
  }

  private onRawStream(raw: any): void {
    if (!raw || typeof raw.type !== 'string') return;
    switch (raw.type) {
      case 'message_start': {
        const id = raw.message?.id ?? `m_${this.emittedTools.size}_${this.blockKind.size}`;
        this.currentAssistantId = id;
        this.blockKind.clear();
        this.toolBuffers.clear();
        this.emit({ kind: 'assistantStart', id });
        break;
      }
      case 'content_block_start': {
        const idx = raw.index ?? 0;
        const block: ContentBlock = raw.content_block;
        this.blockKind.set(idx, block?.type ?? 'text');
        if (block?.type === 'tool_use') {
          const b = block as ToolUseBlock;
          this.toolBuffers.set(idx, { id: b.id, name: b.name, json: '' });
        }
        break;
      }
      case 'content_block_delta': {
        const idx = raw.index ?? 0;
        const delta = raw.delta ?? {};
        const id = this.currentAssistantId ?? 'm';
        if (delta.type === 'text_delta') {
          this.streamedText.add(id);
          this.emit({ kind: 'assistantText', id, delta: delta.text ?? '' });
        } else if (delta.type === 'thinking_delta') {
          this.emit({ kind: 'thinking', id, delta: delta.thinking ?? '' });
        } else if (delta.type === 'input_json_delta') {
          const buf = this.toolBuffers.get(idx);
          if (buf) buf.json += delta.partial_json ?? '';
        }
        break;
      }
      case 'content_block_stop': {
        const idx = raw.index ?? 0;
        const buf = this.toolBuffers.get(idx);
        if (buf && !this.emittedTools.has(buf.id)) {
          this.emittedTools.add(buf.id);
          const input = safeJson(buf.json);
          this.emit({ kind: 'toolUse', id: buf.id, name: buf.name, input });
          this.hooks.onToolUse?.(buf.name, input);
        }
        break;
      }
      case 'message_stop': {
        if (this.currentAssistantId) this.emit({ kind: 'assistantDone', id: this.currentAssistantId });
        break;
      }
    }
  }

  private onAssistant(ev: AssistantEvent): void {
    const id = ev.message?.id ?? this.currentAssistantId ?? `m_${this.emittedTools.size}`;
    const blocks = ev.message?.content ?? [];
    if (!this.streamedText.has(id)) {
      const text = blocks
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => (b as any).type === 'text')
        .map((b: any) => b.text)
        .join('');
      if (text) {
        this.emit({ kind: 'assistantStart', id });
        this.emit({ kind: 'assistantText', id, delta: text });
        this.emit({ kind: 'assistantDone', id });
      }
    }
    for (const b of blocks) {
      if ((b as any).type === 'tool_use') {
        const t = b as ToolUseBlock;
        if (!this.emittedTools.has(t.id)) {
          this.emittedTools.add(t.id);
          this.emit({ kind: 'toolUse', id: t.id, name: t.name, input: t.input });
          this.hooks.onToolUse?.(t.name, t.input);
          // Background launch (Workflow, or a tool with run_in_background): stores the
          // name so the task can be named when the matching `task_started` arrives.
          if (t.name === 'Workflow' || (t.input as any)?.run_in_background === true) {
            this.toolNames.set(t.id, t.name);
            const command = (t.input as any)?.command;
            if (typeof command === 'string' && command) this.toolCommands.set(t.id, command);
          }
        }
      }
    }
  }

  // Subagent event forwarded by the CLI (parent_tool_use_id set). We surface only the
  // subagent's visible TEXT, attributed to the Task tool_use that launched it. Thinking,
  // tool calls and usage of the subagent are intentionally left out of the main timeline.
  private onSubagentEvent(parentId: string, ev: ClaudeEvent): void {
    let delta = '';
    if (ev.type === 'stream_event') {
      const d = (ev as any).event?.delta;
      if (d?.type === 'text_delta' && typeof d.text === 'string') delta = d.text;
    } else if (ev.type === 'assistant') {
      // Full assistant message (no partials seen): concatenate its text blocks.
      const seen = this.subagentStreamed.has(parentId);
      if (!seen) {
        const blocks = (ev as any).message?.content ?? [];
        delta = blocks
          .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('');
      }
    }
    if (ev.type === 'stream_event' && delta) this.subagentStreamed.add(parentId);
    if (delta) this.emit({ kind: 'subagentText', parentId, delta });
  }

  private onUser(ev: UserEvent): void {
    const content = ev.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if ((b as any).type === 'tool_result') {
        const r = b as ToolResultBlock;
        this.emit({ kind: 'toolResult', toolUseId: r.tool_use_id, content: r.content, isError: r.is_error });
        // Background launch: its result names the file the engine streams the output to.
        const launch = this.hooks.bgOutput ? parseBgLaunch(resultText(r.content)) : undefined;
        if (launch && this.bgTasks.has(launch.id)) {
          this.bgBegin(launch.id);
          this.bgOutput.start(launch.id, launch.path);
        }
      }
    }
  }

  private resetStreamingState(): void {
    this.currentAssistantId = undefined;
    this.streamedText.clear();
    this.blockKind.clear();
    this.toolBuffers.clear();
    this.emittedTools.clear();
    this.subagentStreamed.clear();
  }
}

// Plain text of a tool_result's content (string or array of text blocks).
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
}

// Tool label from the engine's `task_type`. Used only when the task shows up
// without us having seen the `tool_use` that launched it (resumed session, subagent).
function taskTool(taskType: unknown): string {
  switch (taskType) {
    case 'local_bash':
      return 'Bash';
    case 'workflow':
      return 'Workflow';
    default:
      return typeof taskType === 'string' && taskType ? taskType : 'Task';
  }
}

// `system` subtypes this file handles on its own — never a notice.
const KNOWN_SYSTEM = new Set([
  'init',
  'background_tasks_changed',
  'task_started',
  'task_updated',
  'task_notification',
  'compact_boundary',
]);

/**
 * A mid-session warning carried by a `system` event, recognised by SHAPE and not by an exact
 * subtype: fast mode reporting usage credits exhausted (CLI 2.1.221) and a restricted subagent
 * model falling back to the parent's (2.1.223) arrived this way, and the next release will add
 * more. Anything with a warning-ish subtype, or an explicit `warning` field, is surfaced; the
 * rest of the unknown events keep being ignored, as the stream contract requires.
 */
function engineNotice(s: any): { id: string; text: string; topic?: string } | undefined {
  const subtype = typeof s?.subtype === 'string' ? s.subtype : '';
  if (!subtype || KNOWN_SYSTEM.has(subtype)) return undefined;
  const warnish = /warn|notice|credit|limit|restrict|degrad|fallback/i.test(subtype);
  const explicit = typeof s.warning === 'string' && s.warning ? s.warning : undefined;
  if (!warnish && !explicit) return undefined;
  const text =
    explicit ??
    (typeof s.message === 'string' && s.message
      ? s.message
      : typeof s.text === 'string' && s.text
        ? s.text
        : subtype.replace(/_/g, ' '));
  return { id: `${subtype}:${text}`.slice(0, 200), text, topic: subtype };
}

function safeJson(s: string): unknown {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}

// Extracts slash command names from the `initialize` handshake payload (tolerant
// shape: the keys vary between CLI versions). Leading "/" is stripped.
function extractSlashCommands(o: any): string[] {
  if (!o || typeof o !== 'object') return [];
  const arr = o.commands ?? o.slash_commands ?? o.slashCommands ?? o.available_commands;
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const it of arr) {
    const name =
      typeof it === 'string' ? it : it && typeof it.name === 'string' ? it.name : undefined;
    if (name) out.push(name.replace(/^\//, ''));
  }
  return out;
}

// Transient error (connection drop / stall / retry / stream timeout) — NOT
// fatal: the modern CLI preserves the partial response and retries. Telling it apart from a
// real error avoids surfacing scary noise and triggering an undue auth flow.
function isTransientError(text: unknown, subtype?: unknown): boolean {
  const s = typeof text === 'string' ? text : '';
  const st = typeof subtype === 'string' ? subtype : '';
  return (
    /error_during_execution|stream (disconnect|stall|error)|connection (drop|reset|closed|error)|ECONNRESET|ETIMEDOUT|socket hang up|premature close|waiting for api response|will retry|overloaded|\b5\d{2}\b/i.test(
      s,
    ) || /error_during_execution|max_turns/i.test(st)
  );
}

// Conservative heuristic for a CLI authentication error (headless doesn't sign in).
function isAuthError(text: unknown): boolean {
  const s = typeof text === 'string' ? text : '';
  return /please run \/login|\/login|not authenticated|authentication (failed|required|error)|invalid api key|unauthorized|\b401\b|oauth|please (log ?in|sign ?in)/i.test(
    s,
  );
}
