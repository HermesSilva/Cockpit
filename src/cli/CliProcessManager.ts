// Gerencia o processo do Claude Code CLI em modo headless/streaming.
// Spawns `claude` with bidirectional stream-json and emits parsed events.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { StreamParser } from './StreamParser';
import { log, dlog } from '../util/logger';
import { bridgeTarget, isBridged, type EngineId } from './Engine';
import type { ClaudeEvent } from '../../shared/events';

export interface CliOptions {
  /** The engine's executable: `claude`, `agent.exe`, or the CLI a bridge drives (`codex`, `agy`, `copilot`). */
  claudePath: string;
  cwd: string;
  /** Which engine the binary is. Decides the argument list. Default: claude. */
  engine?: EngineId;
  /** `host:port` of the tootega engine server (tootega engine only). */
  server?: string;
  /** Bridged engines only: the bundled bridge script, which is what actually gets spawned. */
  bridgePath?: string;
  /** Bridged engines only: where the bridge writes the conversation. */
  transcriptDir?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  // Ferramentas a desabilitar no CLI (--disallowedTools). Ex.: ['Task','Workflow']
  // to block subagents/workflows (which spend a lot of tokens). Empty = nothing.
  disallowedTools?: string[];
  resumeSessionId?: string;
  // Short language code (pt, en…) for the AskUserQuestion questions. When
  // set, it injects an append-system-prompt that forces the language of the QUESTIONS only.
  askLanguage?: string;
  // Texto do usuário (settings) para o system prompt, já expandido. Vai no MESMO
  // --append-system-prompt do askLanguage: a flag não soma, o último vence (medido).
  extraSystemPrompt?: string;
  // Diretiva "quiet" (settings): vai no INÍCIO do texto injetado, antes de tudo.
  // Vazio = não injeta nada (o agente volta a narrar/relatar como de costume).
  quietPrompt?: string;
  // Overrides de listing de skills (--settings JSON). Vale só para ESTE processo:
  // o ~/.claude/settings.json do usuário fica intocado.
  skillOverrides?: Record<string, string>;
  // Encaminha o texto dos subagentes no stream (--forward-subagent-text, 2.1.211). Só
  // faz sentido quando os agentes estão liberados. Cada evento chega marcado com
  // `parent_tool_use_id`, roteado para o card do Task que o lançou (não polui a bolha principal).
  forwardSubagentText?: boolean;
  // Liga TodoWrite/Task* nos modelos em que o CLI os tirou (2.1.268) — ver engineEnv().
  enableTodoTools?: boolean;
}

// Short BCP47 code -> language name for the prompt instruction.
const LANG_NAME: Record<string, string> = {
  pt: 'Brazilian Portuguese (pt-BR)',
  en: 'international English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
};

function askLanguagePrompt(code: string): string {
  const name = LANG_NAME[code] ?? code;
  return (
    `When you use the AskUserQuestion tool, write every question, header text, and ` +
    `option label/description in ${name}. This language rule applies ONLY to ` +
    `AskUserQuestion content, not to your other replies.`
  );
}

export interface CliEvents {
  event: (e: ClaudeEvent) => void;
  exit: (code: number | null) => void;
  stderr: (text: string) => void;
}

