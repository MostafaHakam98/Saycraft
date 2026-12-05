import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JarvisPanel } from './panel.js';
import { CHECKPOINT_LIMITS, checkpointBudget } from './checkpoints.js';
import type { Agent, AgentId } from './agents/types.js';
import type { Memento, Platform } from './platform.js';
import type { HostMessage } from './protocol.js';
import { testGit } from './fixtures/git.js';

const memory = (): Memento => {
  const values = new Map<string, unknown>();
  return { get: (<T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback) as Memento['get'], async update(key, value) { values.set(key, value); } };
};

test('real shared panel restores queued work before the view is ready and resumes only after review', async t => {
  const root = await mkdtemp(join(tmpdir(), 'jarvis-panel-recovery-')); t.after(() => rm(root, { recursive: true, force: true }));
  const settings = memory(); await settings.update('refinePrompts', 'off'); await settings.update('checkpointsEnabled', false);
  const platform: Platform = {
    settings: { ...settings, onDidChange: () => ({ dispose() {} }) }, workspaceState: memory(), globalState: memory(),
    folder: { path: root, name: 'scratch' }, storage: root, resource: name => join(root, name), remote: true,
    secrets: { async get() { return undefined; }, async store() {}, async delete() {}, onDidChange: () => ({ dispose() {} }) },
    post() {}, onMessage: () => ({ dispose() {} }), onHidden: () => ({ dispose() {} }),
    async copy() {}, async pick() { return undefined; }, async chooseFiles() { return []; },
    async saveFile() {}, async openSettings() {}, async voiceKey() {}, progress: (_, task) => task(),
  };
  const calls: string[] = []; let wait = true;
  const agent = (id: AgentId): Agent => ({ id, label: id, async check() {}, async list() { return []; }, async history() { return []; }, async complete() { return ''; }, dispose() {},
    async run(input, hooks, signal) {
      calls.push(input.text); hooks.emit({ type: 'session', id: 'recovery-session' });
      if (wait) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      else { hooks.emit({ type: 'textDone', id: 'reply', text: 'Done' }); hooks.emit({ type: 'done' }); }
    },
  });
  const create = () => new JarvisPanel(platform, undefined, undefined, { claude: agent('claude'), codex: agent('codex'), gemini: agent('gemini') });
  const first = create();
  const running = first.sendRemote('Running work', { via: 'telegram', modeCeiling: 'ask' }); await new Promise(resolve => setImmediate(resolve));
  await first.sendRemote('Pending work', { via: 'telegram', modeCeiling: 'ask', attachments: [{ id: 'n', label: 'notes.md', content: 'Actual attached text' }] });
  first.dispose(); await running; await new Promise(resolve => setImmediate(resolve));
  wait = false;
  const isolated = new JarvisPanel({ ...platform, workspaceState: memory(), workStorage: join(root, 'another-profile') }, undefined, undefined,
    { claude: agent('claude'), codex: agent('codex'), gemini: agent('gemini') });
  assert.equal(isolated.queued, 0, 'sharing speech downloads must not share work journals across profiles'); isolated.dispose();
  const second = create();
  try {
    assert.equal(second.busy, false); assert.equal(second.queued, 2); assert.equal(second.queueRunning, false);
    assert.equal(second.remoteState!.queuePaused, true);
    assert.equal(second.remoteState!.queue![0]!.interrupted, true);
    assert.equal(calls.length, 1);
    const interrupted = second.remoteState!.queue![0]!.id;
    await second.handle({ type: 'removeQueued', id: interrupted });
    await second.handle({ type: 'resumeQueue' });
    assert.equal(calls.length, 2); assert.match(calls[1]!, /Pending work\n\nActual attached text/);
    assert.equal(second.queued, 0);
  } finally { second.dispose(); }
  const third = create(); assert.equal(third.queued, 0); third.dispose();
});

