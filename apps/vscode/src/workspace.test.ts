import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatWorkspace, chatScope, type ChatPane } from './workspace.js';
import { Chat } from './chat.js';
import { AgentRefiner } from './refine.js';
import { ClientMessageSchema, type HostMessage, type ViewState, type WorkspaceHostMessage } from './protocol.js';
import { UsageLimitReached, type Agent, type Completion, type SteerResult, type TurnHooks, type TurnInput } from './agents/types.js';
import type { Memento, Platform } from './platform.js';
import { HistoryStore } from './history.js';
import { testGit } from './fixtures/git.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function memory(): Memento {
  const values = new Map<string, unknown>();
  return { get: (<T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback) as Memento['get'], async update(key, value) { values.set(key, structuredClone(value)); } };
}
function platform(): Platform {
  const settings = memory();
  return { settings: { ...settings, onDidChange: () => ({ dispose() {} }) }, workspaceState: memory(), globalState: memory(),
    folder: { path: '/work', name: 'work' }, storage: '/unused', resource: name => name, remote: false,
    secrets: { async get() { return undefined; }, async store() {}, async delete() {}, onDidChange: () => ({ dispose() {} }) },
    onMessage: () => ({ dispose() {} }), onHidden: () => ({ dispose() {} }), post() {}, async copy() {}, async pick() { return undefined; },
    async chooseFiles() { return []; }, async saveFile() {}, async openSettings() {}, async voiceKey() {}, progress: (_, task) => task() };
}

