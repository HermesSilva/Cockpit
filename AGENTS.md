# AGENTS.md — Project Directives

> Directives file read by Claude Code (and any agent) when working in this repository.
> Defines scope, architecture principles, conventions, and the feature catalog.

---

## 1. Product identity

| Field | Value |
|-------|-------|
| **Working name** | Tootega Cockpit for Claude Code *(working name — to be confirmed)* |
| **Authorship / Maintainer** | **Tootega Pesquisa e Inovação** |
| **Type** | Native **Visual Studio Code** extension (GUI) |
| **License** | **MIT** (open source) |
| **Nature** | Interface/tool that operates **through the Claude Code CLI** (and, per tab, through the Codex, Antigravity and GitHub Copilot CLIs) — it does not reimplement the agent |
| **Audience** | Developers who use Claude Code and want a rich GUI, consumption transparency, and fine-grained control |
| **Languages** | **Bilingual, mandatory**: pt-BR and **international English** (neutral, no US/UK regionalisms) |

### Founding principle

This UI is **only a presentation and control layer**. All orchestration — the agent loop, tool execution, subagents, todos, context management, compaction, permissions, MCP, hooks, skills — **lives in the Claude Code CLI**. The extension:

1. **Renders** the event stream the CLI emits.
2. **Captures** user input and implements the client side of the interactive protocols (permission approval, plan mode, answering questions).
3. **Never** reimplements the engine logic. If something about orchestration needs to change, that is the CLI's problem, not ours.

---

## 2. Architecture (summary)

```
┌────────────────────────────┐         stream-json (stdout)        ┌──────────────────────────────┐
│   Claude Code CLI          │ ──────────────────────────────────▶ │  VSCode Extension            │
│   (engine)                 │                                      │                              │
│   - agent loop             │ ◀────────────────────────────────── │  ┌────────────────────────┐  │
│   - tools, subagents       │      input + responses (stdin)       │  │ Webview (React)        │  │
│   - todos, context, cache  │                                      │  │ - chat / timeline      │  │
│   - permissions, MCP, hooks│                                      │  │ - stats panel          │  │
└────────────────────────────┘                                      │  │ - diff / checkpoints   │  │
                                                                    │  └────────────────────────┘  │
                                                                    │  ┌────────────────────────┐  │
                                                                    │  │ Extension host (TS)    │  │
                                                                    │  │ - process spawn        │  │
                                                                    │  │ - stream-json parser   │  │
                                                                    │  │ - native VSCode APIs   │  │
                                                                    │  └────────────────────────┘  │
                                                                    └──────────────────────────────┘
```

### Several agents, one protocol

**The agent is chosen ONLY in the panel's Agent combo, per tab** (user's decision, 2026-12-22).
There is no `tootega.engine`. The rules, with `src/cli/Engine.ts` as the single source:

- Every tab is pinned to an engine from birth (`createTab`); the last pick is the next tab's.
- **A conversation belongs to the engine that wrote it.** Picking another agent in a tab that has
  one opens a new tab (`setTabEngine`); resuming pins the tab by the transcript's folder.
- The Hub (CLI header, install and sign-in check, Usage, MCP, Skills) is about the ACTIVE tab's
  engine. CLI status and sign-in are kept per engine in the webview (`clis`, `logins`), so one
  missing CLI never locks the other agent's tabs.
- Texts that name the agent have ONE `<key>.agent` variant in the catalogues, written with the
  agent's words as tokens (`{agent}`, `{cli}`, `{account}`, `{exe}`, `{site}`, `{update}`) and
  filled by the translator of the tab from `webview/src/util/engines.ts`. Add a variant, or a
  field to that table, instead of testing the engine in a component.
- **No branch names an agent.** What differs between the bridged agents is data: `SPECS` in
  `src/cli/Engine.ts` for the host, `util/engines.ts` for the panel. Code asks `isBridged()` /
  `agentInfo()`. A new agent is a row in each table plus, at most, a profile in its bridge.

| engine | spawned | notes |
|--------|---------|-------|
| `claude` (default) | Claude Code CLI | speaks stream-json natively |
| `codex` | `dist/codex-bridge.js` on VS Code's Node, which runs `codex app-server` | JSON-RPC, translated |
| `antigravity` | `dist/acp-bridge.js`, which runs `agy acp` | ACP, translated |
| `copilot` | `dist/acp-bridge.js`, which runs `copilot --acp --stdio` | ACP (public preview), translated |
| `tootega` | `agent.exe` of TootegaEngine | only with `tootega.tootegaEnabled`; one tab at a time |