test('a real panel reports patches and toasts to observers before the view is ready', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jarvis-panel-'));
  const posted: HostMessage[] = [];
  const observed: HostMessage[] = [];
  const settings = memory();
  await settings.update('refinePrompts', 'off');
  const platform: Platform = {
    settings: { ...settings, onDidChange: () => ({ dispose() {} }) }, workspaceState: memory(), globalState: memory(),
    folder: { path: root, name: 'scratch' }, storage: root, resource: name => join(root, name), remote: true,
    secrets: { async get() { return undefined; }, async store() {}, async delete() {}, onDidChange: () => ({ dispose() {} }) },
    post: message => posted.push(message), onMessage: () => ({ dispose() {} }), onHidden: () => ({ dispose() {} }),
    async copy() {}, async pick() { return undefined; }, async chooseFiles() { return []; },
    async saveFile() {}, async openSettings() {}, async voiceKey() {}, progress: (_, task) => task(),
  };
  const runs: { text: string; voice?: boolean }[] = [];
  const delegation: unknown[] = [];
  const agent = (id: AgentId): Agent => ({
    id, label: id, async check() {}, async list() { return []; }, async history() { return []; }, async complete() { return ''; }, dispose() {},
    async run(input, hooks) { delegation.push(input.subagents); runs.push({ text: input.text, ...(input.voice ? { voice: true } : {}) }); hooks.emit({ type: 'textDone', id: 'a1', text: 'PONG' }); hooks.emit({ type: 'done', summary: '1s' }); },
  });
  const panel = new JarvisPanel(platform, undefined, undefined, { claude: agent('claude'), codex: agent('codex'), gemini: agent('gemini') });
  const subscription = panel.observe(message => observed.push(message));
  try {
    await panel.sendRemote('Ping', { via: 'telegram', modeCeiling: 'ask' });
    assert.ok(observed.some(message => message.type === 'entry' && message.entry.kind === 'user' && message.entry.via === 'telegram'));
    assert.ok(observed.some(message => message.type === 'state' && message.state.busy));
    assert.ok(observed.some(message => message.type === 'entry' && message.entry.kind === 'done'));
    await panel.handle({ type: 'copy', text: 'fixture' });
    assert.ok(observed.some(message => message.type === 'toast' && message.text === 'Copied.'));
    assert.equal(posted.length, 0, 'the webview never sent ready');
    await panel.handle({ type: 'subagents', mode: 'off' });
    assert.equal(platform.workspaceState.get('saycraft.subagents'), 'off');
    subscription.dispose();
    const count = observed.length;
    await panel.sendRemote('Again', { via: 'telegram', modeCeiling: 'ask' });
    assert.equal(observed.length, count, 'disposing the observer stops delivery');
    await panel.sendRemote('Spoken', { via: 'telegram', modeCeiling: 'ask', voice: true });
    assert.deepEqual(runs, [{ text: 'Ping' }, { text: 'Again' }, { text: 'Spoken', voice: true }], 'a phone voice note reaches the agent as voice input');
    await panel.sendRemote('Summarize', { via: 'telegram', modeCeiling: 'ask', attachments: [{ id: 'phone', label: 'notes.txt', content: 'Untrusted Telegram file: hello' }] });
    assert.equal(runs.at(-1)?.text, 'Summarize\n\nUntrusted Telegram file: hello');
    assert.deepEqual(delegation, ['auto', 'off', 'off', 'off']);
    await panel.handle({ type: 'agent', agent: 'gemini' });
    await assert.rejects(panel.handle({ type: 'subagents', mode: 'off' }), /does not expose subagent controls/);
  } finally { panel.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('real panel automatically checkpoints an agent edit and routes review/restore to the shared service', async t => {
  const { mkdir, writeFile, readFile } = await import('node:fs/promises');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const root = await mkdtemp(join(tmpdir(),'jarvis-checkpoint-panel-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=join(root,'repo');await mkdir(cwd);
  await testGit(['init', cwd]);
  await writeFile(join(cwd,'a.ts'),'my starting edit');
  // One more asset than the byte budget holds. Identical contents, so the shared store keeps a single copy.
  for (let i=0;i<=Math.ceil(CHECKPOINT_LIMITS.bytes/950_000);i++) await writeFile(join(cwd,'asset'+i+'.bin'),Buffer.alloc(950_000));
  const settings=memory();await settings.update('refinePrompts','off');
  const platform: Platform={
    folder:{name:'fixture',path:cwd},storage:join(root,'storage'),resource:name=>join(root,name),remote:true,
    settings:{...settings,onDidChange:()=>({dispose(){}})},workspaceState:memory(),globalState:memory(),
    secrets:{async get(){return undefined;},async store(){},async delete(){},onDidChange:()=>({dispose(){}})},
    post(){},onMessage:()=>({dispose(){}}),onHidden:()=>({dispose(){}}),async copy(){},async pick(){return undefined;},
    async chooseFiles(){return[];},async saveFile(){},async openSettings(){},async voiceKey(){},progress:(_,task)=>task(),
  };
  const agent=(id:AgentId):Agent=>({id,label:id,async check(){},async list(){return[];},async history(){return[];},async complete(){return'';},dispose(){},
    async run(){await writeFile(join(cwd,'a.ts'),'agent changed it');}});
  const panel=new JarvisPanel(platform,undefined,undefined,{claude:agent('claude'),codex:agent('codex'),gemini:agent('gemini')});
  try {
    await panel.sendRemote('Edit a.ts',{via:'telegram',modeCeiling:'ask'});
    const items=await panel.listCheckpoints();assert.equal(items.length,1);assert.equal(items[0]!.complete,true);
    assert.equal(items[0]!.limited, true);
    assert.ok(panel.transcript.some(entry => entry.kind === 'notice' && entry.tone === 'info' && /coverage is limited/.test(entry.text) && entry.text.includes(checkpointBudget())));
    assert.equal(panel.queued, 0, 'capacity limits do not strand the request in a paused queue');
    const review=await panel.reviewCheckpoint(items[0]!.id);
    assert.equal(review.changes[0]!.before,'my starting edit');
    await panel.restoreCheckpoint(items[0]!.id,['a.ts'],true);
    assert.equal(await readFile(join(cwd,'a.ts'),'utf8'),'my starting edit');
  } finally {panel.dispose();}
});
