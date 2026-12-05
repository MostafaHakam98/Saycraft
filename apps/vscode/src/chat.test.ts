import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionFailure } from '@jarvis/audio/errors';
import { Chat, clampMode, type ChatPatch, type ConversationRef, type Entry } from './chat.js';
import { UsageLimitReached, type Agent, type AgentId, type SteerResult, type TurnHooks, type TurnInput } from './agents/types.js';
import type { RefineInput, RefineMode, Refiner } from './refine.js';

class FakeAgent implements Agent {
  readonly label: string;
  runs: TurnInput[] = [];
  steer?: (input: TurnInput) => Promise<SteerResult>;
  branch?: (cwd: string, conversationId: string, promptId: string) => Promise<string | undefined>;
  script: (hooks: TurnHooks, signal: AbortSignal) => Promise<void> = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); hooks.emit({ type: 'textDone', id: 'm1', text: 'Hi' }); hooks.emit({ type: 'done', summary: '1s' }); };
  constructor(readonly id: AgentId) { this.label = id; }
  async check() {}
  async list() { return []; }
  async history() { return [{ role: 'user' as const, text: 'earlier question' }, { role: 'assistant' as const, text: 'earlier answer' }]; }
  async run(input: TurnInput, hooks: TurnHooks, signal: AbortSignal) { this.runs.push(input); await this.script(hooks, signal); }
  async complete() { return ''; }
  dispose() {}
}
class FakeRefiner implements Refiner {
  inputs: RefineInput[] = [];
  timeoutMs?: number;
  reply: (input: RefineInput, signal: AbortSignal) => Promise<string> = async input => `Refined: ${input.text}`;
  constructor(public mode: RefineMode) {}
  async refine(input: RefineInput, signal: AbortSignal) { this.inputs.push(input); return { text: await this.reply(input, signal), by: 'Claude · sonnet' }; }
}
function fixture(refiner?: Refiner) {
  const agents = { claude: new FakeAgent('claude'), gemini: new FakeAgent('gemini'), codex: new FakeAgent('codex') };
  const remembered = new Map<AgentId, ConversationRef | undefined>();
  const patches: ChatPatch[] = [];
  const chat = new Chat(agents, '/work', { conversation: agent => remembered.get(agent), remember: (agent, value) => remembered.set(agent, value) }, patch => patches.push(patch), 'claude', 'ask', refiner, 'shop');
  return { chat, agents, remembered, patches };
}
const kinds = (entries: Entry[]) => entries.map(entry => entry.kind);

test('a first turn starts a conversation, remembers it, and the next turn resumes it', async () => {
  const { chat, agents, remembered } = fixture();
  await chat.send('Explain the build');
  assert.deepEqual(kinds(chat.transcript), ['user', 'assistant', 'done']);
  assert.equal(agents.claude.runs[0]!.conversationId, undefined);
  assert.deepEqual(remembered.get('claude'), { id: 'S1', title: 'Explain the build' });
  await chat.send('And the tests?');
  assert.equal(agents.claude.runs[1]!.conversationId, 'S1');
  assert.equal(chat.state.busy, false);
});

test('attachments are appended to the prompt and cleared after sending', async () => {
  const { chat, agents } = fixture();
  chat.attach({ id: 'a', label: 'src/x.ts:1-2', content: 'Selected code from src/x.ts' });
  assert.equal(chat.state.attachments.length, 1);
  await chat.send('Fix this');
  assert.equal(agents.claude.runs[0]!.text, 'Fix this\n\nSelected code from src/x.ts');
  assert.deepEqual(chat.state.attachments, []);
  const user = chat.transcript[0];
  assert.ok(user?.kind === 'user' && user.attachments[0] === 'src/x.ts:1-2');
});

test('images reach the agent as image inputs and voice turns are marked independently of text context', async () => {
  const { chat, agents } = fixture();
  const image = { mimeType: 'image/png' as const, base64: 'iVBORw0KGgo=' };
  chat.attach({ id: 'image', label: 'screenshot.png', content: '', image });
  assert.match(chat.state.attachments[0]!.preview!, /^data:image\/png;base64,/);
  await chat.send('اشرح الصورة', true);
  assert.equal(agents.claude.runs[0]!.text, 'اشرح الصورة');
  assert.deepEqual(agents.claude.runs[0]!.images, [image]);
  assert.equal(agents.claude.runs[0]!.voice, true);
  assert.deepEqual(chat.state.attachments, []);
});

test('usage is retained for each agent and merges quota windows with token updates', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'usage', usage: { windows: [{ label: '5h', usedPercent: 42 }] } });
    hooks.emit({ type: 'usage', usage: { inputTokens: 500, outputTokens: 30 } });
  };
  await chat.send('Hi');
  assert.equal(chat.state.usage?.windows?.[0]?.usedPercent, 42);
  assert.equal(chat.state.usage?.inputTokens, 500);
  await chat.setAgent('codex'); assert.ok(!chat.state.usage);
  await chat.setAgent('claude'); assert.deepEqual(chat.state.usage, { windows: [{ label: '5h', usedPercent: 42 }], inputTokens: 500, outputTokens: 30 });
});

test('cache reports survive quota-only updates and clear when unavailable or when the conversation changes', async () => {
  const { chat, agents } = fixture();
  const cache = { inputTokens: 1000, readTokens: 700, writeTokens: 150 };
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'usage', usage: { inputTokens: 1000, cache } });
    hooks.emit({ type: 'usage', usage: { windows: [{ label: '5h', usedPercent: 42 }] } });
  };
  await chat.send('Hi');
  assert.deepEqual(chat.state.usage?.cache, cache);
  agents.claude.script = async hooks => hooks.emit({ type: 'usage', usage: { inputTokens: 1200, cache: null } });
  await chat.send('Continue');
  assert.equal(chat.state.usage?.cache, null);
  assert.equal(chat.state.usage?.windows?.[0]?.usedPercent, 42);
  agents.claude.script = async hooks => hooks.emit({ type: 'usage', usage: { inputTokens: 1000, cache } });
  for (const change of [() => chat.select(undefined), () => chat.select({ id: 'OTHER', title: 'Other conversation' }), () => chat.restore(chat.snapshot)]) {
    await chat.send('Hi');
    assert.deepEqual(chat.state.usage?.cache, cache);
    await change();
    assert.equal(chat.state.usage?.cache, undefined);
    assert.equal(chat.state.usage?.windows?.[0]?.usedPercent, 42);
  }
});

test('switching agents for a handoff does not resurrect cache counts from another conversation', async () => {
  const { chat, agents } = fixture();
  for (const agent of Object.values(agents)) agent.script = async hooks => {
    hooks.emit({ type: 'textDone', id: 'reply', text: 'OK' });
    hooks.emit({ type: 'usage', usage: { cache: { inputTokens: 100, readTokens: 80 } } });
  };
  await chat.send('Hi');
  await chat.setAgent('codex');
  assert.equal(chat.state.usage?.cache, undefined);
  await chat.send('Continue');
  assert.deepEqual(chat.state.usage?.cache, { inputTokens: 100, readTokens: 80 });
  await chat.setAgent('claude');
  assert.equal(chat.state.usage?.cache, undefined);
});

test('cache usage reaches chat state in all permission, enhancement and typed/voice modes', { timeout: 10_000 }, async () => {
  for (const mode of ['ask', 'auto', 'full', 'plan'] as const) for (const refine of ['off', 'auto', 'review'] as const) {
    for (const voice of [false, true]) for (const agent of ['claude', 'codex', 'gemini'] as const) {
      const { chat, agents } = fixture({ mode: refine, async refine() { return { text: 'Enhanced request', by: 'Fixture' }; } });
      await chat.setAgent(agent); chat.setMode(mode);
      const cache = { inputTokens: 1000, readTokens: 700 };
      agents[agent].script = async hooks => hooks.emit({ type: 'usage', usage: { inputTokens: 1000, ...(agent === 'gemini' ? {} : { cache }) } });
      const sending = chat.send('Check the cache usage for this request', voice);
      if (refine === 'review') {
        for (let tries = 0; tries < 20 && !chat.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending'); tries++)
          await new Promise(resolve => setImmediate(resolve));
        const ask = chat.transcript.find(entry => entry.kind === 'ask' && entry.state === 'pending');
        assert.ok(ask?.kind === 'ask' && ask.ask.kind === 'refine');
        chat.answer(ask.id, { kind: 'refine', send: 'refined' });
      }
      await sending;
      assert.equal(agents[agent].runs[0]?.mode, mode);
      assert.equal(!!agents[agent].runs[0]?.voice, voice);
      assert.deepEqual(chat.state.usage?.cache, agent === 'gemini' ? undefined : cache, `${agent}, ${mode}, ${refine}, ${voice ? 'voice' : 'typed'}`);
      chat.dispose();
    }
  }
});

test('streamed text appends to one reply and tool updates merge by id', async () => {
  const { chat, agents, patches } = fixture();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'text', id: 't', delta: 'Hel' }); hooks.emit({ type: 'text', id: 't', delta: 'lo' });
    hooks.emit({ type: 'tool', id: 'x', title: 'Run', detail: 'npm test', status: 'running' });
    hooks.emit({ type: 'tool', id: 'x', status: 'done', output: 'ok' });
  };
  await chat.send('go');
  const [, reply, tool] = chat.transcript;
  assert.ok(reply?.kind === 'assistant' && reply.text === 'Hello');
  assert.deepEqual(tool, { kind: 'tool', id: 'x', title: 'Run', detail: 'npm test', status: 'done', output: 'ok' });
  assert.ok(patches.some(patch => patch.type === 'append' && patch.delta === 'lo'));
});