export class CliProcessManager extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private parser = new StreamParser();
  private reqSeq = 0;
  private lastStderr: string[] = [];
  private startedAt = 0;
  private eventsSeen = 0;
  private stopping = false;
  // control_requests NOSSOS aguardando resposta (request_id → resolve).
  private pendingControl = new Map<string, (payload: unknown) => void>();
  // Arquivos temporários do processo atual (settings, system prompt) — apagados no stop().
  private tempFiles: string[] = [];

  constructor(private opts: CliOptions) {
    super();
  }

  /** Checks whether the CLI exists and returns its version (or null). */
  static detect(claudePath: string): { ok: boolean; version?: string; error?: string } {
    try {
      // On Windows `claude` is a .cmd; Node 22+ refuses to run it without a shell
      // (EINVAL/ENOENT, CVE-2024-27980 protection). shell:true resolves it via PATHEXT.
      const useShell = process.platform === 'win32';
      const res = spawnSync(shellSafe(claudePath, useShell), ['--version'], {
        encoding: 'utf8',
        timeout: 8000,
        shell: useShell,
      });
      if (res.error) return { ok: false, error: res.error.message };
      if (res.status === 0) {
        return { ok: true, version: (res.stdout || res.stderr || '').trim() };
      }
      return { ok: false, error: (res.stderr || `exit ${res.status}`).trim() };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Resolve um `claude` funcional: tenta o caminho configurado (PATH) e, se falhar,
   * probes the NATIVE installer locations (~/.local/bin), which don't enter the PATH
   * automatically on Windows. Returns the first that answers `--version`.
   */
  static resolve(
    configured: string,
    engine: EngineId = 'claude',
  ): { path: string; ok: boolean; version?: string; error?: string } {
    // `~/.local/bin` is where the Claude native installer puts things; probing
    // it for another engine would only report the wrong binary as "found".
    const candidates =
      engine === 'tootega'
        ? [configured]
        : [configured, ...(isBridged(engine) ? bridgedCandidates(engine) : nativeCandidates())];
    let last: { path: string; ok: boolean; version?: string; error?: string } = {
      path: configured,
      ok: false,
    };
    for (const c of candidates) {
      // Non-existent absolute path: skipped without spending a spawn.
      if (c !== configured && !safeExists(c)) continue;
      const d = CliProcessManager.detect(c);
      if (d.ok) return { path: c, ...d };
      last = { path: c, ...d };
    }
    return last;
  }

  isRunning(): boolean {
    return this.proc !== null;
  }

  /**
   * Updates the session id to resume in case the process needs to respawn. The CLI only
   * reveals the `session_id` in the `init` event; without this, a silent restart
   * (writeLine after the process died) would start WITHOUT `--resume` and create a new
   * context on disk. Keeps the continuity of the SAME session.
   */
  setResumeId(id: string): void {
    if (id) this.opts.resumeSessionId = id;
  }

  /**
   * Arguments for the Tootega agent.
   *
   * The shared part is the process contract itself; everything else the Claude
   * CLI takes is either meaningless here (there is no account, no model
   * catalogue, no MCP) or already handled by the agent's own defaults. The
   * agent tolerates unknown flags on purpose, but sending flags it ignores
   * would only make the command line harder to read in a bug report.
   */
  private tootegaArgs(): string[] {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--verbose',
      '--cwd', this.opts.cwd,
    ];
    if (this.opts.server) args.push('--server', this.opts.server);
    // The agent exits on its own after being idle — a process per tab that
    // never dies becomes a dozen of them. `--resume` is what makes that safe:
    // the conversation is on disk, and the next message brings it back.
    if (this.opts.resumeSessionId) args.push('--resume', this.opts.resumeSessionId);
    // Plan mode is the closest thing to "do not touch anything": the agent has
    // no plan mode, so it maps to read-only tools.
    if (this.opts.permissionMode === 'plan') args.push('--no-tools');
    // `bypassPermissions` is the CLI's name for "stop asking".
    if (this.opts.permissionMode === 'bypassPermissions') args.push('--yes');
    return args;
  }

  /**
   * Arguments for a bridge (`node codex-bridge.js …`, `node acp-bridge.js …`).
   *
   * A bridge takes the settings in the Cockpit's own terms (the permission mode as the
   * dropdown names it) and maps them itself, so both hosts behave the same. Codex has no
   * listing levels for a skill, only on and off: the intermediate overrides are not sent. The
   * ACP bridge ignores what its agents have no switch for (subagents, skills).
   */
  private bridgeArgs(engine: Parameters<typeof bridgeTarget>[0]): string[] {
    const args = [this.opts.bridgePath ?? '', ...bridgeTarget(engine, this.opts.claudePath), '--cwd', this.opts.cwd];
    if (this.opts.permissionMode) args.push('--mode', this.opts.permissionMode);
    if (this.opts.model) args.push('--model', this.opts.model);
    if (this.opts.effort) args.push('--effort', this.opts.effort);
    if (this.opts.resumeSessionId) args.push('--resume', this.opts.resumeSessionId);
    if (this.opts.transcriptDir) args.push('--transcript-dir', this.opts.transcriptDir);
    if (!this.opts.disallowedTools?.length) args.push('--agents');
    const off = Object.entries(this.opts.skillOverrides ?? {}).filter(([, v]) => v === 'off');
    if (off.length) args.push('--skills-off', off.map(([name]) => name).join(','));
    const appended = this.appendedPrompt();
    const file = appended ? this.writeTempFile('prompt', appended) : undefined;
    if (file) args.push('--instructions-file', file);
    return args;
  }

  /** Starts the process. Idempotent: does nothing when already running. */
  start(): void {
    if (this.proc) return;
    this.spawnWith(
      this.opts.engine === 'tootega'
        ? this.tootegaArgs()
        : isBridged(this.opts.engine)
          ? this.bridgeArgs(this.opts.engine)
          : this.claudeArgs(),
    );
  }

  /** Everything the settings inject into the system prompt, as one text (empty = nothing). */
  private appendedPrompt(): string {
    return [
      this.opts.quietPrompt ?? '',
      this.opts.askLanguage ? askLanguagePrompt(this.opts.askLanguage) : '',
      this.opts.extraSystemPrompt ?? '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * Arguments for the Claude CLI. Writes the temp files (prompt, settings) it points at, so
   * it runs once per spawn.
   */
  private claudeArgs(): string[] {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--include-partial-messages',
      // Routes permission decisions through the control protocol (stdin/stdout):
      // with this sentinel the CLI emits a `can_use_tool` control_request instead of denying
      // silently in headless mode. AskUserQuestion also arrives through here.
      '--permission-prompt-tool', 'stdio',
      '--verbose',
    ];
    if (this.opts.model) args.push('--model', this.opts.model);
    if (this.opts.effort) args.push('--effort', this.opts.effort);
    // Always explicit, `default` included. Since CLI 2.1.285 a `-p` session with no mode
    // configured starts in AUTO on third-party providers or with telemetry off, so leaving
    // the flag out let the dropdown say "default" while the CLI ran its classifier. The CLI
    // now lists the mode as `manual`; `default` is still accepted and older CLIs only know it.
    if (this.opts.permissionMode) {
      args.push('--permission-mode', this.opts.permissionMode);
    }
    if (this.opts.disallowedTools?.length) {
      args.push('--disallowedTools', this.opts.disallowedTools.join(','));
    }
    if (this.opts.forwardSubagentText) args.push('--forward-subagent-text');
    if (this.opts.resumeSessionId) args.push('--resume', this.opts.resumeSessionId);
    // Repetir --append-system-prompt NÃO soma: o último vence (medido no CLI 2.1.217 —
    // dois valores, só o segundo chegou ao modelo). Por isso vai tudo junto.
    //
    // A diretiva quiet vem PRIMEIRO de propósito: é uma regra sobre a forma de TODA
    // resposta, e uma regra de forma lida depois do conteúdo perde para ele.
    const appended = this.appendedPrompt();
    if (appended) {
      // Texto do usuário passa por ARQUIVO: com shell:true no Windows, um argumento
      // multi-linha com `|`, `$` ou crase é mastigado pelo cmd.exe e chega vazio ao
      // modelo (medido: o sentinel injetado inline sumiu; por arquivo, chegou).
      const userText = this.opts.extraSystemPrompt || this.opts.quietPrompt;
      const file = userText ? this.writeTempFile('prompt', appended) : undefined;
      if (file) args.push('--append-system-prompt-file', file);
      else args.push('--append-system-prompt', appended);
    }
    // `--settings` é MERGE (não substitui as settings do usuário) e aceita caminho OU
    // string JSON — mas JSON inline não sobrevive ao shell do Windows (aspas/chaves são
    // mastigadas por cmd.exe e o CLI sobe sem os overrides). Gravamos um arquivo temporário.
    const settingsFile = this.writeSettingsFile();
    if (settingsFile) args.push('--settings', settingsFile);
    return args;
  }

  /**
   * The engine's environment.
   *
   * Auto mode (the CLI classifier decides allow/deny) is opt-in on Bedrock/Vertex/
   * Foundry via env (2.1.158/159). Defensive: we turn the flag on when the mode is 'auto'
   * so it behaves uniformly across providers. It does NOT bypass permissions — it only enables the
   * CLI's native mode, which still routes what it must through control_request.
   *
   * MAX_THINKING_TOKENS=0: o thinking fica sempre desligado. É o par da setting
   * `alwaysThinkingEnabled: false` (writeSettingsFile) — o orçamento herdado do
   * ambiente do VS Code religaria o raciocínio mesmo com a setting em falso.
   *
   * CLAUDE_CODE_ENABLE_TODO_TOOLS: since CLI 2.1.268 TodoWrite/Task* are only offered up to
   * Opus 4.7 / Sonnet 4.6, so on Opus 5.5 the Tasks panel has nothing to show. Opt-in
   * (`tootega.enableTodoTools`): the CLI dropped them on purpose for the newer models.
   */
  private engineEnv(): NodeJS.ProcessEnv {
    // The bridge runs on VS Code's own Node (the Electron binary in Node mode), whatever node
    // is — or is not — on PATH. None of the Claude variables below mean anything to the others.
    if (isBridged(this.opts.engine)) return { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const env: NodeJS.ProcessEnv = { ...process.env, MAX_THINKING_TOKENS: '0' };
    if (this.opts.permissionMode === 'auto') env.CLAUDE_CODE_ENABLE_AUTO_MODE = '1';
    if (this.opts.enableTodoTools) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
    return env;
  }

  /** Spawns the engine binary and wires the streams. Shared by every engine. */
  private spawnWith(args: string[]): void {
    // The bridge is spawned on VS Code's Node directly: a real executable needs no shell, and
    // without one a path with spaces reaches the bridge intact.
    const bridged = isBridged(this.opts.engine);
    const useShell = process.platform === 'win32' && !bridged;
    const exe = bridged ? process.execPath : this.opts.claudePath;
    // The exact command line, always — not behind the debug flag.
    //
    // `CLI exited (1)` on its own says nothing: it does not say which binary,
    // with which arguments, from which directory, nor what the process printed
    // before dying. Reproducing the failure by hand needs all four, and this
    // line is the difference between "paste it in a terminal" and "guess".
    log(`spawn [${this.opts.engine ?? 'claude'}] ${exe} ${args.join(' ')}`);
    log(`  cwd=${this.opts.cwd}`);
    this.lastStderr = [];
    const env = this.engineEnv();
    const proc = spawn(shellSafe(exe, useShell), args, {
      cwd: this.opts.cwd,
      env,
      shell: useShell, // resolve 'claude.cmd' no Windows e evita EINVAL no Node 22+
      // Outside Windows, gives `claude` its own process GROUP (detached) so the
      // WHOLE TREE (claude + subagents) can be ended via kill(-pid) in stop().
      // Without this, a SIGTERM to the leader alone left orphan grandchildren. On Windows
      // shell:true makes `proc` the cmd.exe → there we use taskkill /T. Keyed on the platform
      // and not on the shell: a detached process on Windows gets a console window of its own.
      detached: process.platform !== 'win32',
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');

    proc.stdout.on('data', (chunk: string) => {
      for (const ev of this.parser.push(chunk)) {
        this.eventsSeen++;
        // Every event type except the token-by-token flood, which would bury
        // the log in a single turn.
        if (ev.type !== 'stream_event') dlog('cli', `<- ${describeEvent(ev)}`);
        this.settleControl(ev);
        this.emit('event', ev);
      }
    });
    proc.stderr.on('data', (text: string) => {
      // Kept for the post-mortem: an engine that dies at startup usually says
      // why on stderr, and that text is gone by the time anyone looks.
      this.lastStderr.push(text);
      if (this.lastStderr.length > 20) this.lastStderr.shift();
      this.emit('stderr', text);
    });
    proc.on('close', (code) => {
      for (const ev of this.parser.flush()) this.emit('event', ev);
      this.proc = null;
      // A process WE killed reports a non-zero code on Windows (taskkill /F),
      // and logging that as a failure sends whoever reads the log hunting a
      // crash that never happened — which is exactly what a switch of engine
      // used to look like.
      if (this.stopping) {
        log(`engine stopped on request (exit ${code})`);
      } else if (code) {
        log(`exit ${code} after ${Date.now() - this.startedAt} ms` +
            ` (${this.eventsSeen} events)`);
        const tail = this.lastStderr.join('').trim();
        log(tail ? `  stderr: ${tail}` : '  stderr: (nothing)');
      }
      this.stopping = false;
      this.emit('exit', code);
    });
    proc.on('error', (err) => {
      log(`spawn failed: ${err.message}`);
      this.emit('stderr', err.message);
    });
    this.startedAt = Date.now();
    this.eventsSeen = 0;

    this.proc = proc;
    // Handshake do protocolo de controle. Habilita o roteamento interativo
    // (can_use_tool / AskUserQuestion) e devolve a lista de slash commands.
    this.writeLine({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } });
  }

  /** Sends a user message through stdin (text + optional images). */
  sendUserMessage(text: string, images?: { mediaType: string; data: string }[]): void {
    const content: unknown[] = [];
    if (text) content.push({ type: 'text', text });
    for (const img of images ?? []) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.data },
      });
    }
    if (content.length === 0) content.push({ type: 'text', text: '' });
    this.writeLine({ type: 'user', message: { role: 'user', content } });
  }

  /**
   * Answers a `can_use_tool` control_request. `response` is the decision
   * payload: `{ behavior:'allow', updatedInput, updatedPermissions? }` or
   * `{ behavior:'deny', message }`. O `allow` exige `updatedInput` (o CLI valida
   * with Zod — returning only `{behavior:'allow'}` results in a union error).
   */
  sendControlResponse(requestId: string, response: Record<string, unknown>): void {
    this.writeLine({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    });
  }

  /**
   * Grava um arquivo temporário deste processo (UTF-8) e devolve o caminho, ou
   * `undefined` se a escrita falhar — nesse caso o CLI sobe sem a flag correspondente.
   */
  private writeTempFile(kind: string, content: string): string | undefined {
    const ext = kind === 'settings' ? 'json' : 'txt';
    const file = path.join(os.tmpdir(), `cockpit-${kind}-${process.pid}-${++this.reqSeq}.${ext}`);
    try {
      fs.writeFileSync(file, content, 'utf8');
      this.tempFiles.push(file);
      return file;
    } catch {
      return undefined;
    }
  }

  /**
   * Settings extras deste processo: overrides de skills e o desligamento do thinking.
   *
   * O thinking fica SEMPRE desligado, e por isso o arquivo passou a ser escrito em todo
   * spawn (antes só existia quando havia override de skill). São duas travas porque o CLI
   * tem dois caminhos para ligá-lo: a setting `alwaysThinkingEnabled` e o orçamento
   * `MAX_THINKING_TOKENS` (env, aplicado em `spawnWith`). Desligar só um deixa o outro valendo.
   *
   * Nenhuma das duas alcança os modelos que sempre pensam — Opus 5.5, Sonnet 5.5, Haiku 5.5 e
   * Fable 5.x têm `rejects_disabled_thinking` na tabela de modelos do CLI (já na 2.1.286), então
   * o CLI nunca manda thinking:disabled para eles e fica no adaptive; em effort max aparece até
   * numa resposta de uma linha (medido na 2.1.300). Opus 5 e Sonnet 5 ainda respeitam as duas
   * travas. Nenhuma flag muda isso — `--thinking disabled` incluída —, então não "conserte"
   * aqui: baixe o effort ou escolha um modelo que aceite.
   */
  private writeSettingsFile(): string | undefined {
    const overrides = this.opts.skillOverrides;
    const payload: Record<string, unknown> = { alwaysThinkingEnabled: false };
    if (overrides && Object.keys(overrides).length > 0) payload.skillOverrides = overrides;
    return this.writeTempFile('settings', JSON.stringify(payload));
  }

  /**
   * Envia um control_request nosso e espera a resposta correlacionada por `request_id`.
   * Usado pelo `get_context_usage` (cálculo local do engine: sem turno, sem tokens).
   * Resolve `undefined` no timeout ou quando o CLI responde erro — nunca rejeita, para
   * que uma versão de CLI sem esse subtype não derrube nada.
   */
  requestControl(subtype: string, timeoutMs = 5000): Promise<unknown> {
    const id = `${subtype}_${++this.reqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(id);
        resolve(undefined);
      }, timeoutMs);
      timer.unref?.();
      this.pendingControl.set(id, (payload) => {
        clearTimeout(timer);
        resolve(payload);
      });
      this.writeLine({ type: 'control_request', request_id: id, request: { subtype } });
    });
  }

  /** Resolve o control_request nosso que estava esperando por este `request_id`. */
  private settleControl(ev: ClaudeEvent): void {
    if ((ev as any).type !== 'control_response') return;
    const resp = (ev as any).response;
    const id = resp?.request_id;
    if (typeof id !== 'string') return;
    const done = this.pendingControl.get(id);
    if (!done) return;
    this.pendingControl.delete(id);
    done(resp?.subtype === 'success' ? resp.response : undefined);
  }

  private writeLine(obj: unknown): void {
    if (!this.proc) this.start();
    const line = JSON.stringify(obj);
    dlog('cli', `-> ${line.length > 400 ? line.slice(0, 400) + '…' : line}`);
    this.proc?.stdin.write(line + '\n');
  }

  /**
   * Interrupts the current turn through the control protocol (`subtype: 'interrupt'`),
   * keeping the process and the SESSION alive. That way the next send (e.g. the prompt
   * fixed after cancelling) continues the SAME session, instead of respawning a new one
   * — which would create a duplicated context on disk. With no process, there is nothing to do.
   */
  interrupt(): void {
    if (!this.proc) return;
    this.writeLine({
      type: 'control_request',
      request_id: `interrupt_${++this.reqSeq}`,
      request: { subtype: 'interrupt' },
    });
  }

  stop(): void {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    this.stopping = true;
    // Ninguém mais vai responder: libera quem espera em vez de deixar pendurado até o timeout.
    for (const done of this.pendingControl.values()) done(undefined);
    this.pendingControl.clear();
    for (const f of this.tempFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* arquivo temporário: some no boot seguinte */
      }
    }
    this.tempFiles = [];
    try {
      proc.stdin.end();
    } catch {
      /* noop */
    }
    try {
      // Windows + shell:true -> `proc` is the cmd.exe; killing only it leaves the child
      // `claude` (node) orphaned and still running. taskkill /T ends the whole tree.
      if (process.platform === 'win32' && proc.pid != null) {
        spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
      } else if (proc.pid != null) {
        // Non-Windows: `claude` leads its own group (detached). Ends the group
        // inteiro (negativo = grupo) — pega subagents/filhos junto.
        killGroup(proc.pid);
      } else {
        proc.kill('SIGTERM');
      }
    } catch {
      /* noop */
    }
  }
}

/** One readable line per event, for the debug log. */
function describeEvent(ev: ClaudeEvent): string {
  const e = ev as unknown as Record<string, unknown>;
  const msg = e.message as { content?: { type?: string; name?: string }[] } | undefined;
  const parts: string[] = [String(e.type)];
  if (e.subtype) parts.push(String(e.subtype));
  if (Array.isArray(msg?.content)) {
    parts.push(
      msg.content
        .map((b) => (b?.type === 'tool_use' ? `tool_use:${b.name}` : String(b?.type)))
        .join(','),
    );
  }
  const req = e.request as { subtype?: string; tool_name?: string } | undefined;
  if (req?.subtype) parts.push(`${req.subtype}${req.tool_name ? `:${req.tool_name}` : ''}`);
  if (e.is_error) parts.push('IS_ERROR');
  return parts.join(' ');
}

/**
 * Ends the tree of a detached process outside Windows. `process.kill(-pid)`
 * signals the WHOLE GROUP (leader + children). SIGTERM first (clean exit) and,
 * if something persists, SIGKILL after a grace period. Tolerant to ESRCH (already dead).
 */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM'); // no group (rare): at least kills the leader
    } catch {
      /* already ended */
    }
  }
  const t = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already ended */
    }
  }, 2000);
  t.unref?.(); // doesn't hold the event loop
}

/** On Windows with a shell, wraps the path in quotes when it has spaces. */
function shellSafe(p: string, useShell: boolean): string {
  if (useShell && /\s/.test(p) && !p.startsWith('"')) return `"${p}"`;
  return p;
}

/** Locais do installer nativo do Claude Code (~/.local/bin). */
function nativeCandidates(): string[] {
  const bin = path.join(os.homedir(), '.local', 'bin');
  return process.platform === 'win32'
    ? [path.join(bin, 'claude.exe'), path.join(bin, 'claude.cmd'), path.join(bin, 'claude')]
    : [path.join(bin, 'claude')];
}

/**
 * Where a bridged agent's CLI lands when its folder is not on this process's PATH: npm's global
 * folder for Codex and Copilot, Antigravity's own installer folder (which it does not add to
 * the PATH of a running editor).
 */
function bridgedCandidates(engine: string): string[] {
  const win = process.platform === 'win32';
  if (engine === 'antigravity') {
    if (!win) return [path.join(os.homedir(), '.local', 'bin', 'agy'), '/usr/local/bin/agy'];
    return process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : [];
  }
  const exe = engine === 'copilot' ? 'copilot' : 'codex';
  if (!win) return [`/usr/local/bin/${exe}`, `/opt/homebrew/bin/${exe}`];
  return process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm', `${exe}.cmd`)] : [];
}

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}
