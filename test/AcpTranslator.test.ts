// The ACP bridge's translation, driven with payloads captured from agy 1.6.4 and copilot 1.0.129.
import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import {
  AGENTS,
  AcpTranslator,
  acpPolicyFor,
  contentOfAnswers,
  copilotPlan,
  editStaysIn,
  fieldsOfSchema,
  modelsOfList,
  modelsOfOption,
  normPath,
  permissionOutcome,
  planBuckets,
  planOfCall,
  rateLimitEvents,
  resultOfCall,
  toolOfCall,
  type AgentId,
} from '../shared/acp/translator';

type Ev = Record<string, any>;

function run(agent: AgentId = 'antigravity') {
  const out: Ev[] = [];
  const rec: Ev[] = [];
  const tr = new AcpTranslator(AGENTS[agent], (e) => out.push(e), (e) => rec.push(e), 'x');
  tr.init({ sessionId: 's1', cwd: 'D:/p', model: 'gemini-4-neon' });
  tr.beginTurn();
  const u = (sessionUpdate: string, rest: Ev = {}) => tr.update({ sessionUpdate, ...rest });
  const text = (t: string) => u('agent_message_chunk', { content: { type: 'text', text: t } });
  return { out, rec, tr, u, text, of: (t: string) => out.filter((e) => e.type === t) };
}

/** The usage of each call, as the Cockpit totals it. */
const usages = (out: Ev[]) => out.filter((e) => e.type === 'assistant' && !e.message.content.length).map((e) => e.message.usage);

describe('ACP: permission modes', () => {
  it('Antigravity has the same four modes; bypass is a flag of its process', () => {
    expect(acpPolicyFor('antigravity', 'default').modeId).toBe('default');
    expect(acpPolicyFor('antigravity', 'acceptEdits').modeId).toBe('accept-edits');
    expect(acpPolicyFor('antigravity', 'auto').modeId).toBe('auto');
    expect(acpPolicyFor('antigravity', 'plan')).toMatchObject({ modeId: 'plan', plan: true });
    expect(acpPolicyFor('antigravity', 'bypassPermissions').launch).toEqual(['--dangerously-skip-permissions']);
  });

  it('Copilot has no "accept edits": the bridge answers those itself', () => {
    const p = acpPolicyFor('copilot', 'acceptEdits');
    expect(p.autoAcceptEdits).toBe(true);
    expect(p.modeId).toMatch(/#agent$/);
    expect(acpPolicyFor('copilot', 'plan').modeId).toMatch(/#plan$/);
    expect(acpPolicyFor('copilot', 'auto').config).toEqual({ allow_all: 'auto' });
    expect(acpPolicyFor('copilot', 'bypassPermissions').config).toEqual({ allow_all: 'on' });
    // The default says so too: a session resumed after a bypass must ask again.
    expect(acpPolicyFor('copilot', 'default').config).toEqual({ allow_all: 'off' });
  });

  it('"do not ask" is a refusal made by the bridge, in both', () => {
    for (const a of ['antigravity', 'copilot'] as const) expect(acpPolicyFor(a, 'dontAsk').denyAll).toBe(true);
  });
});

describe('ACP: tools', () => {
  it('shows each agent call as the Claude tool with a card for it', () => {
    expect(toolOfCall({ toolCallId: '1', kind: 'execute', title: 'echo done', rawInput: { CommandLine: 'echo done', toolSummary: 'Echo' } }))
      .toEqual({ name: 'Bash', input: { command: 'echo done', description: 'Echo' } });
    expect(toolOfCall({ toolCallId: '2', kind: 'execute', title: 'dir', rawInput: { command: 'dir' } })).toEqual({ name: 'Bash', input: { command: 'dir' } });
    expect(toolOfCall({ toolCallId: '3', kind: 'read', locations: [{ path: 'C:\\p\\a.txt' }] })).toEqual({ name: 'Read', input: { file_path: 'C:\\p\\a.txt' } });
    expect(toolOfCall({ toolCallId: '4', kind: 'other', name: 'ask_question', title: 'Run ask_question', rawInput: { a: 1 } }))
      .toEqual({ name: 'ask_question', input: { a: 1 } });
  });

  it('an edit is a Write when there was no text before, an Edit otherwise', () => {
    const diff = (oldText: string | null) => ({ toolCallId: 'e', kind: 'edit', content: [{ type: 'diff', path: '/C:/p/a.txt', oldText, newText: 'new' }] });
    expect(toolOfCall(diff(null))).toEqual({ name: 'Write', input: { file_path: 'C:/p/a.txt', content: 'new' } });
    expect(toolOfCall(diff('old'))).toEqual({ name: 'Edit', input: { file_path: 'C:/p/a.txt', old_string: 'old', new_string: 'new' } });
  });

  it('Antigravity writes Windows paths with a leading slash', () => {
    expect(normPath('/C:/Users/x/a.txt')).toBe('C:/Users/x/a.txt');
    expect(normPath('/home/x/a.txt')).toBe('/home/x/a.txt');
  });

  it('a command result is its output, without the frame each agent puts around it', () => {
    const agy = { toolCallId: 'c', kind: 'execute', status: 'completed', rawOutput: { exit_code: 0 },
      content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\ndone\r\n' } }] };
    expect(resultOfCall(agy)).toEqual({ text: 'done', isError: false });
    const copilot = { toolCallId: 'c', kind: 'execute', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'done\n<shellId: 0 completed with exit code 0>' } }] };
    expect(resultOfCall(copilot)).toEqual({ text: 'done', isError: false });
    expect(resultOfCall({ toolCallId: 'c', kind: 'execute', status: 'completed', rawOutput: { exit_code: 2 }, content: [] }))
      .toEqual({ text: 'Exit code 2', isError: true });
  });

  it('"accept edits" only covers files inside the workspace', () => {
    const edit = (p: string) => ({ toolCallId: 'e', kind: 'edit', content: [{ type: 'diff', path: p, newText: '' }] });
    const cwd = path.resolve('/work/proj');
    expect(editStaysIn(edit(path.join(cwd, 'src', 'a.ts')), cwd, path.relative)).toBe(true);
    expect(editStaysIn(edit(path.resolve('/work/other/a.ts')), cwd, path.relative)).toBe(false);
    expect(editStaysIn({ toolCallId: 'x', kind: 'execute' }, cwd, path.relative)).toBe(false);
  });

  it('the answer to an approval picks the option of the right kind', () => {
    const opts = [
      { optionId: 'a1', kind: 'allow_once' },
      { optionId: 'aa', kind: 'allow_always' },
      { optionId: 'r1', kind: 'reject_once' },
    ];
    expect(permissionOutcome(opts, true, false)).toEqual({ outcome: 'selected', optionId: 'a1' });
    expect(permissionOutcome(opts, true, true)).toEqual({ outcome: 'selected', optionId: 'aa' });
    expect(permissionOutcome(opts, false, false)).toEqual({ outcome: 'selected', optionId: 'r1' });
    // Antigravity offers no "always": allowing forever is allowing once.
    expect(permissionOutcome([opts[0], opts[2]], true, true)).toEqual({ outcome: 'selected', optionId: 'a1' });
    expect(permissionOutcome([], false, false)).toEqual({ outcome: 'cancelled' });
  });
});