test('approvals wait for the user and record the decision', async () => {
  const { chat, agents } = fixture();
  let decision: unknown;
  agents.claude.script = async (hooks, signal) => { decision = await hooks.ask({ kind: 'permission', title: 'Run rm -rf build', canAlways: true }, signal); };
  const turn = chat.send('clean');
  await new Promise(resolve => setImmediate(resolve));
  const ask = chat.transcript.find(entry => entry.kind === 'ask');
  assert.ok(ask?.kind === 'ask' && ask.state === 'pending');
  assert.equal(chat.state.status, 'Waiting for you');
  chat.answer(ask.id, { kind: 'permission', decision: 'deny' });
  await turn;
  assert.deepEqual(decision, { kind: 'permission', decision: 'deny' });
  const answered = chat.transcript.find(entry => entry.kind === 'ask');
  assert.ok(answered?.kind === 'ask' && answered.state === 'answered');
});

test('stop expires pending questions and reports that changes stay', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async (hooks, signal) => {
    await hooks.ask({ kind: 'plan', plan: 'p' }, signal);
    signal.throwIfAborted();
  };
  const turn = chat.send('plan it');
  await new Promise(resolve => setImmediate(resolve));
  chat.stop();
  await turn;
  const ask = chat.transcript.find(entry => entry.kind === 'ask');
  assert.ok(ask?.kind === 'ask' && ask.state === 'expired');
  const notice = chat.transcript.at(-1);
  assert.ok(notice?.kind === 'notice' && /Stopped/.test(notice.text));
  assert.equal(chat.state.busy, false);
});

for (const id of ['claude', 'codex'] as const) test(`${id}: switching to Full access resolves pending permissions once and skips later prompts in this run`, async () => {
  const { chat, agents } = fixture();
  await chat.setAgent(id);
  const decisions: unknown[] = [];
  agents[id].script = async (hooks, signal) => {
    const first = hooks.ask({ kind: 'permission', title: 'Run first', canAlways: true }, signal);
    const second = hooks.ask({ kind: 'permission', title: 'Edit second', canAlways: false }, signal);
    const question = hooks.ask({ kind: 'questions', questions: [] }, signal);
    decisions.push(...await Promise.all([first, second]));
    decisions.push(await hooks.ask({ kind: 'permission', title: 'Run later callback', canAlways: true }, signal));
    await question;
  };
  const turn = chat.send('Apply the changes');
  await new Promise(resolve => setImmediate(resolve));
  const permissions = chat.transcript.filter(entry => entry.kind === 'ask' && entry.ask.kind === 'permission');
  const question = chat.transcript.find(entry => entry.kind === 'ask' && entry.ask.kind === 'questions');
  assert.equal(permissions.length, 2); assert.ok(question?.kind === 'ask');
  chat.setMode('full'); chat.setMode('full');
  for (const entry of permissions) assert.ok(chat.transcript.some(next => next.id === entry.id && next.kind === 'ask' && next.state === 'answered' && next.answer?.kind === 'permission' && next.answer.decision === 'allow'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(decisions, Array.from({ length: 3 }, () => ({ kind: 'permission', decision: 'allow' })), 'one-time approval, never a persisted always rule');
  assert.equal(chat.transcript.filter(entry => entry.kind === 'ask' && entry.ask.kind === 'permission').length, 2, 'later permissions do not create cards');
  assert.ok(chat.transcript.some(entry => entry.id === question.id && entry.kind === 'ask' && entry.state === 'pending'));
  assert.equal(chat.state.status, 'Waiting for you');
  chat.answer(question.id, { kind: 'questions', answers: [] }); await turn;
  assert.equal(agents[id].runs.length, 1, 'the original run continues without interruption');
  assert.equal(agents[id].runs[0]?.mode, 'ask', 'the active sandbox is not restarted or silently replaced');
});

test('Full access changes stay in their chat and switching back restores permission prompts', async () => {
  const first = fixture(), second = fixture();
  let next!: () => void;
  first.agents.claude.script = async (hooks, signal) => {
    await hooks.ask({ kind: 'permission', title: 'First action', canAlways: true }, signal);
    await new Promise<void>(resolve => { next = resolve; });
    await hooks.ask({ kind: 'permission', title: 'After returning to Ask', canAlways: true }, signal);
  };
  second.agents.claude.script = async (hooks, signal) => { await hooks.ask({ kind: 'permission', title: 'Other chat', canAlways: true }, signal); };
  const turns = [first.chat.send('First'), second.chat.send('Second')];
  await new Promise(resolve => setImmediate(resolve));
  first.chat.setMode('full'); await new Promise(resolve => setImmediate(resolve));
  assert.ok(second.chat.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending'));
  first.chat.setMode('ask'); next(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(first.chat.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending' && entry.ask.kind === 'permission' && entry.ask.title === 'After returning to Ask'));
  first.chat.stop(); second.chat.stop(); await Promise.all(turns);
  first.chat.setMode('full');
  assert.ok(first.chat.transcript.some(entry => entry.kind === 'ask' && entry.state === 'expired'), 'expired requests are never revived');
});

test('Full access during enhancement keeps review and plan approval interactive', async () => {
  const { chat, agents } = fixture(new FakeRefiner('review'));
  agents.claude.script = async (hooks, signal) => {
    assert.deepEqual(await hooks.ask({ kind: 'permission', title: 'Run after enhancement', canAlways: true }, signal), { kind: 'permission', decision: 'allow' });
    await hooks.ask({ kind: 'plan', plan: 'Review this plan' }, signal);
  };
  const turn = chat.send('Find the failing tests and fix the checkout logic');
  await new Promise(resolve => setImmediate(resolve));
  chat.setMode('full');
  const review = chat.transcript.find(entry => entry.kind === 'ask' && entry.ask.kind === 'refine');
  assert.ok(review?.kind === 'ask' && review.state === 'pending');
  chat.answer(review.id, { kind: 'refine', send: 'original' });
  await new Promise(resolve => setImmediate(resolve));
  const plan = chat.transcript.find(entry => entry.kind === 'ask' && entry.ask.kind === 'plan');
  assert.ok(plan?.kind === 'ask' && plan.state === 'pending');
  chat.answer(plan.id, { kind: 'plan', approve: false }); await turn;
});

test('agent failures become a readable error and the chat stays usable', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async () => { throw new ActionFailure('Claude Code is not logged in.'); };
  await chat.send('hi');
  const notice = chat.transcript.at(-1);
  assert.ok(notice?.kind === 'notice' && notice.tone === 'error' && notice.text === 'Claude Code is not logged in.');
  assert.equal(chat.state.busy, false);
});

test('switching agents restores each agent\'s own conversation with its history', async () => {
  const { chat, remembered } = fixture();
  remembered.set('codex', { id: 'C9', title: 'Codex work' });
  await chat.setAgent('codex');
  assert.equal(chat.state.agent, 'codex');
  assert.deepEqual(chat.state.conversation, { id: 'C9', title: 'Codex work' });
  assert.deepEqual(kinds(chat.transcript), ['user', 'assistant']);
  await chat.select(undefined);
  assert.equal(remembered.get('codex'), undefined);
  assert.deepEqual(chat.transcript, []);
});

test('busy sends queue FIFO, retain attachments, voice and mode, and resume the conversation', async () => {
  const { chat, agents } = fixture();
  let release!: () => void;
  let runningSignal!: AbortSignal;
  agents.claude.script = async (hooks, signal) => {
    runningSignal = signal;
    hooks.emit({ type: 'session', id: 'S1' });
    if (agents.claude.runs.length === 1) await new Promise<void>(resolve => { release = resolve; });
  };
  const first = chat.send('one');
  await new Promise(resolve => setImmediate(resolve));
  chat.attach({ id: 'i', label: 'image.png', content: '', image: { mimeType: 'image/png', base64: 'abc' } });
  chat.setMode('plan');
  await chat.send('two', true);
  chat.setMode('ask');
  await chat.send('three');
  assert.equal(runningSignal.aborted, false);
  assert.equal(agents.claude.runs.length, 1);
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['two', 'three']);
  assert.deepEqual(chat.state.attachments, []);
  await assert.rejects(chat.setAgent('codex'), /Stop the current request/);
  release(); await first;
  assert.deepEqual(agents.claude.runs.map(item => item.text), ['one', 'two', 'three']);
  assert.equal(agents.claude.runs[1]!.conversationId, 'S1');
  assert.equal(agents.claude.runs[1]!.voice, true);
  assert.equal(agents.claude.runs[1]!.images?.[0]?.base64, 'abc');
  assert.deepEqual(agents.claude.runs.map(item => item.mode), ['ask', 'plan', 'ask']);
  assert.equal(chat.state.busy, false);
  assert.deepEqual(chat.state.queue, []);
});

test('Stop pauses queued work; removing and resuming never restarts the stopped request', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = () => new Promise(() => {});
  const first = chat.send('one');
  await chat.send('remove me');
  await chat.send('keep me');
  chat.stop(); await first;
  assert.equal(chat.state.queuePaused, true);
  assert.equal(agents.claude.runs.length, 1);
  chat.removeQueued(chat.state.queue![0]!.id);
  await assert.rejects(chat.select(undefined), /remove queued requests/);
  agents.claude.script = async () => {};
  await chat.resumeQueue();
  assert.deepEqual(agents.claude.runs.map(item => item.text), ['one', 'keep me']);
  assert.equal(chat.state.busy, false);
  assert.deepEqual(chat.state.queue, []);
});

test('errors pause the queue and queue overflow preserves the draft attachments', async () => {
  const { chat, agents } = fixture();
  let fail!: () => void;
  agents.claude.script = () => new Promise((_, reject) => { fail = () => reject(new Error('offline')); });
  const first = chat.send('one');
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 10; i++) await chat.send(`next ${i}`);
  chat.attach({ id: 'a', label: 'keep.txt', content: 'keep' });
  await assert.rejects(chat.send('overflow'), /queue is full/);
  assert.equal(chat.state.attachments.length, 1);
  fail(); await first;
  assert.equal(chat.state.queuePaused, true);
  assert.equal(chat.state.queue?.length, 10);
  assert.equal(agents.claude.runs.length, 1);
  chat.dispose();
  assert.deepEqual(chat.state.queue, []);
});

test('a usage limit keeps the limited request and the queue, survives an early Resume, and resumes after the reset', async t => {
  const now = Date.UTC(2026, 10, 14, 1, 0);
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.after(() => mock.timers.reset());
  const { chat, agents } = fixture();
  const resetsAt = now / 1000 + 3600;
  let limited = true;
  let release!: () => void;
  agents.claude.script = async hooks => {
    if (agents.claude.runs.length === 1) {
      hooks.emit({ type: 'usage', usage: { windows: [{ label: '5h', usedPercent: 100, resetsAt }, { label: '7d', usedPercent: 40, resetsAt: resetsAt + 86_400 }] } });
      await new Promise<void>(resolve => { release = resolve; });
    }
    if (limited) throw new UsageLimitReached('Claude usage limit reached.');
    hooks.emit({ type: 'done' });
  };
  const first = chat.send('one');
  await new Promise(resolve => setImmediate(resolve));
  chat.attach({ id: 'i', label: 'shot.png', content: '', image: { mimeType: 'image/png', base64: 'abc' } });
  await chat.send('two'); await chat.send('three');
  release(); await first;
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['one', 'two', 'three']);
  assert.deepEqual(chat.state.queue?.[1]?.attachments, ['shot.png']);
  assert.equal(chat.state.queuePaused, true);
  assert.equal(chat.state.queueResumesAt, resetsAt * 1000);
  const notice = chat.transcript.at(-1);
  assert.ok(notice?.kind === 'notice' && notice.tone === 'error');
  assert.match(notice.text, /Claude usage limit reached\. This request and 2 queued requests are kept and will send after the limit resets/);

  // Resuming before the reset tries the same request again and loses nothing.
  await chat.resumeQueue();
  assert.equal(agents.claude.runs.length, 2);
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['one', 'two', 'three']);
  assert.equal(chat.state.queuePaused, true);

  limited = false;
  mock.timers.tick(3600_000 + 60_000);
  for (let i = 0; i < 20 && (chat.state.busy || chat.state.queue?.length); i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(agents.claude.runs.map(item => item.text), ['one', 'one', 'one', 'two', 'three']);
  assert.equal(agents.claude.runs[3]!.images?.[0]?.base64, 'abc');
  assert.deepEqual(chat.state.queue, []);
  assert.equal(chat.state.queuePaused, false);
  assert.equal(chat.state.queueResumesAt, undefined);
  chat.dispose();
});

