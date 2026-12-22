// Tails the `.output` files the engine writes for background commands (run_in_background).
//
// The CLI already persists every background command's stdout/stderr to
// `<temp>/claude/<project>/<session>/tasks/<task_id>.output` and tells the agent to `Read` it for
// interim output. We do the same for the user: read only the bytes appended since the last look
// and hand them to the UI. Nothing here runs or controls the task — it is a read-only view of a
// file the engine owns, so the founding principle (presentation layer only) holds.
import { promises as fs } from 'fs';
import { StringDecoder } from 'string_decoder';

const POLL_MS = 500;
/** First look at a file that already holds a lot: show only its tail. */
const FIRST_READ_MAX = 16 * 1024;
/** Per tick cap, so a chatty build cannot flood the webview channel. */
const TICK_READ_MAX = 64 * 1024;

interface Tail {
  path: string;
  offset: number;
  decoder: StringDecoder;
  timer?: NodeJS.Timeout;
  reading: boolean;
  first: boolean;
  chain: Promise<void>;
}

/**
 * Where a background task's output goes. The host decides the surface (VS Code: one terminal per
 * task in the Terminal panel); the Session only reports begin → chunks → verdict.
 */
export interface BgOutputSink {
  begin(id: string, info: { tool: string; label: string; command?: string }): void;
  write(id: string, chunk: string): void;
  end(id: string, verdict: { status: string; exitCode?: number }): void;
}

/** Extracts the task id and the output path from a background launch's tool_result text. */
export function parseBgLaunch(text: string): { id: string; path: string } | undefined {
  const path = /Output is being written to:\s*(.+?\.output)\b/.exec(text)?.[1];
  if (!path) return undefined;
  const id =
    /running in background with ID:\s*([\w-]+)/i.exec(text)?.[1] ??
    /([\w-]+)\.output$/.exec(path)?.[1];
  return id ? { id, path: path.trim() } : undefined;
}

export class BgOutputTail {
  private tails = new Map<string, Tail>();
  // Tasks whose output was already read to the end. Both `task_updated` and
  // `task_notification` end a task; without this the second one would re-read the whole file.
  private drained = new Set<string>();

  constructor(private onChunk: (id: string, chunk: string) => void) {}

  has(id: string): boolean {
    return this.tails.has(id);
  }

  start(id: string, path: string): void {
    if (this.tails.has(id) || this.drained.has(id)) return;
    const tail = newTail(path);
    this.tails.set(id, tail);
    tail.timer = setInterval(() => void this.read(id, tail), POLL_MS);
    void this.read(id, tail);
  }

  /** Final read (what the task wrote right before exiting), then stop following. */
  async finish(id: string, path?: string): Promise<void> {
    if (this.drained.has(id)) return;
    const tail = this.tails.get(id);
    if (!tail) {
      // Never followed (e.g. the launch result came in a shape we did not parse): show the
      // file once anyway, so a finished task still has its output in the card.
      if (!path) return;
      this.drained.add(id);
      await this.read(id, newTail(path), true);
      return;
    }
    this.drained.add(id);
    if (tail.timer) clearInterval(tail.timer);
    tail.timer = undefined;
    this.tails.delete(id);
    await this.read(id, tail, true);
  }

  stop(id: string): void {
    const tail = this.tails.get(id);
    if (!tail) return;
    if (tail.timer) clearInterval(tail.timer);
    this.tails.delete(id);
  }

  stopAll(): void {
    for (const id of [...this.tails.keys()]) this.stop(id);
    this.drained.clear();
  }

  /** Reads are serialised per tail: a poll tick is skipped while one runs, the final drain waits. */
  private read(id: string, tail: Tail, drain = false): Promise<void> {
    if (tail.reading && !drain) return tail.chain;
    tail.reading = true;
    tail.chain = tail.chain.then(() => this.readNow(id, tail, drain));
    return tail.chain;
  }

  private async readNow(id: string, tail: Tail, drain: boolean): Promise<void> {
    try {
      const st = await fs.stat(tail.path).catch(() => undefined);
      if (!st) return; // not created yet
      if (st.size < tail.offset) tail.offset = 0; // truncated / rewritten
      if (tail.first && st.size - tail.offset > FIRST_READ_MAX) tail.offset = st.size - FIRST_READ_MAX;
      tail.first = false;
      let out = '';
      while (st.size > tail.offset) {
        const len = Math.min(st.size - tail.offset, TICK_READ_MAX);
        const buf = Buffer.alloc(len);
        const fh = await fs.open(tail.path, 'r');
        let n = 0;
        try {
          n = (await fh.read(buf, 0, len, tail.offset)).bytesRead;
        } finally {
          await fh.close();
        }
        if (n <= 0) break;
        tail.offset += n;
        out += tail.decoder.write(buf.subarray(0, n));
        if (!drain) break;
      }
      if (drain) out += tail.decoder.end();
      if (out) this.onChunk(id, out);
    } catch {
      // The file belongs to the engine; any race (deleted, locked) just means "nothing new".
    } finally {
      tail.reading = false;
    }
  }
}

function newTail(path: string): Tail {
  return { path, offset: 0, decoder: new StringDecoder('utf8'), reading: false, first: true, chain: Promise.resolve() };
}