The UI sees **one process contract** — stream-json, the shapes in `shared/events.ts`. The
**bridged** agents do not speak it, so a bundled bridge translates each: `shared/codex/` for
Codex, `shared/acp/` for the two that speak the Agent Client Protocol. Each is a `translator.ts`
(pure, tested in `test/CodexTranslator.test.ts` and `test/AcpTranslator.test.ts`) and a
`bridge.ts` (the process, plus the `--query` mode the panels use: models, account, usage, mcp,
delete — the same answers from both). A bridge maps events and never orchestrates. The Visual
Studio port runs the **same files**: keep them byte-identical and do not reimplement them in a
host. `test/AcpLive.test.ts` (`COCKPIT_E2E=1`) runs a real Session on the real CLIs.

Every bridged tab: the transcript is OURS and only a copy
(`~/.claude/tootega/<engine>-sessions/<cwd>/`, outside `~/.claude/projects` so `claude --resume`
is never offered another agent's id); nothing is priced (`StatsAggregator.unpriced` — the table
is Claude Code's, and Antigravity and Copilot serve Claude models on their own plans); and an
interrupted turn gets no `result`: the host already closed it, and a late one would close the
next turn.

Measured on agy 1.6.4 and copilot 1.0.129 (ACP):

- **Plan mode has no approval request.** The agent saves its plan to a file of its own and ends
  the turn; the bridge recognises that write (`planOfCall`), hides its card and raises the
  `ExitPlanMode` approval itself. Copilot does not always save it where it can be seen, so its
  answer is the plan then.
- **ACP cannot cut a conversation.** A rewind cuts our transcript and the agent still remembers:
  the bridge says so once, on the next resume, instead of pretending.
- **A denial carries no text.** What the user typed is sent as the next prompt of the SAME turn,
  and a turn may take several prompts (so does an approved plan) — the usage adds them up.
- **Questions arrive as forms** (`elicitation/create`), shown as `AskUserQuestion`.
- **Usage:** Antigravity reports each call exactly. Copilot reports only the context a call left
  and the turn's total at its end, so its per-call numbers are estimates that add up to the
  context (what the meter reads) and the turn's `result` carries the exact total.
- **Models are a session option.** Copilot only lists them once the account's catalogue is
  known, and a `--model` it does not know breaks every session of the process: the model goes
  through the option, never the launch flag. Its effort, which has no option, is a launch flag.
- **Copilot has no "accept edits"** and neither has a "don't ask": the bridge answers those
  approvals itself. Antigravity's bypass is a flag of its process.
- **Only Antigravity publishes windows a meter can read** (`agy usage --json`) and deletes a
  conversation from the command line.
- **Copilot's quota is not in ACP.** `--query usage` asks the server Copilot's own SDK talks to
  (`copilot --headless --stdio`, JSON-RPC framed by Content-Length): `account.getQuota` and
  `account.getCurrentAuth`, no session, nothing spent, about a second. It counts requests over
  the plan's billing month, which is neither Claude window, so it travels as
  `UsageData.buckets.plan` (`PlanBucket`, `kind` = the quota's id) and only the Usage panel
  shows it — never as a `rate_limit_event`, whose two windows would mislabel it.
- Messages sent while a turn runs are queued, not steered: ACP has no agreed way to do it.

Measured on codex-cli 0.179.0:

- **`agents.enabled=false` is the only switch that removes subagents.** `features.multi_agent` has
  no effect on models that declare the newer runtime. The two runtimes also announce a launch
  with different items (`collabAgentToolCall`, `subAgentActivity`).
- **A subagent's thread sends its own `turn/completed`.** Notifications are filtered by thread, or
  it would end the user's turn.
- **On Windows with no Codex sandbox set up, `workspace-write` degrades to read-only**, and policy
  `never` then rejects even reads. That is why plan mode asks instead of using `never`.
- A rewind leaves a `codex_rewind` line in our transcript, applied with `thread/revert` on the
  next resume; a delete also calls `thread/delete`.

**Primary channel with the engine:** `claude` in headless/streaming mode:

```
claude -p --output-format stream-json --input-format stream-json --verbose
```

- `--output-format stream-json`: the CLI emits one JSON event per line (messages, tool_use, tool_result, usage, etc.).
- `--input-format stream-json`: allows sending messages and responses via stdin during the session.
- Resumable sessions via `--resume <session_id>` / `--continue`.

**Complementary data sources** (statistics/account), described in the execution plan:
- **Statusline** hook (JSON with `model`, `context_window`, `cost`, `rate_limits` — current format: `limits[]` with `kind` = `session` | `weekly_all` | `weekly_scoped` and `scope.model.display_name`; legacy `five_hour`/`seven_day`/`seven_day_<model>` still parsed as a fallback).
- `/usage`, `/context`, `/cost` commands (or their programmatic equivalents).
- Session/transcript files in `~/.claude/`.

> **Recorded architecture decision:** the channel is the **CLI**, not the Anthropic API/Agent SDK directly. This keeps automatic parity with the official engine (auth, billing, subscription limits, new features) without reimplementing anything.

---

## 3. Technical stack (target)

| Layer | Technology |
|--------|-----------|
| Extension (host) | TypeScript, VS Code Extension API |
| UI (webview) | React + Vite, CSS with VSCode theme tokens (`var(--vscode-*)`) |
| Webview ↔ host communication | `postMessage` / `acquireVsCodeApi()` |
| Host ↔ engine communication | `child_process` (spawning `claude`), NDJSON parser |
| Diffs | Native VSCode diff API + custom webview rendering when needed |
| Testing | Vitest (unit), `@vscode/test-electron` (integration) |
| Packaging | `vsce` / `ovsx` (Open VSX for forks) |

**macOS and Linux are first-class, tested off this machine.** `.github/workflows/cross-platform.yml`
runs unit, integration (`test/integration/`), the webview harness and the live tests on macOS and
Ubuntu; `showcase.yml` produces the per-OS Marketplace images. Two constraints follow:
- `tootega.systemPrompt.text` has **two defaults**: the published one (Windows, in `package.json`)
  and `POSIX_DEFAULT_TEMPLATE` (`src/cli/SystemPromptTemplate.ts`), swapped in by
  `platformTemplate()` while the user keeps the published text. A change to the directive goes
  into both, or one OS silently keeps the old rule.
- Anything that spawns, kills or reads paths has a POSIX branch that only CI exercises
  (`test/ProcessGroupKill.test.ts` is the example): a change there is not verified until the
  macOS/Ubuntu jobs are green.

---

## 4. Feature catalog

**Origin** legend: `Claude GUI` = official Claude Code extension · `CLI` = engine capability to surface in the UI · `Cline` / `Roo·Kilo` / `Windsurf·Cascade` = feature seen in other agents that is worth incorporating · `Tootega` = our own differentiator.
**Prio** legend: `P0` MVP · `P1` essential post-MVP · `P2` differentiator.

### 4.1. Conversation and agent core

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| C1 | Chat with token-by-token streaming | Claude GUI | P0 |
| C2 | Render thinking blocks with toggle | CLI | P1 |
| C3 | Tool-call timeline (cards per tool, collapsible input/output) | Claude GUI | P0 |
| C4 | @-mention of files, folders, symbols | Claude GUI | P0 |
| C5 | Attach images / paste screenshot into the prompt | Claude GUI | P1 |
| C6 | Interrupt the agent at any time (stop) | CLI | P0 |
| C7 | Message queue (send follow-ups without waiting for a response) | Cline | P1 |
| C8 | Session history: list, resume, search, rename | CLI | P0 |
| C9 | Sort/filter sessions by date, **cost**, **tokens** | Cline | P2 |
| C10 | Subagents: view parallel threads and their progress | CLI | P1 |

### 4.2. Editing, diff, and human control

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| E1 | Side-by-side inline diff before writing | Claude GUI | P0 |
| E2 | Accept/reject change per file and per hunk | Roo·Kilo | P1 |
| E3 | Permission approval (Allow/Deny + Allow-always) | CLI | P0 |
| E4 | HITL mode vs. Agent-first mode (configurable auto-approve) | Roo·Kilo | P1 |
| E5 | Tool and command allowlist/denylist per session/project | Roo·Kilo / CLI | P1 |
| E6 | Plan mode: view, **edit**, and approve the plan before executing | Claude GUI | P0 |
| E7 | Plan preview with numbered steps and per-step approval | Windsurf·Cascade | P2 |
| E8 | Agent Todos panel (live list, status per item) | CLI | P1 |

### 4.3. Checkpoints and recovery

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| K1 | Automatic checkpoint before large changes | Claude GUI / Cline | P0 |
| K2 | Rewind from any message | Claude GUI | P1 |
| K3 | Restore modes: **Restore Files** · **Restore Files Only** · **Restore Files & Task** | Cline | P1 |
| K4 | Snapshot view (what changed in the checkpoint) | Cline | P2 |

### 4.4. Statistics, context, cache, and consumption *(heart of the product)*

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| S1 | **Context window** meter: used / remaining / limit (200K · 1M) | CLI | P0 |
| S2 | **Context breakdown**: system prompt, tools, MCP, messages, files, todos, thinking | CLI (`/context`) | P1 |
| S3 | **Cache**: write tokens, read tokens, hit-rate, and estimated savings | CLI / API usage | P1 |
| S4 | **Cost**: per request, per session, and cumulative (tokens + $) | Cline / CLI (`/cost`) | P0 |
| S5 | Tokens per category: input, output, cache-create, cache-read | CLI | P1 |
| S6 | **Subscription limits**: 5h and 7d windows, % used, and reset time | CLI (`rate_limits`) | P0 |
| S7 | **Pacing** indicator (consumption rate vs. limit) | Statusline / Tootega | P2 |
| S8 | Active model, effort, mode (plan/normal), workspace | CLI (statusline) | P0 |
| S9 | Alerts: context near the limit, imminent compaction, plan limit | Tootega | P1 |
| S10 | Consumption history/charts over time (session and daily) | Cline / Tootega | P2 |
| S11 | Visible **compaction** event (how much was condensed) | CLI | P2 |

### 4.5. Extensibility (surface what the CLI allows)

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| X1 | Slash commands (built-in + project/user custom) with autocomplete | CLI | P0 |
| X2 | Skills: list, describe, trigger | CLI | P1 |
| X3 | Custom subagents: list and select | CLI | P1 |
| X4 | MCP servers: status, exposed tools, connect/disconnect | CLI | P1 |
| X5 | Hooks: view configured ones and their triggers | CLI | P2 |
| X6 | `CLAUDE.md` / settings editor with validation | CLI | P1 |
| X7 | Persisted permission management (settings.json) | CLI | P1 |

### 4.6. Modes and productivity

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| M1 | Role-based modes (Code, Architect, Ask, Debug, Test) as presets | Roo·Kilo | P2 |
| M2 | Model and effort selector per session | CLI | P1 |
| M3 | Workspace awareness: open files, selection, terminal | Windsurf·Cascade | P2 |
| M4 | Project memory (persistent notes the agent consults) | Windsurf·Cascade | P2 |
| M5 | Multiple simultaneous sessions/tabs | Tootega | P2 |
| M6 | Git worktrees integration (session per branch) | Tootega | P2 |

### 4.7. Presentation and accessibility

| # | Feature | Origin | Prio |
|---|---------|--------|------|
| P1 | Theme synced with VSCode (light/dark/high-contrast) | Claude GUI | P0 |
| P2 | Rich Markdown + syntax highlighting in code blocks | Claude GUI | P0 |
| P3 | Keyboard shortcuts and full keyboard navigation | Claude GUI | P1 |
| P4 | **Bilingual i18n: pt-BR + international English**, runtime switching, follows the VSCode locale | Tootega | **P0** |
| P5 | Configurable UI density (compact/comfortable) | Tootega | P2 |

---

## 5. Code conventions

- **Language:** **English only** in the repository — identifiers, code, comments, documentation and commit messages. This is about the *source*; it does not affect the product, whose UI stays bilingual (see the i18n rule below).
- **Style:** follow the neighboring file's pattern (naming, comment density, language).
- **Do not reimplement the engine.** If you are tempted to replicate orchestration logic, stop — surface what the CLI already does.
- **Stream parsing:** version-tolerant — unknown events are ignored gracefully and never break the UI.
- **Security:** never log credential content; respect the CLI's permission model; do not bypass approval prompts.

### i18n (mandatory rule)

- **Every user-visible string goes through i18n.** No hardcoded text in the UI — use translation keys.
- **Supported locales:** `pt-BR` and `en` (**international** English, neutral — vocabulary and date/number formats without US/UK bias).
- **Default language:** follows `vscode.env.language`; falls back to `en` when the locale is not supported. Manual override available in settings.
- **Runtime switching** (no extension reload).
- Catalogs live in `l10n/` (`bundle.l10n.pt-br.json`, with `bundle.l10n.json` as the English base), via `vscode.l10n` on the host and an equivalent layer on the webview.
- Pluralization and interpolation are handled by the i18n layer, never by string concatenation.

---

## 6. Non-goals (out of scope)

- Do not replace or compete with the official extension at 1:1 parity — we aim for **consumption transparency and fine-grained control** as the differentiator.
- Do not talk to the Anthropic API directly for the **agent loop** (the channel is the CLI). **Exception:** isolated utility calls authenticated with the local Claude.ai OAuth token (`~/.claude/.credentials.json`) are allowed when they are *clean* (only what the task needs — no agent system prompt, no tools, no MCP, no project context) and not part of the agent orchestration. Examples: `GET /api/oauth/usage` (real usage, same as `/usage`, no token spend); the speech-to-text WebSocket (`/api/ws/speech_to_text/voice_stream`, no token spend); and dictation text correction via `POST /v1/messages` with Haiku (spends *minimal* subscription tokens, but sends only the instruction + text — far cleaner/faster than a CLI one-shot, which has ~5s cold start and loads the full system prompt + tools/MCP every call). Never write or log credentials.
- Do not implement our own billing/payment — the account and limits are those of the user's Claude subscription.
- Do not store user data outside their machine.

---

## 7. Related documents

- [Docs/execution-plan.md](Docs/execution-plan.md) — roadmap, milestones, and detailed requirements.