test('a limit after progress continues the same work; an enhanced request is not enhanced again; Stop cancels the wait', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const refiner = new FakeRefiner('auto');
  const { chat, agents } = fixture(refiner);
  let limited = true;
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'session', id: 'S1' });
    hooks.emit({ type: 'tool', id: 't1', title: 'Edit', detail: 'a.ts', status: 'done' });
    if (limited) throw new UsageLimitReached('Claude usage limit reached.', 1_000_000 + 600_000);
  };
  await chat.send('please refactor the login module to use the new session store');
  assert.equal(refiner.inputs.length, 1);
  assert.equal(chat.state.queue?.length, 1);
  assert.equal(chat.state.queueResumesAt, 1_600_000);
  assert.match((chat.transcript.at(-1) as { text: string }).text, /This request is kept in the queue/);

  chat.stop();
  assert.equal(chat.state.queueResumesAt, undefined);
  mock.timers.tick(700_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(agents.claude.runs.length, 1, 'Stop cancels the automatic resume');

  limited = false;
  await chat.resumeQueue();
  assert.equal(refiner.inputs.length, 1, 'the enhanced prompt is reused');
  assert.equal(agents.claude.runs[1]!.conversationId, 'S1');
  assert.match(agents.claude.runs[1]!.text, /^Continue the in-progress task using the work already done/);
  assert.match(agents.claude.runs[1]!.text, /Refined: please refactor/);
  assert.deepEqual(chat.state.queue, []);
});

test('a limit without a known reset time pauses with the request kept and no automatic retry', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async () => { throw new UsageLimitReached('Codex usage limit reached.'); };
  await chat.send('one');
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['one']);
  assert.equal(chat.state.queueResumesAt, undefined);
  assert.match((chat.transcript.at(-1) as { text: string }).text, /Choose Resume once the limit resets, or remove it to cancel/);
  chat.removeQueued(chat.state.queue![0]!.id);
  assert.deepEqual(chat.state.queue, []);
  await chat.select(undefined);
});

test('queued requests can be edited: text, attachments added and removed, previews only while editing, cancel restores', async () => {
  const { chat, agents } = fixture();
  let release!: () => void;
  agents.claude.script = async () => { if (agents.claude.runs.length === 1) await new Promise<void>(resolve => { release = resolve; }); };
  const first = chat.send('running');
  await new Promise(resolve => setImmediate(resolve));
  chat.attach({ id: 'img', label: 'login.png', content: '', image: { mimeType: 'image/png', base64: 'abc' } });
  await chat.send('fix the login bug');
  await chat.send('then the changelog');
  const [one, two] = chat.state.queue!;
  assert.equal(one!.files, undefined, 'collapsed rows carry labels, not image data');

  chat.editQueued(one!.id);
  assert.equal(chat.state.queue![0]!.editing, true);
  assert.deepEqual(chat.state.queue![0]!.files, [{ id: 'img', label: 'login.png', preview: 'data:image/png;base64,abc' }]);
  chat.attachQueued(one!.id, { id: 'n', label: 'notes.md', content: 'Attached file notes.md:\nlogin notes' });
  const editing = chat.state;
  assert.match(editing.queue![0]!.files![1]!.detail!, /login notes/, 'text attachments show their content');
  chat.detachQueued(one!.id, 'img');
  await chat.saveQueued(one!.id, '  fix the login bug and add a test  ');
  assert.deepEqual(chat.state.queue![0], { id: one!.id, text: 'fix the login bug and add a test', attachments: ['notes.md'], mode: 'ask' });
  assert.deepEqual(chat.state.attachments, [], 'queue edits never touch the composer');

  chat.editQueued(two!.id);
  chat.attachQueued(two!.id, { id: 'x', label: 'x.txt', content: 'x' });
  await chat.cancelQueued(two!.id);
  assert.deepEqual(chat.state.queue![1], { id: two!.id, text: 'then the changelog', attachments: [], mode: 'ask' }, 'cancel restores text and attachments');

  assert.throws(() => chat.attachQueued(two!.id, { id: 'y', label: 'y.txt', content: 'y' }), /Open the queued request for editing first/);
  chat.editQueued(two!.id);
  await assert.rejects(chat.saveQueued(two!.id, '   '), /Add some text or an attachment/);
  assert.equal(chat.state.queue![1]!.editing, true, 'an invalid save keeps the editor open');
  await chat.cancelQueued(two!.id);

  release(); await first;
  assert.deepEqual(agents.claude.runs.map(run => run.text), ['running', 'fix the login bug and add a test\n\nAttached file notes.md:\nlogin notes', 'then the changelog']);
  assert.equal(agents.claude.runs[1]!.images, undefined);
});

test('the queue waits for the request being edited, keeping order, and Send now ignores it', async () => {
  const { chat, agents } = fixture();
  let release!: () => void;
  agents.claude.script = async () => { if (agents.claude.runs.length === 1) await new Promise<void>(resolve => { release = resolve; }); };
  const first = chat.send('running');
  await new Promise(resolve => setImmediate(resolve));
  await chat.send('next'); await chat.send('after');
  const id = chat.state.queue![0]!.id;
  chat.editQueued(id);
  await chat.forceQueued(id);
  assert.equal(chat.state.queue![0]!.editing, true, 'Send now does not take a request out of the editor');
  release(); await first;
  assert.deepEqual(agents.claude.runs.map(run => run.text), ['running'], 'neither the edited request nor the one behind it starts');
  assert.equal(chat.state.busy, false);
  await chat.send('later');
  assert.equal(agents.claude.runs.length, 1, 'new requests wait behind it too');
  await chat.saveQueued(id, 'next, edited');
  assert.deepEqual(agents.claude.runs.map(run => run.text), ['running', 'next, edited', 'after', 'later']);
});