describe('ACP: plan mode', () => {
  const agyPlan = {
    toolCallId: 'p', kind: 'edit', name: 'write_file',
    rawInput: { Path: 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\s1\\implementation_plan.md', Content: '## Plan\n1. a' },
  };

  it('the plan is what the agent saves in its own plan file', () => {
    expect(planOfCall(agyPlan)).toBe('## Plan\n1. a');
    expect(planOfCall({ toolCallId: 'p', kind: 'edit', content: [{ type: 'diff', path: 'C:\\Users\\u\\.copilot\\session-state\\s1\\plan.md', oldText: '', newText: '1. a\n' }] }))
      .toBe('1. a\n');
    expect(planOfCall({ toolCallId: 'p', kind: 'other', title: 'session_artifacts', rawInput: { operation: 'write', path: 'plan.md', content: '1. a' } })).toBe('1. a');
    expect(planOfCall({ toolCallId: 'p', kind: 'edit', rawInput: '*** Begin Patch\n*** Add File: C:\\Users\\u\\.copilot\\session-state\\s1\\plan.md\n+1. a\n+2. b\n*** End Patch\n' }))
      .toBe('1. a\n2. b');
    expect(planOfCall({ toolCallId: 'p', kind: 'edit', rawInput: { Path: 'C:\\p\\plan.md', Content: 'x' } })).toBeUndefined();
  });

  it('saving the plan draws no card: the plan is shown in its approval', () => {
    const r = run();
    r.u('tool_call', { ...agyPlan, status: 'in_progress' });
    r.u('tool_call_update', { ...agyPlan, status: 'completed' });
    expect(r.tr.plan).toBe('## Plan\n1. a');
    expect(r.out.some((e) => JSON.stringify(e).includes('tool_use'))).toBe(false);
  });
});

describe('ACP: questions', () => {
  it('Antigravity: a choice with its values, and the "other" field as the free answer', () => {
    const schema = { type: 'object', properties: {
      q1: { type: 'string', title: 'Which option do you prefer?', oneOf: [{ const: '1', title: 'Option A' }, { const: '2', title: 'Option B' }] },
      q1_other: { type: 'string', title: 'Other' },
    } };
    const fields = fieldsOfSchema(schema, 'The agent has a question.');
    expect(fields.map((f) => f.question)).toEqual([
      { question: 'Which option do you prefer?', header: '', multiSelect: false, options: [{ label: 'Option A', description: '' }, { label: 'Option B', description: '' }] },
    ]);
    expect(contentOfAnswers(fields, ['Option B'])).toEqual({ q1: '2' });
    expect(contentOfAnswers(fields, ['neither'])).toEqual({ q1_other: 'neither' });
    expect(contentOfAnswers(fields, [''])).toBeUndefined();
  });

  it('Copilot: the message is the question when the field only has a label', () => {
    const schema = { type: 'object', properties: { choice: { type: 'string', title: 'Preference', enum: ['Option A', 'Option B'] } } };
    const fields = fieldsOfSchema(schema, 'Do you prefer option A or option B?');
    expect(fields[0].question).toMatchObject({ question: 'Do you prefer option A or option B?', header: 'Preference' });
    expect(contentOfAnswers(fields, ['Option A'])).toEqual({ choice: 'Option A' });
  });

  it('answers keep the type the form asks for', () => {
    const schema = { type: 'object', properties: {
      ok: { type: 'boolean', title: 'Proceed with the change now?' },
      n: { type: 'integer', title: 'How many files should be touched?' },
      tags: { type: 'array', title: 'Which areas are affected by it?', items: { enum: ['ui', 'host'] } },
    } };
    const fields = fieldsOfSchema(schema, '');
    expect(fields[2].question.multiSelect).toBe(true);
    expect(contentOfAnswers(fields, ['true', '3', 'ui, host'])).toEqual({ ok: true, n: 3, tags: ['ui', 'host'] });
  });
});

describe('ACP: the stream', () => {
  it('text is streamed and then emitted whole, once', () => {
    const r = run();
    r.text('Hel');
    r.text('lo');
    r.tr.promptEnded({ stopReason: 'end_turn' });
    r.tr.endTurn('end_turn');
    const deltas = r.of('stream_event').filter((e) => e.event.type === 'content_block_delta').map((e) => e.event.delta.text);
    expect(deltas).toEqual(['Hel', 'lo']);
    const whole = r.rec.filter((e) => e.type === 'assistant');
    expect(whole).toHaveLength(1);
    expect(whole[0].message.content).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(r.of('result')[0]).toMatchObject({ subtype: 'success', result: 'Hello', total_cost_usd: 0 });
  });

  it('a tool call is a card and its result, both in the transcript', () => {
    const r = run();
    const call = { toolCallId: 'c1', kind: 'execute', title: 'echo done', rawInput: { CommandLine: 'echo done' } };
    r.u('tool_call', { ...call, status: 'in_progress' });
    r.u('tool_call_update', { ...call, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] });
    const use = r.rec.find((e) => e.type === 'assistant');
    expect(use?.message.content[0]).toMatchObject({ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'echo done' } });
    const res = r.rec.find((e) => e.type === 'user');
    expect(res?.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: 'done' });
  });

  it('an edit waits for its diff before drawing the card', () => {
    const r = run('copilot');
    r.u('tool_call', { toolCallId: 'e1', kind: 'edit', title: 'Edit a.txt', status: 'pending' });
    expect(r.out.some((e) => e.type === 'assistant')).toBe(false);
    r.u('tool_call_update', { toolCallId: 'e1', status: 'completed', content: [{ type: 'diff', path: 'D:/p/a.txt', oldText: 'a', newText: 'b' }] });
    const use = r.out.find((e) => e.type === 'assistant');
    expect(use?.message.content[0]).toMatchObject({ name: 'Edit', input: { file_path: 'D:/p/a.txt', old_string: 'a', new_string: 'b' } });
  });

  it('a turn that ends with a call still open closes its card', () => {
    const r = run();
    r.u('tool_call', { toolCallId: 'c1', kind: 'execute', title: 'sleep 99', status: 'in_progress' });
    r.tr.settle('Interrupted.', true);
    expect(r.out.at(-1)?.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: 'Interrupted.', is_error: true });
    // An interrupted turn gets no `result`: the host already closed it.
    expect(r.of('result')).toHaveLength(0);
  });

  it('the agent checklist is the TodoWrite card', () => {
    const r = run();
    r.u('plan', { entries: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c' }] });
    const todos = r.out.find((e) => e.type === 'assistant')?.message.content[0];
    expect(todos).toMatchObject({ name: 'TodoWrite' });
    expect(todos.input.todos.map((t: Ev) => t.status)).toEqual(['completed', 'in_progress', 'pending']);
  });

  it('a stop that is not the end of the answer is an error with the reason', () => {
    const r = run('copilot');
    r.tr.promptEnded({ stopReason: 'refusal' });
    r.tr.endTurn('refusal');
    expect(r.of('result')[0]).toMatchObject({ is_error: true, result: 'Copilot refused to answer.' });
  });
});

