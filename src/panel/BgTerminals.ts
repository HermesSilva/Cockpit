// Background commands (run_in_background) shown where a developer expects them: the Terminal
// panel. One read-only terminal per task, fed with what the engine writes to the task's
// `.output` file (see session/BgOutputTail.ts). It runs nothing — typing in it does nothing — the
// process belongs to the CLI; this only shows what it is doing.
import * as vscode from 'vscode';
import type { BgOutputSink } from '../session/BgOutputTail';

const NAME_MAX = 48;
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

/** Pseudoterminal that only displays text. What arrives before VS Code opens it is buffered. */
class OutputPty implements vscode.Pseudoterminal {
  private writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private opened = false;
  private pending: string[] = [];

  constructor(private onClosed: () => void) {}

  open(): void {
    this.opened = true;
    for (const text of this.pending) this.writeEmitter.fire(text);
    this.pending = [];
  }

  close(): void {
    this.onClosed();
  }

  handleInput(): void {
    // Read-only: the CLI owns the process, there is no stdin to send keys to.
  }

  write(text: string): void {
    // A terminal needs CR LF; lone LFs would staircase. CRs alone (progress bars) stay as they are.
    const out = text.replace(/\r?\n/g, '\r\n');
    if (this.opened) this.writeEmitter.fire(out);
    else this.pending.push(out);
  }
}

export class BgTerminals implements BgOutputSink {
  private terms = new Map<string, { terminal: vscode.Terminal; pty: OutputPty }>();

  begin(id: string, info: { tool: string; label: string; command?: string }): void {
    if (this.terms.has(id)) return;
    const label = info.label.length > NAME_MAX ? info.label.slice(0, NAME_MAX - 1) + '…' : info.label;
    const pty = new OutputPty(() => this.terms.delete(id));
    const terminal = vscode.window.createTerminal({
      name: `Cockpit · ${label}`,
      pty,
      iconPath: new vscode.ThemeIcon('terminal'),
      isTransient: true, // the task's process does not survive a window reload; neither should this
    });
    this.terms.set(id, { terminal, pty });
    pty.write(`${DIM}${info.tool} · ${info.label}${RESET}\n`);
    if (info.command) pty.write(`${DIM}$ ${info.command}${RESET}\n`);
    terminal.show(true); // reveal the panel without taking the caret away from where the user is
  }

  write(id: string, chunk: string): void {
    this.terms.get(id)?.pty.write(chunk);
  }

  end(id: string, verdict: { status: string; exitCode?: number }): void {
    const t = this.terms.get(id);
    if (!t) return;
    const failed = verdict.status === 'failed' || (verdict.exitCode !== undefined && verdict.exitCode !== 0);
    const stopped = verdict.status === 'killed' || verdict.status === 'stopped';
    const line = failed
      ? `${RED}✕ ${verdict.exitCode !== undefined ? vscode.l10n.t('Failed · exit {0}', verdict.exitCode) : vscode.l10n.t('Failed')}`
      : stopped
        ? `${YELLOW}■ ${vscode.l10n.t('Stopped')}`
        : `${GREEN}✓ ${vscode.l10n.t('Done')}`;
    // The terminal stays open with the whole story; the user closes it like any other.
    t.pty.write(`\n${line}${RESET}\n`);
  }

  dispose(): void {
    for (const { terminal } of this.terms.values()) terminal.dispose();
    this.terms.clear();
  }
}