test('editing a request kept by a usage limit: the reset waits for the edit, and changed words are enhanced again', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const refiner = new FakeRefiner('auto');
  const { chat, agents } = fixture(refiner);
  let limited = true;
  agents.claude.script = async () => { if (limited) throw new UsageLimitReached('Claude usage limit reached.', 1_600_000); };
  await chat.send('please refactor the login module to use the session store');
  const id = chat.state.queue![0]!.id;
  assert.equal(chat.state.queueResumesAt, 1_600_000);
  chat.editQueued(id);
  limited = false;
  mock.timers.tick(700_000);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(agents.claude.runs.length, 1, 'the automatic resume does not send a request that is open in the editor');
  assert.equal(chat.state.queuePaused, false);
  await chat.saveQueued(id, 'please refactor the login module to use the new token store');
  assert.equal(refiner.inputs.length, 2, 'the edited words are enhanced again instead of reusing the old enhanced prompt');
  assert.match(agents.claude.runs[1]!.text, /Refined: please refactor the login module to use the new token store/);
  assert.deepEqual(chat.state.queue, []);
});

test('thinking streams separately from assistant replies and is replaced by its final summary', async () => {
  const { chat, agents, patches } = fixture();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'thinking', id: 'r', delta: 'Inspect' });
    hooks.emit({ type: 'thinking', id: 'r', delta: ' tests' });
    hooks.emit({ type: 'thinkingDone', id: 'r', text: 'Inspect the tests.' });
    hooks.emit({ type: 'textDone', id: 'a', text: 'Fixed.' });
  };
  await chat.send('go');
  assert.deepEqual(chat.transcript.slice(1), [{ kind: 'thinking', id: 'r', text: 'Inspect the tests.' }, { kind: 'assistant', id: 'a', text: 'Fixed.' }]);
  assert.ok(patches.some(patch => patch.type === 'append' && patch.id === 'r'));
});

test('automatic enhancement sends the refined prompt with the original words and records both', async () => {
  const refiner = new FakeRefiner('auto');
  const { chat, agents } = fixture(refiner);
  chat.attach({ id: 'a', label: 'src/x.ts:1-2', content: 'Selected code from src/x.ts' });
  await chat.send('شيل التكرار من الـ login', true);
  assert.equal(refiner.inputs[0]!.voice, true);
  assert.deepEqual(refiner.inputs[0]!.attachments, [{ label: 'src/x.ts:1-2', content: 'Selected code from src/x.ts' }]);
  assert.equal(agents.claude.runs[0]!.text, 'Refined: شيل التكرار من الـ login\n\n---\nOriginal request, verbatim, for reference: شيل التكرار من الـ login\n\nSelected code from src/x.ts');
  const user = chat.transcript[0];
  assert.ok(user?.kind === 'user' && user.text === 'شيل التكرار من الـ login' && user.refined === 'Refined: شيل التكرار من الـ login' && user.refinedBy === 'Claude · sonnet');
  await chat.send('and now the signup flow too');
  assert.deepEqual(refiner.inputs[1]!.recent.map(item => item.role), ['user', 'assistant']);
});

test('short replies and slash commands skip enhancement; a failed enhancement still sends', async () => {
  const refiner = new FakeRefiner('auto');
  const { chat, agents } = fixture(refiner);
  await chat.send('yes go ahead');
  await chat.send('/compact keep the API notes please');
  assert.equal(refiner.inputs.length, 0);
  refiner.reply = async () => { throw new Error('offline'); };
  await chat.send('explain how the build works');
  assert.equal(agents.claude.runs[2]!.text, 'explain how the build works');
  assert.ok(chat.transcript.some(entry => entry.kind === 'notice' && /sent as written/.test(entry.text)));
});

test('review mode waits for the user, who can edit, keep the original, or cancel', async () => {
  const { chat, agents } = fixture(new FakeRefiner('review'));
  const pending = async (reply: Parameters<Chat['answer']>[1]) => {
    await new Promise(resolve => setImmediate(resolve));
    const ask = [...chat.transcript].reverse().find(entry => entry.kind === 'ask');
    assert.ok(ask?.kind === 'ask' && ask.ask.kind === 'refine' && ask.state === 'pending');
    chat.answer(ask.id, reply);
  };
  let turn = chat.send('make the tests faster please');
  await pending({ kind: 'refine', send: 'refined', text: 'Speed up the test suite.' });
  await turn;
  assert.match(agents.claude.runs[0]!.text, /^Speed up the test suite\./);
  turn = chat.send('make the tests faster again');
  await pending({ kind: 'refine', send: 'original' });
  await turn;
  assert.equal(agents.claude.runs[1]!.text, 'make the tests faster again');
  turn = chat.send('delete the whole build folder');
  await pending({ kind: 'refine', send: 'cancel' });
  await turn;
  assert.equal(agents.claude.runs.length, 2);
  assert.equal(chat.state.busy, false);
});

test('stopping during enhancement stops the turn without sending', async () => {
  const refiner = new FakeRefiner('auto');
  refiner.reply = (_input, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const { chat, agents } = fixture(refiner);
  const turn = chat.send('refactor the payment module now');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(chat.state.enhancing, true);
  chat.stop();
  await turn;
  assert.equal(agents.claude.runs.length, 0);
  assert.ok(chat.transcript.at(-1)?.kind === 'notice');
  assert.equal(chat.state.enhancing, undefined);
});

test('a slow enhancement falls back to the original words', async () => {
  const refiner = new FakeRefiner('auto');
  refiner.timeoutMs = 20;
  refiner.reply = () => new Promise(() => {});
  const { chat, agents } = fixture(refiner);
  const keepAlive = setTimeout(() => {}, 1000); // AbortSignal.timeout does not hold the event loop open.
  await chat.send('summarise the open merge requests');
  clearTimeout(keepAlive);
  assert.equal(agents.claude.runs[0]!.text, 'summarise the open merge requests');
  assert.ok(chat.transcript.some(entry => entry.kind === 'notice' && /took too long/.test(entry.text)));
});

test('Stop ends the turn at once even when the agent is slow to wind down', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = () => new Promise(() => {});
  const turn = chat.send('go');
  await new Promise(resolve => setImmediate(resolve));
  chat.stop();
  await turn;
  assert.equal(chat.state.busy, false);
  assert.ok(chat.transcript.some(entry => entry.kind === 'notice' && /Stopped/.test(entry.text)));
});

test('tool activity reads as what the agent is doing', async () => {
  const { chat, agents } = fixture();
  let status = '';
  agents.claude.script = async hooks => { hooks.emit({ type: 'tool', id: 'x', title: 'Run', detail: 'npm test', status: 'running' }); status = chat.state.status ?? ''; };
  await chat.send('go');
  assert.equal(status, 'Running npm test…');
});

test('switching agents mid-conversation hands the conversation over instead of starting cold', async () => {
  const { chat, agents, remembered } = fixture();
  await chat.send('Rename the checkout helper');
  await chat.setAgent('codex');
  assert.deepEqual(kinds(chat.transcript), ['user', 'assistant', 'done', 'divider']);
  assert.equal(chat.state.conversation?.title, 'Rename the checkout helper');
  agents.codex.script = async hooks => { hooks.emit({ type: 'session', id: 'C1' }); hooks.emit({ type: 'done' }); };
  await chat.send('now add a test for it');
  const sent = agents.codex.runs[0]!;
  assert.equal(sent.conversationId, undefined);
  assert.match(sent.text, /taking over a conversation the user had with claude/);
  assert.match(sent.text, /User: Rename the checkout helper\n\nclaude: Hi/);
  assert.match(sent.text, /The user's new message:\n\nnow add a test for it$/);
  assert.deepEqual(remembered.get('codex'), { id: 'C1', title: 'Rename the checkout helper' });
  await chat.send('and run it');
  assert.doesNotMatch(agents.codex.runs[1]!.text, /taking over/);
  assert.equal(agents.codex.runs[1]!.conversationId, 'C1');
});

test('archived chat restores after restart, keeps native resume, and generates fresh entry IDs', async () => {
  const first = fixture(); await first.chat.send('Explain the fixture');
  const saved = structuredClone(first.chat.snapshot);
  const second = fixture(); second.chat.restore(saved);
  assert.equal(second.chat.transcript.length, first.chat.transcript.length);
  assert.equal(second.chat.state.conversation?.id, 'S1');
  await second.chat.send('Continue');
  assert.equal(second.agents.claude.runs[0]?.conversationId, 'S1');
  const userIds = second.chat.transcript.filter(entry => entry.kind === 'user').map(entry => entry.id);
  assert.equal(new Set(userIds).size, userIds.length);
});

test('imported history opens without executing or resolving stale approvals and supplies context on the next send', async () => {
  const { importHistory } = await import('./history.js');
  const { readFile } = await import('node:fs/promises');
  const value = importHistory(await readFile('apps/vscode/src/fixtures/history/jarvis.json'), '/work');
  const { chat, agents } = fixture(); chat.restore(value);
  assert.equal(agents.codex.runs.length, 0);
  assert.ok(!chat.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending'));
  await chat.send('Continue the review');
  assert.equal(agents.codex.runs[0]?.conversationId, undefined);
  assert.match(agents.codex.runs[0]!.text, /Review fixture.ts for bugs/);
  assert.match(agents.codex.runs[0]!.text, /Continue the review/);
});

test('long transcripts retain all entries in archives and page older messages back into view', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async hooks => { for (let index = 0; index < 450; index++) hooks.emit({ type: 'textDone', id: `reply-${index}`, text: `Reply ${index}` }); };
  await chat.send('Long chat');
  assert.equal(chat.transcript.length, 400);
  assert.equal(chat.snapshot.entries.length, 451);
  assert.equal(chat.snapshot.title, 'Long chat');
  const restored = fixture(); restored.chat.restore(chat.snapshot);
  assert.equal(restored.chat.state.earlierMessages, 51);
  restored.chat.loadEarlier();
  assert.equal(restored.chat.transcript.length, 451);
  assert.equal(restored.chat.transcript[0]?.kind, 'user');
  assert.equal(restored.chat.state.earlierMessages, 0);
});

test('multiple mixed selections accumulate, invalid duplicates preserve the original, and removal is individual', async () => {
  const { fileAttachment, attachPickedFiles } = await import('./attachments.js');
  const { chat, agents } = fixture();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const add = (files: Parameters<typeof attachPickedFiles>[0]) => attachPickedFiles(files, item => chat.attach(item));
  assert.deepEqual(add([{ name: 'first.ts', bytes: Buffer.from('first') }, { name: 'one.png', bytes: png }]), []);
  const first = chat.state.attachments[0]!.id;
  const errors = add([
    { name: 'bad.bin', bytes: Buffer.from([0]) }, { name: 'two.png', bytes: png },
    { name: 'one.png', bytes: Buffer.from('bad replacement') }, { name: 'last.md', bytes: Buffer.from('last') },
  ]);
  assert.equal(errors.length, 2);
  assert.deepEqual(chat.state.attachments.map(item => item.label), ['first.ts', 'one.png', 'two.png', 'last.md']);
  assert.equal(chat.state.attachments.filter(item => item.preview).length, 2);
  chat.detach(first);
  chat.attach(fileAttachment('last.md', Buffer.from('updated')));
  await chat.send('Compare');
  assert.equal(agents.claude.runs[0]?.images?.length, 2);
  assert.match(agents.claude.runs[0]!.text, /Attached file last.md:\nupdated/);
  assert.doesNotMatch(agents.claude.runs[0]!.text, /first/);
  assert.deepEqual(chat.transcript[0]?.kind === 'user' && chat.transcript[0].attachments, ['one.png', 'two.png', 'last.md']);
});

test('the existing ten-file cap applies per unique name while duplicates can still replace at capacity', async () => {
  const { attachPickedFiles } = await import('./attachments.js');
  const { chat } = fixture();
  const errors = attachPickedFiles(Array.from({ length: 12 }, (_, i) => ({ name: `file${i}.txt`, bytes: Buffer.from(String(i)) })), item => chat.attach(item));
  assert.equal(chat.state.attachments.length, 10);
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /^file10.txt: Attach up to 10/);
  assert.deepEqual(attachPickedFiles([{ name: 'file0.txt', bytes: Buffer.from('replacement') }], item => chat.attach(item)), []);
  assert.equal(chat.state.attachments.length, 10);
  chat.detach(chat.state.attachments[0]!.id);
  assert.deepEqual(attachPickedFiles([{ name: 'another.txt', bytes: Buffer.from('more') }], item => chat.attach(item)), []);
  assert.equal(chat.state.attachments.length, 10);
});