class FakeAgent implements Agent {
  readonly id = 'claude'; readonly label = 'Claude';
  steers: TurnInput[] = [];
  async steer(input: TurnInput): Promise<SteerResult> { this.steers.push(input); return 'sent'; }
  completions: Completion[] = []; runs: TurnInput[] = []; hooks?: TurnHooks; signal?: AbortSignal; disposed = false;
  async check() {} async list() { return []; } async history() { return []; }
  async complete(input: Completion) { this.completions.push(input); return `Enhanced ${input.prompt}`; }
  async run(input: TurnInput, hooks: TurnHooks, signal: AbortSignal) {
    this.runs.push(input); this.hooks = hooks; this.signal = signal;
    hooks.emit({ type: 'session', id: `session-${input.cwd}-${this.runs.length}` });
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
  dispose() { this.disposed = true; }
}

function fixture(base = platform(), directory?: string) {
  const emitted: WorkspaceHostMessage[] = [];
  const records: { chat: Chat; agent: FakeAgent; platform: Platform; pane: ChatPane; messages: string[]; account?: (action: string) => Promise<void>; canOpen(agent: 'claude' | 'codex' | 'gemini', id: string): boolean }[] = [];
  const workspace = new ChatWorkspace(base, message => emitted.push(message), () => {}, (scoped, changed, canOpen) => {
    const agent = new FakeAgent(); const index = records.length;
    const messages: string[] = [];
    const agents = { claude: agent, codex: new FakeAgent(), gemini: new FakeAgent() };
    const refiner = new AgentRefiner(agents, () => ({ mode: scoped.settings.get('refinePrompts', 'auto'), agent: 'claude', model: scoped.settings.get('refineModel', '') }));
    const history = directory ? new HistoryStore(directory, '/work') : undefined;
    let ready = false;
    const observers = new Set<(message: HostMessage) => void>();
    const publish = () => {
      if (!ready) return;
      const state: ViewState = { workspace: 'work', chat: chat.state, agents: { gemini: { ready: true }, claude: { ready: true }, codex: { ready: true } },
        autoSend: true, refine: { mode: refiner.mode, by: refiner.label('claude') }, voice: { phase: 'idle', hasKey: false, stopsOnSilence: true } };
      scoped.post({ type: 'view', state }); changed();
    };
    const chat = new Chat(agents, `/work/${index}`, { conversation: () => undefined, remember() {} }, patch => {
      if (ready) scoped.post(patch);
      for (const observer of observers) observer(patch);
      if (chat.snapshot.entries.length) { history?.save({ ...chat.snapshot, workspace: '/work' }); void scoped.workspaceState.update('saycraft.archive', chat.snapshot.id); }
      publish();
    }, 'claude', 'ask', refiner, 'work');
    const last = scoped.workspaceState.get<string>('saycraft.archive');
    const saved = last ? history?.get(last) : undefined;
    if (saved) chat.restore(saved);
    const pane: ChatPane = { get busy() { return chat.state.busy; }, get queued() { return chat.state.queue?.length ?? 0; },
      get queueRunning() { return !!chat.state.queue?.length && !chat.state.queuePaused; }, holdQueue() { chat.holdQueue(); },
      get transcript() { return chat.transcript; }, get archiveId() { return chat.snapshot.id; },
      get session() { return chat.state.conversation ? { agent: chat.state.agent, id: chat.state.conversation.id } : undefined; },
      observe(listener) { observers.add(listener); return { dispose: () => observers.delete(listener) }; },
      sendRemote: (text, remote) => chat.send(text, false, undefined, remote),
      async handle(message) {
        messages.push(message.type);
        switch (message.type) {
          case 'account': return records[index]?.account?.(message.action);
          case 'ready': ready = true; publish(); scoped.post({ type: 'entries', entries: chat.transcript }); return;
          case 'send': return chat.send(message.text);
          case 'stop': chat.stop(); return;
          case 'answer': chat.answer(message.id, message.answer); return;
          case 'newConversation': return chat.select(undefined);
          case 'forceQueued': return chat.forceQueued(message.id);
          case 'image': chat.attach({ id: crypto.randomUUID(), label: message.name, content: '', image: { mimeType: 'image/png', base64: message.base64 } }); return;
          case 'refine': await scoped.settings.update('refinePrompts', message.mode); return;
        }
      }, dispose() { chat.dispose(); history?.dispose(); } };
    scoped.onMessage(raw => { const result = ClientMessageSchema.safeParse(raw); if (result.success) void pane.handle(result.data); });
    records.push({ chat, agent, platform: scoped, pane, messages, canOpen }); return pane;
  });
  const send = (id: string, message: unknown) => workspace.receive({ type: 'pane', id, message });
  return { workspace, records, emitted, send, base };
}

test('account changes are blocked by work in any pane, serialize sign-in and refresh every pane', async () => {
  const f = fixture();
  await f.workspace.receive({ type: 'createChat' });
  const first = f.records[0]!, second = f.records[1]!;
  const work = second.chat.send('Run'); await tick();
  await f.send('main', { type: 'account', agent: 'claude', action: 'logout' });
  assert.ok(!first.messages.includes('account'));
  second.chat.stop(); await work;
  let release!: () => void;
  first.account = action => action === 'cancel' ? (release(), Promise.resolve()) : new Promise<void>(resolve => { release = resolve; });
  const login = f.send('main', { type: 'account', agent: 'claude', action: 'login' });
  await tick();
  await f.send(f.workspace.openChats[1]!.id, { type: 'send', text: 'Wait for account' });
  assert.equal(second.agent.runs.length, 1, 'no turn starts in another pane during sign-in');
  await f.send(f.workspace.openChats[1]!.id, { type: 'account', agent: 'codex', action: 'login' });
  assert.ok(!second.messages.includes('account'), 'only one account operation runs');
  await f.send(f.workspace.openChats[1]!.id, { type: 'account', agent: 'claude', action: 'cancel' });
  await login;
  assert.ok(first.messages.includes('refreshConnection') && second.messages.includes('refreshConnection'));
  assert.equal(first.messages.filter(type => type === 'account').length, 2, 'cancel routes to the original pane');
  f.workspace.dispose();
});

test('a queue paused by a usage limit can switch accounts, keeps its requests and waits for Resume', async () => {
  const f = fixture();
  const first = f.records[0]!;
  first.agent.run = async input => { first.agent.runs.push(input); throw new UsageLimitReached('Claude usage limit reached.', Date.now() + 3_600_000); };
  await f.send('main', { type: 'send', text: 'Run the tests' });
  for (let i = 0; i < 20 && !first.chat.state.queueResumesAt; i++) await tick();
  assert.ok(first.chat.state.queueResumesAt);
  const accountActions: string[] = [];
  first.account = async action => { accountActions.push(action); };
  for (const action of ['login', 'logout', 'login', 'logout', 'login'] as const) {
    await f.send('main', { type: 'account', agent: 'claude', action });
  }
  assert.deepEqual(accountActions, ['login', 'logout', 'login', 'logout', 'login'], 'completed sign-in does not prevent immediate sign-out or another sign-in');
  assert.ok(first.messages.includes('account'), 'a paused queue does not block the account change');
  assert.equal(first.chat.state.queueResumesAt, undefined, 'no automatic resume during or after the change');
  assert.deepEqual(first.chat.state.queue?.map(item => item.text), ['Run the tests']);
  assert.equal(first.chat.state.queuePaused, true);
  assert.match((first.chat.transcript.at(-1) as { text: string }).text, /Choose Resume to send the queued requests/);
  f.workspace.dispose();
});

test('folder changes show the background chat blocking the switch without stopping its work', async t => {
  const f = fixture(); t.after(() => f.workspace.dispose());
  await f.workspace.receive({ type: 'workspaceReady' }); await f.send('main', { type: 'ready' });
  const first = f.records[0]!;
  const work = first.chat.send('Keep the backup running'); await tick();
  await first.chat.send('Follow up');
  await f.workspace.receive({ type: 'createChat' });
  const idle = f.workspace.activeChatId;
  assert.notEqual(idle, 'main');
  assert.equal(f.workspace.prepareFolderChange(), false);
  assert.equal(f.workspace.activeChatId, 'main');
  assert.equal(first.chat.state.busy, true);
  assert.equal(first.agent.signal?.aborted, false);
  assert.equal(first.chat.state.queue?.length, 1);
  assert.deepEqual(f.emitted.at(-1), { type: 'workspaceToast', text: 'Cannot switch project folders while "Keep the backup running" has work. In this chat, stop its current request and finish or remove its 1 queued request, then open the folder again.' });

  first.chat.stop(); await work;
  await f.workspace.receive({ type: 'activateChat', id: idle });
  assert.equal(f.workspace.prepareFolderChange(), false, 'a paused queue still belongs to its project');
  assert.equal(f.workspace.activeChatId, 'main');
  const message = f.emitted.at(-1);
  assert.ok(message?.type === 'workspaceToast');
  assert.match(message.text, /finish or remove its 1 queued request/);
  assert.doesNotMatch(message.text, /stop its current request/);
  first.chat.removeQueued(first.chat.state.queue![0]!.id);
  assert.equal(f.workspace.prepareFolderChange(), true);
});

test('folder changes leave idle chats selected and recheck work that starts later', async t => {
  const f = fixture(); t.after(() => f.workspace.dispose());
  await f.workspace.receive({ type: 'workspaceReady' });
  await f.workspace.receive({ type: 'createChat' });
  const idle = f.workspace.activeChatId;
  const count = f.emitted.length;
  assert.equal(f.workspace.prepareFolderChange(), true);
  assert.equal(f.workspace.activeChatId, idle);
  assert.equal(f.emitted.length, count, 'idle folders do not show a warning');
  const work = f.records[0]!.chat.send('Started while choosing a folder'); await tick();
  assert.equal(f.workspace.prepareFolderChange(), false);
  assert.equal(f.workspace.activeChatId, 'main');
  f.records[0]!.chat.stop(); await work;
  assert.equal(f.workspace.prepareFolderChange(), true);
});

test('concurrent chats isolate images, enhancement settings, streams, approvals and stopping', async () => {
  const f = fixture(); await f.workspace.receive({ type: 'workspaceReady' }); await f.send('main', { type: 'ready' });
  await f.workspace.receive({ type: 'createChat' });
  const layout = f.emitted.filter(message => message.type === 'workspace').at(-1)!;
  assert.equal(layout.type, 'workspace'); const second = layout.active;
  await f.send(second, { type: 'ready' });
  await f.records[0]!.platform.settings.update('refineModel', 'model-a');
  await f.records[1]!.platform.settings.update('refineModel', 'model-b');
  for (const [id, base64] of [['main', 'first'], [second, 'second']]) await f.send(id!, { type: 'image', name: 'image.png', base64, mimeType: 'image/png' });
  await f.send('main', { type: 'send', text: 'Review the first image please' });
  await f.send(second, { type: 'send', text: 'Review the second image please' });
  await tick();
  const [a, b] = f.records;
  assert.equal(f.workspace.busy, true);
  assert.deepEqual(a!.agent.runs[0]?.images?.map(image => image.base64), ['first']);
  assert.deepEqual(b!.agent.runs[0]?.images?.map(image => image.base64), ['second']);
  assert.equal(a!.agent.completions[0]?.model, 'model-a'); assert.equal(b!.agent.completions[0]?.model, 'model-b');
  a!.agent.hooks!.emit({ type: 'text', id: 'reply', delta: 'A only' }); b!.agent.hooks!.emit({ type: 'text', id: 'reply', delta: 'B only' });
  assert.ok(a!.chat.transcript.some(entry => entry.kind === 'assistant' && entry.text === 'A only'));
  assert.ok(!b!.chat.transcript.some(entry => entry.kind === 'assistant' && entry.text === 'A only'));
  const asking = a!.agent.hooks!.ask({ kind: 'permission', title: 'A approval', canAlways: false }, a!.agent.signal!);
  const ask = a!.chat.transcript.find(entry => entry.kind === 'ask'); assert.ok(ask);
  b!.chat.answer(ask.id, { kind: 'permission', decision: 'allow' });
  assert.equal(a!.chat.transcript.find(entry => entry.kind === 'ask')?.state, 'pending');
  a!.chat.answer(ask.id, { kind: 'permission', decision: 'deny' }); await asking;
  await f.workspace.receive({ type: 'closeChat', id: second });
  assert.ok(f.emitted.some(message => message.type === 'workspaceToast' && /Stop this chat/.test(message.text)));
  await f.send('main', { type: 'stop' }); await tick();
  assert.equal(a!.agent.signal!.aborted, true); assert.equal(b!.agent.signal!.aborted, false);
  assert.equal(f.workspace.busy, true);
  assert.equal(b!.canOpen('claude', a!.pane.session!.id), false, 'a native session cannot be resumed in two panes');
  await f.send(second, { type: 'openHistory', id: a!.pane.archiveId });
  assert.ok(f.emitted.some(message => message.type === 'workspaceToast' && /already open/.test(message.text)));
  await f.workspace.receive({ type: 'closeChat', id: 'main' });
  assert.equal(a!.agent.disposed, true); assert.equal(b!.agent.disposed, false);
  await f.send('main', { type: 'image', name: 'late.png', mimeType: 'image/png', base64: 'late' });
  assert.equal(b!.chat.state.attachments.length, 0, 'messages from a closed pane cannot attach to the active chat');
  f.workspace.dispose(); assert.equal(b!.agent.disposed, true);
});

test('pane settings are independent, legacy state keys remain readable and saved histories reopen', async () => {
  const base = platform(); await base.workspaceState.update('saycraft.agent', 'codex');
  const first = chatScope(base, 'main'); const second = chatScope(base, 'other');
  assert.equal(first.workspaceState.get('saycraft.agent'), 'codex');
  assert.equal(second.workspaceState.get('saycraft.agent'), undefined);
  await second.settings.update('refineModel', 'other-model');
  await second.settings.update('refineWith', 'invalid');
  assert.equal(second.settings.get('refineWith', ''), 'claude');
  await second.settings.update('refineModel', 123);
  assert.equal(second.settings.get('refineModel', ''), 'other-model');
  assert.equal(first.settings.get('refineModel', ''), ''); assert.equal(base.settings.get('refineModel', ''), '');
  assert.equal(chatScope(base, 'other').settings.get('refineModel', ''), 'other-model');
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-panes-'));
  try {
    const f = fixture(base, directory); await f.workspace.receive({ type: 'workspaceReady' }); await f.send('main', { type: 'ready' });
    await f.send('main', { type: 'send', text: 'Keep first history independent' }); await tick(); await f.send('main', { type: 'stop' }); await tick();
    await f.workspace.receive({ type: 'createChat' });
    const state = f.emitted.filter(message => message.type === 'workspace').at(-1)!;
    const id = state.active; await f.send(id, { type: 'ready' });
    await f.send(id, { type: 'send', text: 'Keep second history independent' }); await tick(); await f.send(id, { type: 'stop' }); await tick();
    await f.workspace.receive({ type: 'chatLayout', split: true }); f.workspace.dispose();
    const restored = fixture(base, directory); await restored.workspace.receive({ type: 'workspaceReady' });
    assert.equal(restored.records.length, 2);
    assert.equal(restored.records[0]?.chat.transcript[0]?.kind === 'user' && restored.records[0].chat.transcript[0].text, 'Keep first history independent');
    assert.equal(restored.records[1]?.chat.transcript[0]?.kind === 'user' && restored.records[1].chat.transcript[0].text, 'Keep second history independent');
    const layout = restored.emitted.at(-1); assert.ok(layout?.type === 'workspace' && layout.split);
    restored.workspace.dispose();
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test('Send now routes identical queue IDs to their owning chat without affecting another run or queue', async () => {
  const f = fixture(); await f.workspace.receive({ type: 'workspaceReady' }); await f.send('main', { type: 'ready' });
  await f.workspace.receive({ type: 'createChat' });
  const layout = f.emitted.filter(message => message.type === 'workspace').at(-1)!; const second = layout.active;
  await f.send(second, { type: 'ready' });
  for (const id of ['main', second]) {
    await f.send(id, { type: 'send', text: 'original work' }); await tick();
    await f.send(id, { type: 'send', text: 'queued update' });
  }
  const id = f.records[0]!.chat.state.queue![0]!.id;
  assert.equal(id, f.records[1]!.chat.state.queue![0]!.id, 'queue IDs are deliberately local to each chat');
  await f.send('main', { type: 'forceQueued', id }); await tick();
  assert.equal(f.records[0]!.agent.steers.length, 1);
  assert.equal(f.records[0]!.chat.state.queue?.length, 0);
  assert.equal(f.records[1]!.agent.steers.length, 0);
  assert.equal(f.records[1]!.chat.state.queue?.length, 1);
  assert.equal(f.records[1]!.agent.signal?.aborted, false);
  f.workspace.dispose();
});

test('openChats reports which chat is waiting for an answer, for the desktop tray', async () => {
  const f = fixture();
  await f.workspace.receive({ type: 'createChat' });
  for (const chat of f.workspace.openChats) await f.send(chat.id, { type: 'ready' });
  const flags = () => f.workspace.openChats.map(chat => [chat.busy, chat.waiting]);
  const a = f.records[0]!;
  assert.deepEqual(flags(), [[false, false], [false, false]]);
  const work = a.chat.send('Run the tests'); await tick();
  assert.deepEqual(flags(), [[true, false], [false, false]], 'working is not waiting');
  const asking = a.agent.hooks!.ask({ kind: 'permission', title: 'Run npm test', canAlways: false }, a.agent.signal!); await tick();
  assert.deepEqual(flags(), [[true, true], [false, false]], 'a pending approval marks only its own chat');
  const ask = a.chat.transcript.find(entry => entry.kind === 'ask')!;
  a.chat.answer(ask.id, { kind: 'permission', decision: 'allow' });
  assert.deepEqual(await asking, { kind: 'permission', decision: 'allow' });
  await tick();
  assert.deepEqual(flags(), [[true, false], [false, false]], 'answering clears it while the turn continues');
  a.chat.stop(); await work; await tick();
  assert.deepEqual(flags(), [[false, false], [false, false]]);
});

test('the remote API opens a chat without switching to it, reports every patch even with no view, and refuses closed chats', async () => {
  const f = fixture();
  await f.workspace.receive({ type: 'workspaceReady' });
  const seen: { paneId: string; type: string }[] = [];
  f.workspace.observe((paneId, message) => seen.push({ paneId, type: message.type }));
  const id = f.workspace.remote.create('Phone')!;
  const layout = f.emitted.filter(message => message.type === 'workspace').at(-1);
  assert.ok(layout?.type === 'workspace' && layout.active === 'main', 'the desktop stays on its chat');
  assert.deepEqual(f.workspace.remote.chats().map(chat => [chat.id === id, chat.title]), [[false, 'Chat 1'], [true, 'Phone']]);
  const phone = f.records[1]!;
  // This pane's view never sent "ready", so nothing reaches the window; the observer still sees the turn.
  const work = f.workspace.remote.send(id, 'Run the tests', { via: 'telegram', modeCeiling: 'ask' }); await tick();
  assert.equal(phone.agent.runs[0]!.mode, 'ask');
  assert.ok(seen.some(item => item.paneId === id && item.type === 'entry'), 'entries are observed without a view');
  assert.ok(seen.some(item => item.paneId === id && item.type === 'state'));
  assert.deepEqual(f.workspace.remote.chats().find(chat => chat.id === id)?.busy, true);
  const asking = phone.agent.hooks!.ask({ kind: 'permission', title: 'Run npm test', canAlways: false }, phone.agent.signal!); await tick();
  const ask = phone.chat.transcript.find(entry => entry.kind === 'ask')!;
  await f.workspace.remote.handle(id, { type: 'answer', id: ask.id, answer: { kind: 'permission', decision: 'deny' } });
  assert.deepEqual(await asking, { kind: 'permission', decision: 'deny' });
  await f.workspace.remote.handle(id, { type: 'stop' }); await work;
  assert.equal(phone.chat.state.busy, false);
  await assert.rejects(f.workspace.remote.send('nope', 'x', { via: 'telegram', modeCeiling: 'ask' }), /closed/);
  for (let index = f.workspace.remote.chats().length; index < 8; index++) assert.ok(f.workspace.remote.create('Phone'));
  assert.equal(f.workspace.remote.create('Phone'), undefined, 'no ninth chat');
});

test('MCP mutations serialize across panes and prevent work starting during native authentication',async()=>{
  const f=fixture();await f.workspace.receive({type:'createChat'});
  const first=f.records[0]!,second=f.records[1]!;
  const work=second.chat.send('Run');await tick();
  const original=first.pane.handle.bind(first.pane);const actions:string[]=[];let release!:()=>void;
  first.pane.handle=async message=>{
    if(message.type==='mcp'){
      actions.push(message.request.action);
      if(message.request.action==='login')await new Promise<void>(resolve=>{release=resolve;});
      if(message.request.action==='cancel')release();
      return;
    }
    return original(message);
  };
  try{
    await f.send('main',{type:'mcp',request:{agent:'codex',action:'remove',name:'docs',confirmed:true}});
    assert.deepEqual(actions,[],'busy work blocks global configuration edits');
    second.chat.stop();await work;
    const login=f.send('main',{type:'mcp',request:{agent:'codex',action:'login',name:'docs'}});await tick();
    await f.send(f.workspace.openChats[1]!.id,{type:'send',text:'must wait'});
    assert.equal(second.agent.runs.length,1);
    await f.send('main',{type:'mcp',request:{agent:'codex',action:'cancel'}});await login;
    assert.deepEqual(actions,['login','cancel']);
  }finally{f.workspace.dispose();}
});

test('Away exposes existing local approvals for replay and omits phone turns and history', async () => {
  const f = fixture(); const first = f.records[0]!;
  const work = first.chat.send('Run tests'); await tick();
  const question = first.agent.hooks!.ask({ kind: 'permission', title: 'Run tests', canAlways: false }, first.agent.signal!); await tick();
  const events = f.workspace.remote.pendingLocal();
  assert.equal(events.filter(event => event.type === 'started').length, 1);
  assert.equal(events.filter(event => event.type === 'ask').length, 1);
  const checks = await f.workspace.remote.providers(['codex']);
  assert.equal(checks[0]?.level, 'warning', 'adapters without login reporting never get a false ready');
  first.chat.stop(); await work; await question;
  assert.deepEqual(f.workspace.remote.pendingLocal(), []);
  const phone = f.workspace.remote.send('main', 'Phone request', { via: 'telegram', modeCeiling: 'ask' }); await tick();
  assert.deepEqual(f.workspace.remote.pendingLocal(), []);
  first.chat.stop(); await phone; f.workspace.dispose();
});

test('the workspace Away toolbar routes validated actions through the active native pane', async () => {
  const f = fixture(); await f.workspace.receive({ type: 'createChat' });
  const first: unknown[] = [], second: unknown[] = [];
  f.records[0]!.platform.onMessage(raw => first.push(raw));
  f.records[1]!.platform.onMessage(raw => second.push(raw));
  await f.workspace.receive({ type: 'away', action: 'status' }); await tick();
  assert.deepEqual(first, []);
  assert.deepEqual(second, [{ type: 'away', action: 'status' }]);
  await f.workspace.receive({ type: 'away', action: 'arbitrary-command' }); await tick();
  assert.equal(second.length, 1);
  f.workspace.dispose();
});

test('Catch-up is owned by the workspace: requests are validated, and resuming opens a draft without sending', async t => {
  const { mkdir: makeDir, realpath: resolveReal } = await import('node:fs/promises');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const root = await resolveReal(await mkdtemp(join(tmpdir(), 'jarvis-catchup-ws-')));
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  // Hermetic: no real provider history or skill configuration is read.
  Object.assign(process.env, { HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude') });
  t.after(async () => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(root, { recursive: true, force: true }); });
  const repo = join(root, 'repo'); await makeDir(repo);
  await testGit(['init', '-q', repo]);
  const base = { ...platform(), folder: { path: repo, name: 'repo' }, storage: join(root, 'storage') };
  const f = fixture(base);
  await f.workspace.receive({ type: 'workspaceReady' });
  // Catch-up talks to the workspace panel, never into a chat.
  const workspaceMessages = <T extends WorkspaceHostMessage['type']>(type: T) => f.emitted.filter((message): message is Extract<WorkspaceHostMessage, { type: T }> => message.type === type);
  await f.workspace.receive({ type: 'catchup', action: 'open' });
  assert.equal(workspaceMessages('catchupBusy').length, 1);
  assert.equal(workspaceMessages('catchupPanel').length, 0, 'the bar toggle already shows the panel');
  assert.ok(!f.emitted.some(message => message.type === 'pane' && message.message.type.startsWith('catchup')));
  const onboarding = workspaceMessages('catchup').at(-1)!;
  assert.equal(onboarding.snapshot.onboarding?.current?.path, repo);
  await f.send('main', { type: 'catchup', action: 'follow', paths: [repo] });
  const review = workspaceMessages('catchup').at(-1)!.snapshot;
  // A receipt's Catch-up button inside a chat asks the workspace to show its panel.
  await f.send('main', { type: 'catchup', action: 'open' });
  assert.deepEqual(workspaceMessages('catchupPanel').at(-1), { type: 'catchupPanel', open: true });
  assert.equal(review.cards.length, 1);
  assert.equal(review.cards[0]!.current, true);
  // Malformed ids never reach a chat panel.
  await f.send('main', { type: 'catchup', action: 'pin', snapshot: review.id, project: 'not-a-uuid' });
  assert.ok(!f.records[0]!.messages.includes('catchup'));
  await f.send('main', { type: 'catchup', action: 'resume', snapshot: review.id, project: review.cards[0]!.id, target: 'new', text: 'Resume the repo, check status first.' });
  assert.equal(f.workspace.openChats.length, 2);
  const resumed = f.workspace.activeChatId;
  assert.notEqual(resumed, 'main');
  const draft = f.emitted.find(message => message.type === 'pane' && message.id === resumed && message.message.type === 'transcript');
  assert.deepEqual(draft && draft.type === 'pane' ? draft.message : undefined, { type: 'transcript', text: 'Resume the repo, check status first.', send: false });
  assert.equal(f.records.every(record => record.agent.runs.length === 0), true, 'resuming never starts a turn');
});