describe('ACP: usage', () => {
  const meta = (inputTokens: number, cachedReadTokens: number, outputTokens: number) =>
    ({ _meta: { antigravity: { turnUsage: { inputTokens, cachedReadTokens, outputTokens } } } });

  it('Antigravity: each call is the difference of the running usage, cached tokens apart', () => {
    const r = run();
    r.u('usage_update', { used: 13081, size: 1048576, ...meta(12820, 0, 261) });
    r.u('usage_update', { used: 13153, size: 1048576, ...meta(15321, 10603, 310) });
    r.tr.promptEnded({ stopReason: 'end_turn', usage: { inputTokens: 17453, cachedReadTokens: 21658, outputTokens: 381 } });
    r.tr.endTurn('end_turn');
    expect(usages(r.out)).toEqual([
      { input_tokens: 12820, output_tokens: 261, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { input_tokens: 2501, output_tokens: 49, cache_read_input_tokens: 10603, cache_creation_input_tokens: 0 },
      // What the running usage did not cover: the last call.
      { input_tokens: 2132, output_tokens: 71, cache_read_input_tokens: 11055, cache_creation_input_tokens: 0 },
    ]);
    expect(r.of('result')[0].usage).toEqual({ input_tokens: 17453, output_tokens: 381, cache_read_input_tokens: 21658, cache_creation_input_tokens: 0 });
    expect(r.out.find((e) => e.subtype === 'context_window')?.context_window).toBe(1048576);
  });

  it('no usage event is emitted when the turn end adds nothing', () => {
    const r = run();
    r.u('usage_update', { used: 100, size: 1000, ...meta(90, 0, 10) });
    r.tr.promptEnded({ stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 10 } });
    expect(usages(r.out)).toHaveLength(1);
  });

  it('Copilot: each call adds up to the context it left; the turn is the agent total', () => {
    const r = run('copilot');
    r.text('x'.repeat(40)); // ~10 tokens of output
    r.u('usage_update', { used: 18000, size: 922000 });
    r.u('usage_update', { used: 19000, size: 922000 });
    // Copilot's input already contains the cached tokens.
    r.tr.promptEnded({ stopReason: 'end_turn', usage: { inputTokens: 36000, cachedReadTokens: 16000, outputTokens: 120 } });
    r.tr.endTurn('end_turn');
    const calls = usages(r.out);
    expect(calls).toHaveLength(2);
    for (const [i, used] of [18000, 19000].entries()) {
      const u = calls[i];
      expect(u.input_tokens + u.cache_read_input_tokens + u.output_tokens).toBe(used);
    }
    // The second call found the first one's context cached.
    expect(calls[1].cache_read_input_tokens).toBe(18000);
    expect(r.of('result')[0].usage).toEqual({ input_tokens: 20000, output_tokens: 120, cache_read_input_tokens: 16000, cache_creation_input_tokens: 0 });
  });

  it('a turn of several prompts adds them up (a plan approved, a denial explained)', () => {
    const r = run();
    r.u('usage_update', { used: 100, size: 1000, ...meta(90, 0, 10) });
    r.tr.promptEnded({ stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 10 } });
    // The second prompt's running usage starts from zero again.
    r.u('usage_update', { used: 150, size: 1000, ...meta(30, 100, 20) });
    r.tr.promptEnded({ stopReason: 'end_turn', usage: { inputTokens: 30, cachedReadTokens: 100, outputTokens: 20 } });
    r.tr.endTurn('end_turn');
    expect(usages(r.out)).toHaveLength(2);
    expect(r.of('result')[0].usage).toEqual({ input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 });
  });

  it('the usage a session announces when it opens is a state, not a call', () => {
    const out: Ev[] = [];
    const tr = new AcpTranslator(AGENTS.antigravity, (e) => out.push(e));
    tr.update({ sessionUpdate: 'usage_update', used: 5000, size: 1048576 });
    expect(usages(out)).toHaveLength(0);
    expect(out.find((e) => e.subtype === 'context_window')).toBeTruthy();
  });
});