for (const agentId of ['claude', 'codex'] as const) test(`${agentId}: a queued follow-up retains all mixed attachments independently of the next draft`, async () => {
  const { fileAttachment } = await import('./attachments.js');
  const { chat, agents } = fixture();
  await chat.setAgent(agentId);
  let finish!: () => void;
  agents[agentId].script = async () => { if (agents[agentId].runs.length === 1) await new Promise<void>(resolve => { finish = resolve; }); };
  const active = chat.send('First request');
  await new Promise(resolve => setImmediate(resolve));
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const name of ['one.png', 'two.png']) chat.attach(fileAttachment(name, png));
  for (const name of ['first.ts', 'last.md']) chat.attach(fileAttachment(name, Buffer.from(name)));
  await chat.send('Queued request');
  assert.deepEqual(chat.state.queue?.[0]?.attachments, ['one.png', 'two.png', 'first.ts', 'last.md']);
  chat.attach(fileAttachment('next.txt', Buffer.from('next draft')));
  finish(); await active;
  const queued = agents[agentId].runs[1]!;
  assert.equal(queued.images?.length, 2);
  assert.match(queued.text, /Attached file first.ts:/); assert.match(queued.text, /Attached file last.md:/);
  assert.doesNotMatch(queued.text, /next draft/);
  assert.deepEqual(chat.state.attachments.map(item => item.label), ['next.txt']);
});

test('all mixed attachment labels survive history save, restore, export and import', async () => {
  const { fileAttachment } = await import('./attachments.js');
  const { HistoryStore, importHistory } = await import('./history.js');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { chat } = fixture();
  const names = ['one.png', 'two.png', 'code.ts', 'notes.md'];
  for (const name of names) chat.attach(fileAttachment(name, name.endsWith('.png') ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) : Buffer.from(name)));
  await chat.send('Compare attachments');
  const root = await mkdtemp(join(tmpdir(), 'jarvis-multi-history-'));
  const store = new HistoryStore(root, '/work'); store.save(chat.snapshot); store.dispose();
  const saved = new HistoryStore(root, '/work').get(chat.snapshot.id)!;
  const reopened = fixture(); reopened.chat.restore(saved);
  const original = reopened.chat.transcript.find(entry => entry.kind === 'user');
  assert.deepEqual(original?.kind === 'user' && original.attachments, names);
  const imported = importHistory(Buffer.from(JSON.stringify(saved)), '/work');
  const restored = fixture(); restored.chat.restore(imported);
  const transferred = restored.chat.transcript.find(entry => entry.kind === 'user');
  assert.deepEqual(transferred?.kind === 'user' && transferred.attachments, names);
  assert.deepEqual(restored.chat.state.attachments, [], 'sent files are not silently attached to a new request');
});

test('queued turns snapshot model, provider, effort, delegation and selected native skill independently of later choices', async () => {
  const agents = { claude: new FakeAgent('claude'), gemini: new FakeAgent('gemini'), codex: new FakeAgent('codex') };
  let choice = { model: 'first', provider: '', effort: 'low' as const, subagents: 'auto' as 'auto' | 'off' };
  const chat = new Chat(agents, '/fixture', { conversation: () => undefined, remember: () => {} }, () => {}, 'codex', 'ask', undefined, '', () => choice);
  let finish!: () => void;
  agents.codex.script = async () => { if (agents.codex.runs.length === 1) await new Promise<void>(resolve => { finish = resolve; }); };
  const first = chat.send('First request'); await new Promise(resolve => setImmediate(resolve));
  choice = { model: 'queued-model', provider: 'proxy', effort: 'low', subagents: 'off' };
  const skill = { id: 'fixture', name: 'fixture', description: '', path: '/fixture/SKILL.md' };
  await chat.send('/fixture queued request', false, { skills: [skill] });
  choice = { model: 'later-model', provider: '', effort: 'low', subagents: 'auto' }; skill.path = '/changed';
  finish(); await first;
  assert.equal(agents.codex.runs[1]?.model, 'queued-model'); assert.equal(agents.codex.runs[1]?.provider, 'proxy');
  assert.equal(agents.codex.runs[1]?.subagents, 'off');
  assert.equal(agents.codex.runs[1]?.effort, 'low'); assert.equal(agents.codex.runs[1]?.skills?.[0]?.path, '/fixture/SKILL.md');
});


test('same-name images survive enhancement, review edits, original choice and fallback', async () => {
  for (const route of ['auto', 'review', 'original', 'failure', 'timeout'] as const) {
    const refiner = new FakeRefiner(route === 'review' || route === 'original' ? 'review' : 'auto');
    if (route === 'failure') refiner.reply = async () => { throw new Error('unavailable'); };
    if (route === 'timeout') { refiner.timeoutMs = 5; refiner.reply = () => new Promise(resolve => setTimeout(() => resolve('Late prompt'), 25)); }
    const { chat, agents } = fixture(refiner);
    const images = [{ mimeType: 'image/png' as const, base64: 'first' }, { mimeType: 'image/png' as const, base64: 'second' }];
    images.forEach((image, index) => chat.attach({ id: `img-${index}`, label: 'image.png', content: '', image }));
    assert.equal(chat.state.attachments.length, 2);
    const sending = chat.send('Review both of these images');
    if (route === 'review' || route === 'original') {
      await new Promise(resolve => setImmediate(resolve));
      const pending = chat.transcript.find(entry => entry.kind === 'ask' && entry.state === 'pending');
      assert.ok(pending);
      chat.answer(pending.id, { kind: 'refine', send: route === 'original' ? 'original' : 'refined', text: 'Compare both screenshots.' });
    }
    await sending;
    assert.deepEqual(refiner.inputs[0]!.attachments.map(item => item.image), images, route);
    assert.deepEqual(agents.claude.runs[0]!.images, images, route);
    assert.equal(chat.state.attachments.length, 0);
    assert.deepEqual(chat.transcript[0]?.kind === 'user' && chat.transcript[0].attachments, ['image.png', 'image.png']);
  }
});

test('the attachment limit counts images even when filenames match', () => {
  const { chat } = fixture();
  for (let i = 0; i < 10; i++) chat.attach({ id: String(i), label: 'image.png', content: '', image: { mimeType: 'image/png', base64: String(i) } });
  assert.throws(() => chat.attach({ id: 'extra', label: 'image.png', content: '', image: { mimeType: 'image/png', base64: 'extra' } }), /up to 10/);
  assert.equal(chat.state.attachments.length, 10);
  chat.detach('3');
  assert.equal(chat.state.attachments.length, 9);
});

