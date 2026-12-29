// The last options the user picked in the panel (model, effort, permission), kept across windows
// and restarts so that a new conversation starts on them. Model and effort are kept per agent:
// they mean nothing to another one. Which agent was picked last lives in cli/Engine.ts.
import type { EngineId } from '../cli/Engine';

export interface Choice {
  model?: string;
  effort?: string;
  permission?: string;
}

interface Kept {
  permission?: string;
  agents?: Partial<Record<EngineId, { model?: string; effort?: string }>>;
}

/** What is needed of `vscode.Memento`. */
export interface Memory {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

const KEY = 'lastChoice';

export class LastChoice {
  constructor(private readonly memory: Memory) {}

  of(engine: EngineId): Choice {
    const k = this.kept();
    return { ...k.agents?.[engine], permission: k.permission };
  }

  /** Keeps what was picked; a field set to undefined is forgotten, and the setting counts again. */
  keep(engine: EngineId, picked: Choice): void {
    const k = this.kept();
    const { permission, ...ofAgent } = picked;
    void this.memory.update(KEY, {
      permission: 'permission' in picked ? permission : k.permission,
      agents: { ...k.agents, [engine]: { ...k.agents?.[engine], ...ofAgent } },
    } satisfies Kept);
  }

  private kept(): Kept {
    return this.memory.get<Kept>(KEY) ?? {};
  }
}