describe('ACP: account', () => {
  it('Antigravity quota becomes the limit meters', () => {
    const evs = rateLimitEvents([
      { window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-31T17:35:17Z' },
      { window: '5h', remaining_fraction: 0.1 },
      { window: '5h' },
    ]) as Ev[];
    expect(evs).toHaveLength(2);
    expect(evs[0].rate_limit_info).toMatchObject({ rateLimitType: 'seven_day', status: 'allowed', resetsAt: 1798738517 });
    expect(evs[0].rate_limit_info.utilization).toBeCloseTo(0.1);
    expect(evs[1].rate_limit_info).toMatchObject({ rateLimitType: 'five_hour', status: 'allowed_warning' });
  });

  it('Copilot quota becomes the plan meters, the one the agent spends first', () => {
    // `account.getQuota` of copilot 1.0.129, a Pro account.
    const unlimited = { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 100, overage: 0, hasQuota: true, overageEntitlement: 0 };
    const snapshots = {
      chat: unlimited,
      completions: unlimited,
      premium_interactions: {
        isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 1, usageAllowedWithExhaustedQuota: true, overage: 0,
        overageAllowedWithExhaustedQuota: true, remainingPercentage: 99.9, resetDate: '2027-01-01T00:00:00.000Z', hasQuota: true, overageEntitlement: 5000,
      },
    };
    const [credits, extra, ...rest] = planBuckets(snapshots) as Ev[];
    expect(rest).toEqual([]);
    expect(credits).toMatchObject({ kind: 'premium_interactions', used: 1, limit: 1500, resetsAt: '2027-01-01T00:00:00.000Z' });
    expect(credits.usedPct).toBeCloseTo(0.001);
    expect(extra).toEqual({ kind: 'overage', usedPct: 0, used: 0, limit: 5000, resetsAt: '2027-01-01T00:00:00.000Z' });
  });

  it('Copilot Free: the quotas it has, none for what the plan lacks, no budget to go over', () => {
    const quota = (limit: number, used: number, hasQuota = true) => ({
      isUnlimitedEntitlement: false, entitlementRequests: limit, usedRequests: used, overage: 0, overageAllowedWithExhaustedQuota: false, hasQuota,
    });
    const buckets = planBuckets({ completions: quota(2000, 500), premium_interactions: quota(0, 0, false), chat: quota(200, 250) }) as Ev[];
    expect(buckets.map((b) => b.kind)).toEqual(['chat', 'completions']);
    expect(buckets[0].usedPct).toBe(1); // spent past the ceiling
    expect(buckets[1].usedPct).toBeCloseTo(0.25);
    expect(planBuckets(undefined)).toEqual([]);
  });

  it('Copilot plan is the word GitHub sells it by', () => {
    expect(copilotPlan({ copilot_plan: 'individual', access_type_sku: 'monthly_subscriber_quota' })).toBe('pro');
    expect(copilotPlan({ copilot_plan: 'individual_pro' })).toBe('pro+');
    expect(copilotPlan({ copilot_plan: 'individual', access_type_sku: 'free_limited_copilot' })).toBe('free');
    expect(copilotPlan({ copilot_plan: 'business' })).toBe('business');
    expect(copilotPlan(undefined)).toBeUndefined();
  });

  it('the catalogue folds the thinking levels into each model', () => {
    const list = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'gemini-4-neon-low\tGemini Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    ].join('\n');
    expect(modelsOfList(list)).toEqual([
      { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high', 'xhigh'] },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['medium'] },
    ]);
  });

  it('Copilot catalogue is the model option of a session, with what each model costs', () => {
    const option = { id: 'model', currentValue: 'claude-haiku-4.5', options: [
      { value: 'auto', name: 'Auto', _meta: null },
      { value: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', _meta: { copilotUsage: '0.33x' } },
    ] };
    expect(modelsOfOption(option)).toEqual([
      { id: 'auto', label: 'Auto', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: false },
      { id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5 · 0.33x', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
    ]);
    // Not published yet (the account's catalogue is not known): nothing to offer.
    expect(modelsOfOption(undefined)).toEqual([]);
  });
});