const deferred = <T>() => {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('Send now injects the selected message with its images and leaves remaining queue order and draft intact', async () => {
  const refiner = new FakeRefiner('auto'); const { chat, agents } = fixture(refiner);
  const end = deferred<void>(); const steers: TurnInput[] = [];
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = async input => { steers.push(input); return 'sent'; };
  const first = chat.send('Please work on the original task'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('older');
  chat.attach({ id: 'image', label: 'image.png', content: '', image: { mimeType: 'image/png', base64: 'image' } });
  chat.attach({ id: 'text', label: 'notes.md', content: 'Context from notes' });
  chat.setMode('full');
  await chat.send('Apply this important update now', true);
  await chat.send('last');
  chat.attach({ id: 'draft', label: 'draft.md', content: 'Do not send this draft' });
  const id = chat.state.queue![1]!.id;
  await chat.forceQueued(id);
  assert.equal(agents.claude.runs.length, 1, 'native steering does not start another run');
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['older', 'last']);
  assert.deepEqual(steers[0]?.images, [{ mimeType: 'image/png', base64: 'image' }]);
  assert.equal(steers[0]?.text, 'Apply this important update now\n\nContext from notes');
  assert.equal(steers[0]?.mode, 'ask', 'steering cannot escalate the active permission mode');
  assert.equal(steers[0]?.voice, true);
  assert.equal(chat.state.attachments[0]?.label, 'draft.md');
  assert.equal(refiner.inputs.length, 1, 'urgent updates are sent as written without an extra enhancement run');
  assert.equal(chat.transcript.filter(entry => entry.kind === 'user' && entry.text === 'Apply this important update now').length, 1);
  end.resolve(); await first;
  assert.deepEqual(agents.claude.runs.slice(1).map(input => input.text), ['older', 'last']);
});

test('delivery acknowledgement reserves a forced item across turn completion, repeated clicks and removal', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>(); const ack = deferred<SteerResult>(); let calls = 0;
  agents.claude.script = async () => { if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = async () => { calls++; return ack.promise; };
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('force'); await chat.send('remaining');
  const id = chat.state.queue![0]!.id; const forcing = chat.forceQueued(id);
  assert.equal(chat.state.queueSending, id);
  chat.removeQueued(id); await chat.forceQueued(id);
  end.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(agents.claude.runs.length, 1, 'the drain waits for an in-flight delivery decision');
  ack.resolve('sent'); await forcing; await first;
  assert.equal(calls, 1);
  assert.deepEqual(agents.claude.runs.map(input => input.text), ['initial', 'remaining']);
  assert.equal(chat.state.busy, false); assert.equal(chat.state.queueSending, undefined);
});

test('interrupt/resume continues the existing session with images, active settings and remaining FIFO items', async () => {
  const refiner = new FakeRefiner('auto'); const { chat, agents } = fixture(refiner); const end = deferred<void>();
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = async () => { end.resolve(); await new Promise(resolve => setImmediate(resolve)); return 'resume'; };
  const first = chat.send('Please do the original task', false, { model: 'original-model', effort: 'low' });
  await new Promise(resolve => setImmediate(resolve)); await chat.send('older');
  chat.attach({ id: 'image', label: 'update.png', content: '', image: { mimeType: 'image/png', base64: 'update' } });
  chat.setMode('full'); await chat.send('Please apply this urgent update', false, { model: 'different-model' });
  await chat.send('last');
  await chat.forceQueued(chat.state.queue![1]!.id); await first;
  const continuation = agents.claude.runs[1]!;
  assert.equal(continuation.conversationId, 'S1');
  assert.match(continuation.text, /Continue the in-progress task.*\n\nPlease apply this urgent update/);
  assert.deepEqual(continuation.images, [{ mimeType: 'image/png', base64: 'update' }]);
  assert.equal(continuation.model, 'original-model'); assert.equal(continuation.mode, 'ask');
  assert.deepEqual(agents.claude.runs.slice(2).map(input => input.text), ['older', 'last']);
  assert.ok(!chat.transcript.some(entry => entry.kind === 'notice' && /Stopped/.test(entry.text)));
  assert.equal(refiner.inputs.length, 1);
});

for (const support of ['missing', 'unavailable', 'idle'] as const) test(`Send now gracefully prioritizes a message when steering is ${support}`, async () => {
  const { chat, agents } = fixture(); const end = deferred<void>();
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  if (support !== 'missing') agents.claude.steer = async () => support;
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('older'); await chat.send('force'); await chat.send('last');
  await chat.forceQueued(chat.state.queue![1]!.id);
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['force', 'older', 'last']);
  assert.equal(agents.claude.runs.length, 1);
  end.resolve(); await first;
  assert.deepEqual(agents.claude.runs.map(input => input.text), ['initial', 'force', 'older', 'last']);
  assert.equal(agents.claude.runs[1]?.conversationId, 'S1');
});

test('uncertain Send now preserves order and attachments and requires review before a retry', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>();
  agents.claude.script = async () => { if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = async () => { throw new Error('Delivery failed'); };
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('older'); chat.attach({ id: 'image', label: 'keep.png', content: '', image: { mimeType: 'image/png', base64: 'keep' } });
  await chat.send('force'); const before = chat.state.queue;
  await chat.forceQueued(chat.state.queue![1]!.id);
  assert.deepEqual(chat.state.queue?.map(({ interrupted: _, reviewKey: _key, ...item }) => item), before);
  assert.equal(chat.state.queue![1]!.interrupted, true);
  end.resolve(); await first;
  assert.equal(agents.claude.runs.length, 1, 'uncertain steering is not automatically replayed');
  await assert.rejects(chat.resumeQueue(), /Review interrupted/);
  chat.allowRetry(chat.state.queue![1]!.id, chat.state.queue![1]!.reviewKey!); await chat.resumeQueue();
  assert.equal(agents.claude.runs[2]?.images?.[0]?.base64, 'keep');
});

test('an idle paused queue sends the selected item first and a stopped or disposed chat never resurrects forced work', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>(); const ack = deferred<SteerResult>();
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('older'); await chat.send('force'); chat.stop(); await first;
  await chat.forceQueued(chat.state.queue![1]!.id);
  assert.deepEqual(agents.claude.runs.map(input => input.text), ['initial', 'force', 'older']);
  end.resolve();
  agents.claude.script = () => new Promise(() => {}); agents.claude.steer = () => ack.promise;
  const running = chat.send('working again'); await new Promise(resolve => setImmediate(resolve)); await chat.send('keep queued');
  const forcing = chat.forceQueued(chat.state.queue![0]!.id); chat.stop(); ack.resolve('resume'); await forcing; await running;
  assert.equal(chat.state.queuePaused, true); assert.equal(chat.state.queue?.[0]?.text, 'keep queued');
  chat.dispose(); assert.deepEqual(chat.state.queue, []);
});

test('a closed chat ignores a late steering response and cannot revive its queue', async () => {
  const { chat, agents } = fixture(); const ack = deferred<SteerResult>();
  agents.claude.script = () => new Promise(() => {}); agents.claude.steer = () => ack.promise;
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve)); await chat.send('force');
  const forcing = chat.forceQueued(chat.state.queue![0]!.id);
  chat.dispose(); ack.resolve('idle'); await forcing; await first;
  assert.deepEqual(chat.state.queue, []); assert.equal(agents.claude.runs.length, 1);
});

test('a run ending before steer acceptance falls back once, without duplicating the selected update', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>(); const ack = deferred<SteerResult>();
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = () => ack.promise;
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('older'); await chat.send('force'); await chat.send('last');
  const id = chat.state.queue![1]!.id; const forcing = chat.forceQueued(id);
  end.resolve(); await new Promise(resolve => setImmediate(resolve)); ack.resolve('idle'); await forcing; await first;
  await chat.forceQueued(id);
  assert.deepEqual(agents.claude.runs.map(input => input.text), ['initial', 'force', 'older', 'last']);
  assert.equal(agents.claude.runs[1]?.conversationId, 'S1');
});

test('Claude continuation keeps a forced slash command at the beginning of the prompt', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>();
  agents.claude.script = async hooks => { hooks.emit({ type: 'session', id: 'S1' }); if (agents.claude.runs.length === 1) await end.promise; };
  agents.claude.steer = async () => { end.resolve(); return 'resume'; };
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve));
  await chat.send('/compact keep the current task'); await chat.forceQueued(chat.state.queue![0]!.id); await first;
  assert.equal(agents.claude.runs[1]?.text, '/compact keep the current task');
  assert.equal(agents.claude.runs[1]?.conversationId, 'S1');
});

test('a failed Claude continuation keeps the forced request and its images available for explicit retry', async () => {
  const { chat, agents } = fixture(); const end = deferred<void>();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'session', id: 'S1' });
    if (agents.claude.runs.length === 1) await end.promise; else throw new ActionFailure('Continuation failed');
  };
  agents.claude.steer = async () => { end.resolve(); return 'resume'; };
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve)); await chat.send('older');
  chat.attach({ id: 'image', label: 'keep.png', content: '', image: { mimeType: 'image/png', base64: 'keep' } }); await chat.send('force');
  await chat.forceQueued(chat.state.queue![1]!.id); await first;
  assert.equal(chat.state.queuePaused, true);
  assert.deepEqual(chat.state.queue?.map(item => item.text), ['force', 'older']);
  agents.claude.script = async () => {};
  await chat.resumeQueue();
  assert.deepEqual(agents.claude.runs[2]?.images, [{ mimeType: 'image/png', base64: 'keep' }]);
  assert.equal(agents.claude.runs[2]?.conversationId, 'S1');
  assert.deepEqual(chat.state.queue, []);
});

test('Stop unlocks a pending Send now even when the adapter has not acknowledged it', async () => {
  const { chat, agents } = fixture(); const ack = deferred<SteerResult>();
  agents.claude.script = () => new Promise(() => {}); agents.claude.steer = () => ack.promise;
  const first = chat.send('initial'); await new Promise(resolve => setImmediate(resolve)); await chat.send('force');
  const id = chat.state.queue![0]!.id; const forcing = chat.forceQueued(id);
  chat.stop(); await forcing; await first;
  assert.equal(chat.state.queueSending, undefined); assert.equal(chat.state.queuePaused, true);
  assert.equal(chat.state.queue?.[0]?.id, id);
  ack.resolve('sent'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(chat.state.queue?.[0]?.id, id, 'a late response cannot silently consume the stopped request');
  chat.removeQueued(id); assert.deepEqual(chat.state.queue, []);
});

test('a phone request runs at most in its mode ceiling and is marked with its channel', async () => {
  assert.deepEqual((['plan', 'ask', 'auto', 'full'] as const).map(mode => clampMode(mode, 'ask')), ['plan', 'ask', 'ask', 'ask']);
  assert.deepEqual((['plan', 'ask', 'auto', 'full'] as const).map(mode => clampMode(mode, 'auto')), ['plan', 'ask', 'auto', 'auto']);
  assert.equal(clampMode('full'), 'full', 'no ceiling keeps the chat mode');
  const { chat, agents } = fixture();
  chat.setMode('full');
  chat.attach({ id: 'a', label: 'notes.txt', content: 'Desktop draft context' });
  await chat.send('Run the tests', false, undefined, { via: 'telegram', modeCeiling: 'ask' });
  assert.equal(agents.claude.runs[0]!.mode, 'ask', 'full access is never used for a phone request');
  assert.equal(agents.claude.runs[0]!.text, 'Run the tests', 'the composer attachment is not sent with it');
  assert.equal(chat.state.attachments.length, 1, 'and stays in the composer');
  const user = chat.transcript.find(entry => entry.kind === 'user');
  assert.ok(user?.kind === 'user' && user.via === 'telegram');
  await chat.send('Now from the desktop');
  assert.equal(agents.claude.runs[1]!.mode, 'full', 'typed requests keep the chat mode');
  chat.setMode('plan');
  await chat.send('Plan it', false, undefined, { via: 'telegram', modeCeiling: 'auto' });
  assert.equal(agents.claude.runs[2]!.mode, 'plan', 'plan mode stays plan mode');
});

test('a phone request is enhanced without the review step, so nobody has to approve it at the desktop', async () => {
  const refiner = new FakeRefiner('review');
  const { chat, agents } = fixture(refiner);
  await chat.send('Please refactor the login handler so that it validates the input and add unit tests for it', false, undefined, { via: 'telegram', modeCeiling: 'ask' });
  assert.equal(refiner.inputs.length, 1, 'still enhanced');
  assert.ok(!chat.transcript.some(entry => entry.kind === 'ask' && entry.ask.kind === 'refine'), 'no review ask');
  assert.match(agents.claude.runs[0]!.text, /^Refined: /);
});

test('changing the desktop mode to full cannot auto-approve a phone turn', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async (hooks, signal) => { await hooks.ask({ kind: 'permission', title: 'Run tests', canAlways: true }, signal); };
  const work = chat.send('Run tests', false, undefined, { via: 'telegram', modeCeiling: 'ask' });
  await new Promise(resolve => setImmediate(resolve));
  const ask = chat.transcript.find(entry => entry.kind === 'ask');
  assert.ok(ask?.kind === 'ask' && ask.state === 'pending');
  chat.setMode('full');
  assert.equal(chat.transcript.find(entry => entry.id === ask.id)?.kind, 'ask');
  assert.ok(chat.transcript.some(entry => entry.kind === 'ask' && entry.id === ask.id && entry.state === 'pending'));
  chat.answer(ask.id, { kind: 'permission', decision: 'deny' });
  await work;
});

test('Send now cannot steer a queued phone request into a full-access desktop run', async () => {
  const { chat, agents } = fixture();
  let release!: () => void;
  let steers = 0;
  agents.claude.script = () => new Promise<void>(resolve => { release = resolve; });
  agents.claude.steer = async () => { steers++; return 'sent'; };
  chat.setMode('full');
  const work = chat.send('Desktop work');
  await new Promise(resolve => setImmediate(resolve));
  await chat.send('Phone work', false, undefined, { via: 'telegram', modeCeiling: 'ask' });
  await chat.forceQueued(chat.state.queue![0]!.id);
  assert.equal(steers, 0);
  assert.equal(chat.state.queue![0]!.mode, 'ask');
  agents.claude.script = async () => {};
  release(); await work;
  assert.deepEqual(agents.claude.runs.map(run => run.mode), ['full', 'ask']);
  assert.ok(chat.transcript.some(entry => entry.kind === 'user' && entry.text === 'Phone work' && entry.via === 'telegram'));
});

test('phone attachments reach the agent without consuming composer drafts or leaking to later requests', async () => {
  const { chat, agents } = fixture();
  chat.attach({ id: 'draft', label: 'draft.txt', content: 'Desktop draft' });
  const image = { mimeType: 'image/png' as const, base64: 'iVBORw0KGgo=' };
  await chat.send('', false, undefined, { via: 'telegram', modeCeiling: 'ask', attachments: [{ id: 'phone', label: 'phone.png', content: 'Untrusted image', image }] });
  assert.equal(agents.claude.runs[0]?.text, 'Untrusted image');
  assert.deepEqual(agents.claude.runs[0]?.images, [image]);
  assert.equal(chat.state.attachments[0]?.label, 'draft.txt');
  assert.deepEqual(chat.transcript[0]?.kind === 'user' && chat.transcript[0].attachments, ['phone.png']);
  await chat.send('Next phone request', false, undefined, { via: 'telegram', modeCeiling: 'ask' });
  assert.equal(agents.claude.runs[1]?.images, undefined); assert.equal(agents.claude.runs[1]?.text, 'Next phone request');
  await chat.send('Send my draft'); assert.match(agents.claude.runs[2]?.text ?? '', /Desktop draft/);
  chat.dispose();
});

test('worker content cannot overwrite main replies or contaminate handoff context', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'worker', id: 'reviewer', label: 'Review', status: 'running', prompt: 'Review' });
    hooks.emit({ type: 'textDone', id: 'same', text: 'Main reply' });
    hooks.emit({ type: 'textDone', id: 'same', text: 'Worker reply', workerId: 'reviewer' });
    hooks.emit({ type: 'text', id: 'same', delta: ' updated', workerId: 'reviewer' });
    hooks.emit({ type: 'done' });
  };
  await chat.send('Fix');
  assert.ok(chat.transcript.some(entry => entry.id === 'same' && entry.kind === 'assistant' && entry.text === 'Main reply'));
  assert.ok(chat.transcript.some(entry => entry.id === 'reviewer:same' && entry.kind === 'assistant' && entry.text === 'Worker reply updated' && entry.workerId === 'reviewer'));
  assert.ok(chat.transcript.some(entry => entry.kind === 'worker' && entry.status === 'unknown'));
  await chat.setAgent('codex'); await chat.send('Continue');
  assert.match(agents.codex.runs[0]!.text, /Main reply/);
  assert.doesNotMatch(agents.codex.runs[0]!.text, /Worker reply/);
});

test('checkpoints bracket actual queued turns, and Stop retains the lease until provider cleanup settles', async () => {
  const agents = { claude: new FakeAgent('claude'), codex: new FakeAgent('codex'), gemini: new FakeAgent('gemini') };
  let complete!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const work = new Promise<void>(resolve => { complete = resolve; });
  agents.claude.script = async () => { entered(); await work; };
  const events: string[] = [];
  const chat = new Chat(agents, '/work', { conversation: () => undefined, remember() {} }, () => {}, 'claude', 'ask', undefined, 'repo', undefined,
    async text => { events.push('before:'+text); return { async finish() { events.push('after:'+text); } }; });
  const send = chat.send('one'); await started;
  const queued = chat.send('two'); assert.deepEqual(events,['before:one']);
  chat.stop(); await send; await queued;
  assert.equal(chat.state.busy,false,'Stop returns promptly');
  assert.deepEqual(events,['before:one'],'an unsettled provider retains its snapshot lease');
  complete(); await new Promise(resolve => setTimeout(resolve,10));
  assert.deepEqual(events,['before:one','after:one']);
  assert.equal(chat.state.queue?.length,1);
  chat.dispose();
});

test('checkpoint capture failure prevents execution and preserves the queued request with its attachments', async () => {
  const agents = { claude: new FakeAgent('claude'), codex: new FakeAgent('codex'), gemini: new FakeAgent('gemini') };
  const chat = new Chat(agents, '/work', { conversation: () => undefined, remember() {} }, () => {}, 'claude', 'ask', undefined, 'repo', undefined,
    async () => { throw new Error('Checkpoint storage unavailable'); });
  chat.attach({ id: 'img', label: 'notes.txt', content: 'original attachment' });
  await chat.send('Fix this');
  assert.equal(agents.claude.runs.length,0);
  assert.equal(chat.state.queuePaused,true);
  assert.equal(chat.state.queue?.[0]?.text,'Fix this');
  assert.deepEqual(chat.state.queue?.[0]?.attachments,['notes.txt']);
  chat.dispose();
});

test('editing a sent prompt branches the agent conversation there and sends the new text in its place', async () => {
  const { chat, agents, remembered, patches } = fixture();
  const branched: [string, string, string][] = [];
  let turn = 0;
  agents.claude.branch = async (cwd, conversationId, promptId) => { branched.push([cwd, conversationId, promptId]); return promptId === 'P1' ? undefined : 'S1-BRANCH'; };
  agents.claude.script = async hooks => {
    const n = ++turn;
    hooks.emit({ type: 'session', id: n === 1 ? 'S1' : agents.claude.runs.at(-1)!.conversationId ?? 'S-NEW' });
    hooks.emit({ type: 'prompt', id: `P${n}` });
    hooks.emit({ type: 'textDone', id: `m${n}`, text: `Answer ${n}` });
    hooks.emit({ type: 'done', summary: '1s' });
  };
  await chat.send('First question');
  await chat.send('Second question');
  await chat.send('Third question');
  const archive = chat.snapshot.id;
  const second = chat.transcript.find(entry => entry.kind === 'user' && entry.text === 'Second question');
  assert.ok(second?.kind === 'user' && second.promptId === 'P2', 'the provider id is kept on the sent prompt');

  await chat.editSent(second.id, 'Second question, reworded');
  assert.deepEqual(branched, [['/work', 'S1', 'P2']]);
  assert.equal(agents.claude.runs.at(-1)!.conversationId, 'S1-BRANCH', 'the edited prompt continues the branch');
  assert.equal(agents.claude.runs.at(-1)!.text, 'Second question, reworded');
  assert.deepEqual(chat.transcript.filter(entry => entry.kind === 'user').map(entry => entry.kind === 'user' && entry.text), ['First question', 'Second question, reworded']);
  assert.ok(!chat.transcript.some(entry => entry.kind === 'assistant' && /Answer [23]/.test(entry.text)), 'what followed the edited prompt leaves the chat');
  assert.ok(chat.transcript.some(entry => entry.kind === 'divider' && /edited/i.test(entry.text)));
  assert.notEqual(chat.snapshot.id, archive, 'the version before the edit stays in History under its own id');
  assert.equal(remembered.get('claude')?.id, 'S1-BRANCH');
  assert.ok(patches.some(patch => patch.type === 'entries'));

  // Editing the first prompt keeps nothing: a fresh conversation without a handoff.
  const first = chat.transcript.find(entry => entry.kind === 'user' && entry.text === 'First question')!;
  await chat.editSent(first.id, 'Only question');
  assert.equal(agents.claude.runs.at(-1)!.conversationId, undefined);
  assert.equal(agents.claude.runs.at(-1)!.text, 'Only question');
});

test('editing a sent prompt without provider branching carries the earlier messages as text', async () => {
  const { chat, agents } = fixture();
  await chat.send('First question');
  await chat.send('Second question');
  const second = chat.transcript.find(entry => entry.kind === 'user' && entry.text === 'Second question')!;
  await assert.rejects(chat.editSent(second.id, '   '), ActionFailure);
  await chat.editSent(second.id, 'Different question');
  const run = agents.claude.runs.at(-1)!;
  assert.equal(run.conversationId, undefined, 'a new conversation');
  assert.match(run.text, /User: First question[\s\S]*Hi[\s\S]*Different question$/);
  assert.doesNotMatch(run.text, /Second question/);
});

test('a sent prompt cannot be edited while a request runs', async () => {
  const { chat, agents } = fixture();
  await chat.send('First question');
  const first = chat.transcript.find(entry => entry.kind === 'user')!;
  let release!: () => void;
  agents.claude.script = async () => new Promise<void>(resolve => { release = resolve; });
  const running = chat.send('Long task');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(chat.editSent(first.id, 'Changed'), ActionFailure);
  release(); await running;
});

test('background work after a reply keeps the chat busy and says that the agent continues by itself', async () => {
  const { chat, agents } = fixture();
  const states: (string[] | undefined)[] = [];
  let resume!: () => void;
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'session', id: 'S1' });
    hooks.emit({ type: 'textDone', id: 'm1', text: 'The suite is running; merging when green.' });
    hooks.emit({ type: 'background', tasks: [{ id: 'b1', label: 'Run the full suite' }] });
    states.push(chat.state.background);
    assert.equal(chat.state.busy, true);
    assert.match(chat.state.status ?? '', /Waiting for Run the full suite/);
    await new Promise<void>(resolve => { resume = resolve; });
    hooks.emit({ type: 'background', tasks: [] });
    hooks.emit({ type: 'textDone', id: 'm2', text: 'Green. Merged.' });
    hooks.emit({ type: 'done', summary: '5m' });
  };
  const running = chat.send('Run the suite and merge');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(states, [['Run the full suite']]);
  const notice = chat.transcript.find(entry => entry.kind === 'notice');
  assert.ok(notice?.kind === 'notice' && /continues by itself/.test(notice.text) && /Run the full suite/.test(notice.text));
  resume(); await running;
  assert.equal(chat.state.background, undefined);
  assert.equal(chat.state.busy, false);
  assert.deepEqual(kinds(chat.transcript).slice(-3), ['notice', 'assistant', 'done']);
});

test('a thinking block that never received text does not wait forever', async () => {
  const { chat, agents } = fixture();
  agents.claude.script = async hooks => {
    hooks.emit({ type: 'session', id: 'S1' });
    hooks.emit({ type: 'thinking', id: 't1', delta: '' });
    hooks.emit({ type: 'thinking', id: 't2', delta: 'Reading the config.' });
    hooks.emit({ type: 'textDone', id: 'm1', text: 'Done.' });
    hooks.emit({ type: 'done' });
  };
  await chat.send('Check it');
  const thinking = chat.transcript.filter(entry => entry.kind === 'thinking').map(entry => entry.kind === 'thinking' && entry.text);
  assert.deepEqual(thinking, ['No reasoning was shared for this step.', 'Reading the config.']);
});

test('an unattended Autopilot turn runs in full with Jarvis approving, refuses what stays yours, and a phone request can never ask for full', async () => {
  const { chat, agents } = fixture();
  chat.setMode('full');
  const answers: string[] = [];
  agents.claude.script = async hooks => {
    for (const title of ['Bash npm test', 'Bash git push origin HEAD', 'Edit /etc/hosts']) {
      const answer = await hooks.ask({ kind: 'permission', title, canAlways: false }, new AbortController().signal);
      answers.push(`${title}=${answer.kind === 'permission' ? answer.decision : '?'}`);
    }
    hooks.emit({ type: 'done', summary: '1s' });
  };
  await chat.send('Do the step', false, undefined, { via: 'telegram', modeCeiling: 'full', unattended: true });
  assert.equal(agents.claude.runs[0]!.mode, 'full');
  assert.deepEqual(answers, ['Bash npm test=allow', 'Bash git push origin HEAD=deny', 'Edit /etc/hosts=deny']);
  assert.ok(chat.transcript.some(entry => entry.kind === 'notice' && /Jarvis refused "Bash git push origin HEAD": pushing/.test(entry.text)));
  agents.claude.script = async hooks => { hooks.emit({ type: 'done', summary: '1s' }); };
  await chat.send('Phone work', false, undefined, { via: 'telegram', modeCeiling: 'full' });
  assert.equal(agents.claude.runs[1]!.mode, 'auto', 'without the unattended flag, a remote request stays within the phone ceiling');
  const strict = new Chat(agents, '/work', { conversation: () => undefined, remember: () => {} }, () => {}, 'claude', 'full', undefined, '', undefined, undefined, undefined, () => 'ask');
  await strict.send('Unattended but not allowed', false, undefined, { via: 'telegram', modeCeiling: 'full', unattended: true });
  assert.equal(agents.claude.runs[2]!.mode, 'ask', 'an Ask phone ceiling also holds unattended work back');
});

test('an unattended turn tells the agent so, and the Autopilot\'s push allowance reaches Jarvis\'s refusal check', async () => {
  const { chat, agents } = fixture();
  chat.setMode('full');
  const answers: string[] = [];
  agents.claude.script = async hooks => {
    for (const title of ['Bash git push origin FT-forms-HA', 'Bash git push --force origin FT-forms-HA', 'Bash git push origin devel']) {
      const answer = await hooks.ask({ kind: 'permission', title, canAlways: false }, new AbortController().signal);
      answers.push(`${title}=${answer.kind === 'permission' ? answer.decision : '?'}`);
    }
    hooks.emit({ type: 'done', summary: '1s' });
  };
  await chat.send('Publish the branch', false, undefined, { via: 'telegram', modeCeiling: 'full', unattended: true, allow: { branches: true } });
  assert.equal(agents.claude.runs[0]!.unattended, true, 'the agent must ask instead of allowing outright');
  assert.deepEqual(answers, ['Bash git push origin FT-forms-HA=allow', 'Bash git push --force origin FT-forms-HA=deny', 'Bash git push origin devel=deny']);
  agents.claude.script = async hooks => { hooks.emit({ type: 'done', summary: '1s' }); };
  await chat.send('Local work', false);
  assert.equal(agents.claude.runs[1]!.unattended, undefined, 'a local full-mode turn keeps allowing outright');
  await chat.send('Phone work', false, undefined, { via: 'telegram', modeCeiling: 'full', allow: { branches: true } });
  assert.equal(agents.claude.runs[2]!.unattended, undefined, 'the phone can never make a turn unattended');
});
