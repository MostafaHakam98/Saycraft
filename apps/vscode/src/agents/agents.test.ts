import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgent, claudeFailure, claudeUsage, describeClaudeTool, friendlyClaudeError, type ClaudeSdk } from './claude.js';
import { tidyCommand, UsageLimitReached } from './types.js';
import { ActionFailure } from '@jarvis/audio/errors';
import { CodexAgent, PLAN_PREFIX, codexFailure, codexPolicy, codexItemEvent, friendlyCodexError, unwrapCommand, codexUsage } from './codex.js';
import type { AgentEvent, Answer, Ask, TurnHooks } from './types.js';

function hooks(answers: Answer[] = []) {
  const events: AgentEvent[] = []; const asks: Ask[] = [];
  const value: TurnHooks = { emit: event => events.push(event), ask: async ask => { asks.push(ask); return answers.shift() ?? { kind: 'permission', decision: 'allow' }; } };
  return { events, asks, hooks: value };
}

for (const mode of ['ask', 'auto', 'full', 'plan'] as const) for (const voice of [false, true]) {
  test(`Claude reports cache reads/writes across models in ${mode} mode (${voice ? 'voice' : 'typed'})`, async () => {
    const sdk: ClaudeSdk = {
      async *query(input) {
        assert.equal(input.options.permissionMode, { ask: 'default', auto: 'acceptEdits', full: 'acceptEdits', plan: 'plan' }[mode]);
        for await (const message of input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>) {
          assert.equal(JSON.stringify(message.message.content).includes('Voice conversation'), voice);
          break; // The CLI reads input while it runs; Jarvis keeps it open until the turn is over.
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', duration_ms: 1, total_cost_usd: 0.01,
          modelUsage: {
            primary: { inputTokens: 100, cacheReadInputTokens: 600, cacheCreationInputTokens: 100, outputTokens: 20 },
            secondary: { inputTokens: 50, cacheReadInputTokens: 100, cacheCreationInputTokens: 50, outputTokens: 10 },
          } } as unknown as SDKMessage;
      },
      async listSessions() { return []; }, async getSessionMessages() { return []; },
    };
    const run = hooks();
    await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'OK', mode, voice, cwd: '/fixture' }, run.hooks, new AbortController().signal);
    assert.deepEqual(run.events.find(event => event.type === 'usage'), { type: 'usage', usage: {
      inputTokens: 1000, outputTokens: 30, costUsd: 0.01, cache: { inputTokens: 1000, readTokens: 700, writeTokens: 150 },
    } });
    assert.equal(run.events.at(-1)?.type, 'done');
  });

  test(`Codex uses thread cache totals without double counting in ${mode} mode (${voice ? 'voice' : 'typed'})`, async () => {
    const fake = fakeCodex((method, params, server) => {
      if (method === 'thread/start') return { thread: { id: 'CACHE' }, model: 'm' };
      if (method === 'model/list') return { data: [] };
      if (method === 'turn/start') {
        assert.equal(JSON.stringify(params.input).includes('Voice conversation'), voice);
        setImmediate(() => {
          server.send({ method: 'thread/tokenUsage/updated', params: { threadId: 'OTHER', tokenUsage: { total: { inputTokens: 1, cachedInputTokens: 1 } } } });
          server.send({ method: 'thread/tokenUsage/updated', params: { threadId: 'CACHE', tokenUsage: {
            total: { inputTokens: 1000, cachedInputTokens: 700, cacheWriteInputTokens: 150, outputTokens: 30 },
            last: { inputTokens: 100, cachedInputTokens: 0, totalTokens: 120 }, modelContextWindow: 1000,
          } } });
          server.send({ method: 'turn/completed', params: { threadId: 'CACHE', turn: { id: 'U', status: 'completed' } } });
        });
        return { turn: { id: 'U' } };
      }
      return {};
    });
    const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
    const run = hooks();
    try {
      await agent.run({ text: 'OK', mode, voice, cwd: '/fixture' }, run.hooks, new AbortController().signal);
      assert.deepEqual(run.events.filter(event => event.type === 'usage'), [{ type: 'usage', usage: {
        inputTokens: 1000, outputTokens: 30, contextPercent: 12, cache: { inputTokens: 1000, readTokens: 700, writeTokens: 150 },
      } }]);
      assert.equal(run.events.at(-1)?.type, 'done');
    } finally { agent.dispose(); }
  });
}

test('Codex clears old cache counts when a later token report omits them', async () => {
  const fake = fakeCodex((method, _params, server) => {
    if (method === 'thread/start') return { thread: { id: 'CACHE' }, model: 'm' };
    if (method === 'model/list') return { data: [] };
    if (method === 'turn/start') {
      setImmediate(() => {
        for (const total of [{ inputTokens: 1000, outputTokens: 30, cachedInputTokens: 700 }, { inputTokens: 1200, outputTokens: 40 }])
          server.send({ method: 'thread/tokenUsage/updated', params: { threadId: 'CACHE', tokenUsage: { total } } });
        server.send({ method: 'turn/completed', params: { threadId: 'CACHE', turn: { id: 'U', status: 'completed' } } });
      });
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  const run = hooks();
  try {
    await agent.run({ text: 'OK', mode: 'ask', cwd: '/fixture' }, run.hooks, new AbortController().signal);
    const reports = run.events.filter(event => event.type === 'usage');
    assert.equal(reports[0]?.usage.cache?.readTokens, 700);
    assert.equal(reports[1]?.usage.cache, null);
  } finally { agent.dispose(); }
});

// ---- Claude -------------------------------------------------------------------------------

test('Claude tool calls get short labels relative to the workspace', () => {
  assert.deepEqual(describeClaudeTool('Read', { file_path: '/work/src/a.ts' }, '/work'), { title: 'Read', detail: 'src/a.ts' });
  assert.equal(describeClaudeTool('Bash', { command: 'npm test' }, '/work').detail, 'npm test');
  assert.equal(describeClaudeTool('mcp__github__create_issue', {}, '/work').title, 'Use github create_issue');
  assert.match(describeClaudeTool('Edit', { file_path: '/work/a', old_string: 'x', new_string: 'y' }, '/work').preview!, /- x\n\+ y/);
});

test('Claude streams text once, maps tools and results, resumes the session and routes approvals', async () => {
  let options: Record<string, unknown> = {};
  const messages = [
    { type: 'system', subtype: 'init', session_id: 'S1' },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'M1' } } },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking' } } },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'M1', content: [{ type: 'text', text: 'Looking' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'M1', content: [{ type: 'tool_use', id: 'T1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'T1', content: 'a.ts', is_error: false }] } },
    { type: 'assistant', parent_tool_use_id: 'T9', message: { id: 'SUB', content: [{ type: 'text', text: 'subagent noise' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 2400 },
  ];
  const sdk: ClaudeSdk = {
    async *query(input) {
      options = input.options as Record<string, unknown>;
      const decision = await (input.options.canUseTool!)('Bash', { command: 'ls' }, { signal: new AbortController().signal, suggestions: [{ type: 'addRules', rules: [], behavior: 'allow', destination: 'session' }], toolUseID: 'T1' } as never);
      assert.equal(decision?.behavior, 'allow');
      for (const message of messages) yield message as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const agent = new ClaudeAgent(() => '/bin/sh', () => 'opus', async () => sdk);
  const run = hooks([{ kind: 'permission', decision: 'always' }]);
  await agent.run({ text: 'list files', mode: 'auto', cwd: '/work', conversationId: 'S0' }, run.hooks, new AbortController().signal);
  assert.equal(options.resume, 'S0'); assert.equal(options.permissionMode, 'acceptEdits'); assert.equal(options.model, 'opus');
  assert.equal(options.pathToClaudeCodeExecutable, '/bin/sh');
  assert.deepEqual(run.asks[0], { kind: 'permission', title: 'Run ls', canAlways: true });
  const prompt = run.events[1];
  assert.ok(prompt?.type === 'prompt' && /^[0-9a-f-]{36}$/.test(prompt.id), 'the prompt id follows the session start');
  assert.deepEqual(run.events.filter(event => event.type !== 'prompt'), [
    { type: 'session', id: 'S1' },
    { type: 'text', id: 'M1:0', delta: 'Looking' },
    { type: 'tool', id: 'T1', title: 'Run', detail: 'ls', status: 'running' },
    { type: 'tool', id: 'T1', status: 'done', output: 'a.ts' },
    { type: 'worker', id: 'T9', label: 'Subagent', status: 'running' },
    { type: 'textDone', id: 'SUB:t0', text: 'subagent noise', workerId: 'T9' },
    { type: 'done', summary: '2s' },
  ]);
});

test('Claude questions and plans are answered from the view', async () => {
  const sdk: ClaudeSdk = {
    async *query(input) {
      const can = input.options.canUseTool!;
      const context = { signal: new AbortController().signal, toolUseID: 'x' } as never;
      const asked = await can('AskUserQuestion', { questions: [{ question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres' }], multiSelect: false }] }, context);
      assert.deepEqual(asked, { behavior: 'allow', updatedInput: { questions: [{ question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres' }], multiSelect: false }], answers: { 'Which DB?': 'Postgres' } } });
      const plan = await can('ExitPlanMode', { plan: '1. do it' }, context);
      assert.equal(plan?.behavior, 'deny');
      yield { type: 'result', subtype: 'success', is_error: false, result: '', duration_ms: 10 } as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks([{ kind: 'questions', answers: ['Postgres'] }, { kind: 'plan', approve: false }]);
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'q', mode: 'plan', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.equal(run.asks[1]?.kind, 'plan');
});

test('Claude errors explain how to recover', async () => {
  assert.match(friendlyClaudeError('Not logged in · Please run /login'), /run "claude", and log in/);
  const sdk: ClaudeSdk = {
    async *query() { yield { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', duration_ms: 1 } as unknown as SDKMessage; },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  await assert.rejects(new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'x', mode: 'ask', cwd: '/w' }, hooks().hooks, new AbortController().signal), /not logged in/);
});

test('usage limits are reported as UsageLimitReached, with the reset time when the CLI gives one', async () => {
  assert.ok(claudeFailure("You've hit your limit · resets 4am") instanceof UsageLimitReached);
  assert.ok(!(claudeFailure('Not logged in · Please run /login') instanceof UsageLimitReached));
  assert.ok(!(claudeFailure('socket hang up') instanceof UsageLimitReached));
  const sdk: ClaudeSdk = {
    async *query() {
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1234 } } as SDKMessage;
      yield { type: 'result', subtype: 'success', is_error: true, result: 'API Error', duration_ms: 1 } as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  const error = await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'x', mode: 'ask', cwd: '/w' }, run.hooks, new AbortController().signal).then(() => undefined, (failure: unknown) => failure);
  assert.ok(error instanceof UsageLimitReached);
  assert.equal(error.resetsAt, 1_234_000);
  assert.deepEqual(run.events[0], { type: 'usage', usage: { windows: [{ label: '5h', usedPercent: 100, resetsAt: 1234 }] } });
  assert.ok(codexFailure({ message: 'Stream ended', codexErrorInfo: 'usageLimitExceeded' }) instanceof UsageLimitReached);
  assert.ok(codexFailure(undefined, { message: 'x', codexErrorInfo: 'rateLimitExceeded' }) instanceof UsageLimitReached);
  assert.ok(codexFailure({ message: "You've hit your 5-hour limit · resets 4:10am" }) instanceof UsageLimitReached);
  assert.ok(!(codexFailure({ message: 'boom', codexErrorInfo: 'internalServerError' }) instanceof UsageLimitReached));
});

test('Claude history keeps what people wrote and read, without tool plumbing', async () => {
  const sdk: ClaudeSdk = {
    async *query() { /* unused */ },
    async listSessions() { return [{ sessionId: 'S', summary: 'Fix   login', lastModified: 5, cwd: '/w' }, { sessionId: 'O', summary: 'other', lastModified: 1, cwd: '/elsewhere' }] as never; },
    async getSessionMessages() {
      return [
        { type: 'user', parent_tool_use_id: null, message: { content: 'Fix login' } },
        { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use' }] } },
        { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', content: 'x' }] } },
        { type: 'user', parent_tool_use_id: null, message: { content: '<command-name>/clear</command-name>' } },
      ] as never;
    },
  };
  const agent = new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk);
  assert.deepEqual(await agent.list('/w'), [{ id: 'S', title: 'Fix login', updatedAt: 5 }]);
  assert.deepEqual(await agent.history('/w', 'S'), [{ role: 'user', text: 'Fix login' }, { role: 'assistant', text: 'Done.' }]);
});

test('Claude receives image blocks, multilingual voice instructions and reports actual quota percentages', async () => {
  const sdk: ClaudeSdk = {
    async *query(input) {
      assert.notEqual(typeof input.prompt, 'string');
      for await (const message of input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>) {
        assert.match(JSON.stringify(message.message.content), /Voice conversation/);
        assert.match(JSON.stringify(message.message.content), /\"type\":\"image\"/);
        assert.match(JSON.stringify(message.message.content), /iVBORw0KGgo=/);
        assert.equal(JSON.stringify(message.message.content).match(/"type":"image"/g)?.length, 2);
        assert.match(JSON.stringify(message.message.content), /second image context/);
        break;
      }
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.81, resetsAt: 1234 } } as SDKMessage;
      yield { type: 'result', subtype: 'success', is_error: false, result: 'مرحباً', duration_ms: 1 } as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'اشرح second image context', voice: true, images: [{ mimeType: 'image/png', base64: 'iVBORw0KGgo=' }, { mimeType: 'image/png', base64: 'iVBORw0KGgo=' }], mode: 'ask', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.deepEqual(run.events[0], { type: 'usage', usage: { windows: [{ label: '5h', usedPercent: 81, resetsAt: 1234 }] } });
});

test('Codex quota percentages use provider windows, without inventing unavailable values', () => {
  assert.deepEqual(codexUsage({ primary: { usedPercent: 43, windowDurationMins: 300, resetsAt: 1234 }, secondary: null }), { windows: [{ label: '5h', usedPercent: 43, resetsAt: 1234 }] });
  assert.deepEqual(codexUsage({ primary: { usedPercent: null } }), { windows: [] });
});

test('Codex sends pasted images as native image input and handles account-wide usage notifications', async () => {
  const fake = fakeCodex((method, params, server) => {
    if (method === 'thread/start') return { thread: { id: 'IMG' }, model: 'm' };
    if (method === 'model/list') return { data: [] };
    if (method === 'turn/start') {
      const input = params.input as { type: string; url?: string }[];
      assert.equal(input[1]?.type, 'image');
      assert.equal(input[1]?.url, 'data:image/png;base64,iVBORw0KGgo=');
      assert.equal(input[2]?.type, 'image');
      assert.equal(input[2]?.url, 'data:image/png;base64,iVBORw0KGgo=');
      setImmediate(() => {
        server.send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 19, windowDurationMins: 300 } } } });
        server.send({ method: 'turn/completed', params: { threadId: 'IMG', turn: { id: 'U', status: 'completed' } } });
      });
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const run = hooks();
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  await agent.run({ text: 'image', images: [{ mimeType: 'image/png', base64: 'iVBORw0KGgo=' }, { mimeType: 'image/png', base64: 'iVBORw0KGgo=' }], cwd: '/w', mode: 'ask' }, run.hooks, new AbortController().signal);
  assert.ok(run.events.some(event => event.type === 'usage' && event.usage.windows?.[0]?.usedPercent === 19));
  agent.dispose();
});

// ---- Codex --------------------------------------------------------------------------------

test('Codex items map to readable tool rows', () => {
  assert.equal(unwrapCommand('/bin/bash -lc "npm test"'), 'npm test');
  assert.equal(unwrapCommand('git status'), 'git status');
  assert.deepEqual(codexItemEvent('started', { type: 'commandExecution', id: 'c', command: '/bin/bash -lc "cat a.ts"', commandActions: [{ type: 'read', path: 'a.ts' }] }, '/w'), { type: 'tool', id: 'c', title: 'Read', detail: 'a.ts', status: 'running' });
  assert.equal((codexItemEvent('completed', { type: 'commandExecution', id: 'c', command: 'false', status: 'completed', exitCode: 1, aggregatedOutput: '' }, '/w') as { status: string }).status, 'error');
  assert.deepEqual(codexItemEvent('started', { type: 'fileChange', id: 'f', changes: [{ path: '/w/src/a.ts', diff: '' }] }, '/w'), { type: 'tool', id: 'f', title: 'Edit', detail: 'src/a.ts', status: 'running' });
  assert.equal(codexItemEvent('started', { type: 'agentMessage', id: 'm', text: '' }, '/w'), undefined);
  assert.match(friendlyCodexError('{"type":"error","status":400,"error":{"message":"The \'x\' model is not supported when using Codex with a ChatGPT account."}}'), /jarvis.codexModel/);
});

/** A scripted Codex app-server: replies to requests and lets the test push notifications. */
function fakeCodex(respond: (method: string, params: Record<string, unknown>, server: { send(message: unknown): void }) => unknown) {
  const stdout = new PassThrough(); const stderr = new PassThrough();
  const acknowledged = new Set<string>();
  const received: { method: string; params: Record<string, unknown>; id?: number; result?: unknown }[] = [];
  const server = { send: (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`) };
  let buffer = '';
  const stdin = new Writable({ write(chunk, _encoding, done) {
    buffer += chunk.toString();
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
      received.push(message);
      if (message.method && message.id !== undefined) {
        const result = respond(message.method, message.params ?? {}, server);
        setImmediate(() => { server.send(result && typeof result === 'object' && '$error' in result ? { id: message.id, error: result.$error } : { id: message.id, result }); acknowledged.add(message.method); });
      }
    }
    done();
  } });
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => true }) as unknown as ChildProcessWithoutNullStreams;
  return { child, received, server, acknowledged };
}

for (const outcome of ['success', 'failure', 'cancel'] as const) test(`repeated Codex enhancement releases every ephemeral server after ${outcome}`, async () => {
  let live = 0; let maximum = 0;
  let controller = new AbortController();
  const agent = new CodexAgent(() => process.execPath, () => '', () => {
    live++; maximum = Math.max(maximum, live);
    const fake = fakeCodex((method, _params, server) => {
      if (method === 'thread/start') return { thread: { id: 'E' }, model: 'm' };
      if (method === 'turn/start') {
        setImmediate(() => {
          if (outcome === 'cancel') { controller.abort(); return; }
          server.send({ method: 'item/completed', params: { threadId: 'E', item: { type: 'agentMessage', text: 'Better prompt' } } });
          server.send({ method: 'turn/completed', params: { threadId: 'E', turn: { status: outcome === 'failure' ? 'failed' : 'completed', error: { message: 'fixture failure' } } } });
        });
        return { turn: { id: 'U' } };
      }
      return {};
    });
    fake.child.kill = () => { live--; return true; };
    return fake.child;
  });
  try {
    for (let i = 0; i < 30; i++) {
      controller = new AbortController();
      const work = agent.complete({ cwd: '/fixture', instructions: 'Rewrite', prompt: 'hello', model: 'm' }, controller.signal);
      if (outcome === 'success') assert.equal(await work, 'Better prompt');
      else await assert.rejects(work, outcome === 'failure' ? /fixture failure/ : /cancel|abort/i);
      assert.equal(live, 0, 'finished enhancement must release its process');
    }
    assert.equal(maximum, 1);
  } finally { agent.dispose(); }
});

test('Codex retains only the selected chat session across repeated conversations in every permission mode', async () => {
  let live = 0; let sequence = 0;
  const agent = new CodexAgent(() => process.execPath, () => '', () => {
    live++; const id = `S${++sequence}`;
    const fake = fakeCodex((method, _params, server) => {
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id }, model: 'm' };
      if (method === 'turn/start') {
        setImmediate(() => server.send({ method: 'turn/completed', params: { threadId: id, turn: { status: 'completed' } } }));
        return { turn: { id: 'U' } };
      }
      return {};
    });
    fake.child.kill = () => { live--; return true; };
    return fake.child;
  });
  try {
    for (const mode of ['ask', 'auto', 'full', 'plan'] as const) for (let i = 0; i < 10; i++) {
      await agent.run({ text: 'fixture', cwd: '/fixture', mode, model: 'm' }, hooks().hooks, new AbortController().signal);
      assert.equal(live, 1);
    }
    assert.equal(sequence, 40);
  } finally { agent.dispose(); }
  assert.equal(live, 0);
});

test('Codex sign-in opens the provider link and waits for the matching completion', async () => {
  const fake = fakeCodex(method => method === 'account/login/start' ? { loginId: 'L1', authUrl: 'https://auth.openai.com/oauth/authorize?state=fixture' } : {});
  const agent = new CodexAgent(() => process.execPath, () => '', () => fake.child);
  const links: string[] = [];
  try {
    const login = agent.login({ signal: new AbortController().signal, link: url => {
      links.push(url); fake.server.send({ method: 'account/login/completed', params: { loginId: 'L1', success: true } });
    } });
    await login;
    assert.deepEqual(links, ['https://auth.openai.com/oauth/authorize?state=fixture']);
    assert.equal(fake.received.find(message => message.method === 'account/login/start')?.params.type, 'chatgpt');
  } finally { agent.dispose(); }
});

test('cancelling Codex sign-in cancels the provider login without clearing an account', async () => {
  const fake = fakeCodex(method => method === 'account/login/start' ? { loginId: 'L1', authUrl: 'https://auth.openai.com/oauth/authorize?state=fixture' } : {});
  const agent = new CodexAgent(() => process.execPath, () => '', () => fake.child);
  const controller = new AbortController();
  try {
    await assert.rejects(agent.login({ signal: controller.signal, link: () => controller.abort() }), /cancelled/);
    assert.ok(fake.received.some(message => message.method === 'account/login/cancel' && message.params.loginId === 'L1'));
    assert.ok(!fake.received.some(message => message.method === 'account/logout'));
  } finally { agent.dispose(); }
});

test('Codex starts a thread, streams a turn, asks for approval and falls back to an available model', async () => {
  const fake = fakeCodex((method, params, server) => {
    if (method === 'initialize') return {};
    if (method === 'model/list') return { data: [{ model: 'gpt-good', isDefault: true, hidden: false }] };
    if (method === 'thread/start') return { thread: { id: 'T1' }, model: 'gpt-stale' };
    if (method === 'turn/start') {
      setTimeout(() => {
        server.send({ method: 'turn/started', params: { threadId: 'T1', turn: { id: 'U1' } } });
        server.send({ method: 'item/started', params: { threadId: 'T1', item: { type: 'commandExecution', id: 'c1', command: '/bin/bash -lc "touch x"', commandActions: [] } } });
        server.send({ method: 'item/commandExecution/requestApproval', id: 99, params: { threadId: 'T1', itemId: 'c1', command: '/bin/bash -lc "touch x"' } });
      }, 5);
      return { turn: { id: 'U1' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  const run = hooks([{ kind: 'permission', decision: 'always' }]);
  const done = agent.run({ text: 'make x', mode: 'plan', cwd: '/w' }, run.hooks, new AbortController().signal);
  // Finish the turn once Codex received our approval.
  const wait = setInterval(() => {
    if (!fake.received.some(message => message.id === 99)) return;
    clearInterval(wait);
    fake.server.send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'T1', itemId: 'r1', delta: '**Plan**', summaryIndex: 0 } });
    fake.server.send({ method: 'item/reasoning/summaryPartAdded', params: { threadId: 'T1', itemId: 'r1', summaryIndex: 1 } });
    fake.server.send({ method: 'item/reasoning/textDelta', params: { threadId: 'T1', itemId: 'r1', delta: 'raw', contentIndex: 0 } });
    fake.server.send({ method: 'item/agentMessage/delta', params: { threadId: 'T1', itemId: 'm1', delta: 'Made x' } });
    fake.server.send({ method: 'item/completed', params: { threadId: 'T1', item: { type: 'agentMessage', id: 'm1', text: 'Made x' } } });
    fake.server.send({ method: 'turn/completed', params: { threadId: 'T1', turn: { id: 'U1', status: 'completed' } } });
  }, 5);
  await done;
  const turn = fake.received.find(message => message.method === 'turn/start')!;
  assert.equal(turn.params.model, 'gpt-good');
  assert.equal(turn.params.approvalPolicy, 'never');
  assert.equal(turn.params.summary, 'auto', 'reasoning items arrive empty unless a summary is requested');
  assert.deepEqual(run.events.filter(event => event.type === 'thinking').map(event => event.type === 'thinking' && [event.id, event.delta]), [['r1:thinking', '**Plan**'], ['r1:thinking', '\n\n'], ['r1:thinking', 'raw']]);
  assert.equal((turn.params.input as { text: string }[])[0]!.text, `${PLAN_PREFIX}make x`);
  assert.deepEqual(fake.received.find(message => message.id === 99)?.result, { decision: 'acceptForSession' });
  assert.deepEqual(run.asks[0], { kind: 'permission', title: 'Run touch x', canAlways: true });
  assert.deepEqual(run.events.map(event => event.type), ['session', 'tool', 'thinking', 'thinking', 'thinking', 'text', 'textDone', 'done']);
});

test('Codex resumes an existing thread once and reports failed turns clearly', async () => {
  const fake = fakeCodex((method, _params, server) => {
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/resume') return { thread: { id: 'OLD' }, model: 'm' };
    if (method === 'turn/start') {
      setTimeout(() => server.send({ method: 'turn/completed', params: { threadId: 'OLD', turn: { id: 'U', status: 'failed', error: { message: 'Not logged in' } } } }), 5);
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  await assert.rejects(agent.run({ text: 'hi', mode: 'ask', cwd: '/w', conversationId: 'OLD' }, hooks().hooks, new AbortController().signal), /codex login/);
  await assert.rejects(agent.run({ text: 'again', mode: 'ask', cwd: '/w', conversationId: 'OLD' }, hooks().hooks, new AbortController().signal), /codex login/);
  assert.equal(fake.received.filter(message => message.method === 'thread/resume').length, 1);
  const turn = fake.received.find(message => message.method === 'turn/start')!;
  assert.equal(turn.params.approvalPolicy, 'untrusted');
  assert.equal(turn.params.model, undefined);
});

// ---- Full access and prompt completions --------------------------------------------------

test('Claude full access approves tools without asking but still routes questions to the user', async () => {
  let options: Record<string, unknown> = {};
  const sdk: ClaudeSdk = {
    async *query(input) {
      options = input.options as Record<string, unknown>;
      const signal = new AbortController().signal;
      assert.equal((await input.options.canUseTool!('Bash', { command: 'rm -rf build' }, { signal, toolUseID: 'T' } as never))?.behavior, 'allow');
      const question = await input.options.canUseTool!('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }], multiSelect: false }] }, { signal, toolUseID: 'Q' } as never);
      assert.deepEqual((question as unknown as { updatedInput: { answers: unknown } }).updatedInput.answers, { 'Which?': 'A' });
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 125_000 } as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks([{ kind: 'questions', answers: ['A'] }]);
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'clean', mode: 'full', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.equal(options.permissionMode, 'acceptEdits');
  assert.deepEqual(run.asks.map(ask => ask.kind), ['questions']);
  assert.deepEqual(run.events.at(-1), { type: 'done', summary: '2m 5s' });
});

test('Claude completions are tool-less, unsaved and return the reply', async () => {
  let options: Record<string, unknown> = {};
  const sdk: ClaudeSdk = {
    async *query(input) {
      options = input.options as Record<string, unknown>;
      const messages = [];
      for await (const message of input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>) messages.push(message);
      assert.deepEqual(messages[0]?.message.content, [{ type: 'text', text: 'p' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'first' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'second' } }]);
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Better prompt', duration_ms: 1 } as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const reply = await new ClaudeAgent(() => '/bin/sh', () => 'opus', async () => sdk).complete({ instructions: 'Rewrite', prompt: 'p', cwd: '/w', model: 'sonnet', images: [{ mimeType: 'image/png', base64: 'first' }, { mimeType: 'image/png', base64: 'second' }] }, new AbortController().signal);
  assert.equal(reply, 'Better prompt');
  assert.deepEqual([options.tools, options.persistSession, options.maxTurns, options.model, options.systemPrompt, options.settingSources], [[], false, 1, 'sonnet', 'Rewrite', []]);
});

test('Codex full access never asks, and completions use an ephemeral low-effort thread', async () => {
  const fake = fakeCodex((method, params, server) => {
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/start') return { thread: { id: params.ephemeral ? 'E' : 'T' }, model: 'm' };
    if (method === 'turn/start') {
      const thread = String(params.threadId);
      setTimeout(() => {
        server.send({ method: 'item/completed', params: { threadId: thread, item: { type: 'agentMessage', id: 'm', text: 'Better prompt' } } });
        server.send({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'U', status: 'completed' } } });
      }, 5);
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  assert.equal(await agent.complete({ instructions: 'Rewrite', prompt: 'p', cwd: '/w', images: [{ mimeType: 'image/png', base64: 'first' }, { mimeType: 'image/png', base64: 'second' }] }, new AbortController().signal), 'Better prompt');
  await agent.run({ text: 'go', mode: 'full', cwd: '/w' }, hooks().hooks, new AbortController().signal);
  const [completion, turn] = fake.received.filter(message => message.method === 'turn/start');
  const threads = fake.received.filter(message => message.method === 'thread/start');
  assert.deepEqual(completion!.params.input, [{ type: 'text', text: 'p', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,first' }, { type: 'image', url: 'data:image/png;base64,second' }]);
  assert.deepEqual([threads[0]!.params.ephemeral, threads[0]!.params.developerInstructions, completion!.params.effort], [true, 'Rewrite', 'low']);
  assert.deepEqual([turn!.params.approvalPolicy, turn!.params.sandboxPolicy], ['never', { type: 'dangerFullAccess' }]);
});

test('Claude plan usage keeps the windows that apply, with short labels', () => {
  const usage = claudeUsage({ five_hour: { utilization: 33, resets_at: '2026-10-30T19:30:00Z' }, seven_day: { utilization: 43, resets_at: null }, seven_day_opus: null, extra_usage: { utilization: null } } as never);
  assert.deepEqual(usage.windows, [{ label: '5h', usedPercent: 33, resetsAt: Date.parse('2026-10-30T19:30:00Z') / 1000 }, { label: '7d', usedPercent: 43 }]);
});

test('commands drop the workspace path', () => {
  assert.equal(tidyCommand('cd /work && npm test', '/work'), 'npm test');
  assert.equal(tidyCommand('cd /work/apps/vscode/src && wc -l /work/a.ts', '/work'), 'cd apps/vscode/src && wc -l a.ts');
  assert.equal(tidyCommand('ls', ''), 'ls');
});


test('Codex reasoning shows its summary, and its own reasoning when shared, separately from the answer', () => {
  assert.deepEqual(codexItemEvent('started', { type: 'reasoning', id: 'r' }, '/w'), { type: 'thinking', id: 'r:thinking', delta: '' });
  assert.deepEqual(codexItemEvent('completed', { type: 'reasoning', id: 'r', summary: ['Check inputs.', 'Check tests.'] }, '/w'), { type: 'thinkingDone', id: 'r:thinking', text: 'Check inputs.\n\nCheck tests.' });
  // The model's own reasoning, when it shares it, is shown under the summary, or alone.
  assert.deepEqual(codexItemEvent('completed', { type: 'reasoning', id: 'r', summary: ['Check inputs.'], content: ['Raw step one.', ' '] }, '/w'), { type: 'thinkingDone', id: 'r:thinking', text: 'Check inputs.\n\n**Full reasoning**\n\nRaw step one.' });
  assert.deepEqual(codexItemEvent('completed', { type: 'reasoning', id: 'r', summary: [], content: ['Raw only.'] }, '/w'), { type: 'thinkingDone', id: 'r:thinking', text: 'Raw only.' });
});

test('Claude thinking deltas are emitted once and non-streamed thinking has a fallback', async () => {
  const sdk: ClaudeSdk = {
    async *query() {
      for (const message of [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'M' } } },
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Inspect tests.' } } },
        { type: 'assistant', parent_tool_use_id: null, message: { id: 'M', content: [{ type: 'thinking', thinking: 'Inspect tests.' }, { type: 'text', text: 'Fixed.' }] } },
        { type: 'assistant', parent_tool_use_id: null, message: { id: 'N', content: [{ type: 'thinking', thinking: 'Fallback.' }] } },
        { type: 'result', subtype: 'success', is_error: false, result: '', duration_ms: 1 },
      ]) yield message as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'go', mode: 'ask', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.deepEqual(run.events.filter(event => event.type === 'thinking' || event.type === 'thinkingDone'), [
    { type: 'thinking', id: 'M:0:thinking', delta: '' },
    { type: 'thinking', id: 'M:0:thinking', delta: 'Inspect tests.' },
    { type: 'thinkingDone', id: 'N:0:thinking', text: 'Fallback.' },
  ]);
});

test('Claude discovers installed skills and model capabilities without sending a model prompt', async () => {
  let seen: Record<string, unknown> = {};
  const sdk: ClaudeSdk = {
    query(input) {
      seen = input.options as Record<string, unknown>;
      assert.notEqual(typeof input.prompt, 'string');
      return Object.assign((async function* () {})(), {
        async supportedCommands() { return [{ name: 'fixture-skill', description: 'Installed skill', argumentHint: '' }, { name: 'config', description: 'UI command', argumentHint: '', builtin: true }]; },
        async supportedModels() { return [{ value: 'sonnet', displayName: 'Sonnet', description: '', supportsEffort: true, supportedEffortLevels: ['low' as const, 'high' as const] }]; },
      });
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const catalog = await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).catalog('/fixture');
  assert.deepEqual(catalog.skills.map(skill => skill.name), ['fixture-skill']);
  assert.deepEqual(catalog.models[0]?.efforts, ['low', 'high']);
  assert.equal(seen.persistSession, false);
  assert.deepEqual(seen.settingSources, ['user', 'project', 'local']);
});
test('Claude forwards the per-turn model and supported effort rather than later setting changes', async () => {
  const sdk: ClaudeSdk = {
    async *query(input) {
      assert.equal(input.options.model, 'sonnet'); assert.equal(input.options.effort, 'high');
      yield { type: 'result', subtype: 'success', is_error: false, result: '', duration_ms: 1 } as SDKMessage;
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  await new ClaudeAgent(() => '/bin/sh', () => 'later-model', async () => sdk).run({ text: '/fixture-skill fix it', model: 'sonnet', effort: 'high', cwd: '/fixture', mode: 'ask' }, hooks().hooks, new AbortController().signal);
});
test('Codex discovers enabled native skills, provider IDs and model-supported efforts without exposing provider secrets', async () => {
  const fake = fakeCodex(method => {
    if (method === 'skills/list') return { data: [{ skills: [{ name: 'fixture', path: '/fixture/SKILL.md', description: 'Fixture', enabled: true }, { name: 'off', path: '/off', enabled: false }] }] };
    if (method === 'model/list') return { data: [{ model: 'fixture-model', displayName: 'Fixture', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
    if (method === 'config/read') return { config: { model_provider: 'proxy', model_providers: { proxy: { name: 'Gateway', env_key: 'PRIVATE_KEY', bearer_token: 'secret' } } } };
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  const catalog = await agent.catalog('/fixture');
  assert.equal(catalog.skills.length, 1); assert.equal(catalog.skills[0]?.path, '/fixture/SKILL.md');
  assert.deepEqual(catalog.models[0]?.efforts, ['high']);
  assert.deepEqual(catalog.providers, [{ id: 'proxy', label: 'Gateway' }]);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_KEY|secret/);
  agent.dispose();
});
test('Codex forwards explicit provider, custom model, effort and native skill input, and resumes after model changes', async () => {
  const fake = fakeCodex((method, params, server) => {
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'CHOICE' }, model: params.model || 'native' };
    if (method === 'turn/start') {
      setImmediate(() => server.send({ method: 'turn/completed', params: { threadId: 'CHOICE', turn: { id: 'U', status: 'completed' } } }));
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => 'later-setting', () => fake.child);
  await agent.run({ text: '/fixture inspect', model: 'sonnet-on-proxy', provider: 'proxy', effort: 'high', cwd: '/fixture', mode: 'ask',
    skills: [{ id: 'skill', name: 'fixture', description: '', path: '/fixture/SKILL.md' }] }, hooks().hooks, new AbortController().signal);
  const start = fake.received.find(message => message.method === 'thread/start')!;
  assert.equal(start.params.modelProvider, 'proxy'); assert.equal(start.params.model, 'sonnet-on-proxy');
  const turn = fake.received.find(message => message.method === 'turn/start')!;
  assert.equal(turn.params.model, 'sonnet-on-proxy'); assert.equal(turn.params.effort, 'high');
  assert.ok(Array.isArray(turn.params.input));
  assert.ok(turn.params.input.some(item => item.type === 'skill' && item.path === '/fixture/SKILL.md'));
  await agent.run({ text: 'continue', model: 'other-model', provider: 'proxy', cwd: '/fixture', mode: 'ask', conversationId: 'CHOICE' }, hooks().hooks, new AbortController().signal);
  assert.equal(fake.received.filter(message => message.method === 'initialize').length, 2, 'changing model replaces the old session worker');
  assert.equal(fake.received.find(message => message.method === 'thread/resume')?.params.model, 'other-model');
  agent.dispose();
});

test('Codex enhancement uses an explicit gateway model without inheriting the execution model or guessing effort', async () => {
  const fake = fakeCodex((method, params, server) => {
    if (method === 'thread/start') return { thread: { id: 'ENHANCE' }, model: params.model };
    if (method === 'turn/start') {
      setImmediate(() => {
        server.send({ method: 'item/completed', params: { threadId: 'ENHANCE', item: { type: 'agentMessage', id: 'm', text: 'Improved prompt' } } });
        server.send({ method: 'turn/completed', params: { threadId: 'ENHANCE', turn: { id: 'U', status: 'completed' } } });
      });
      return { turn: { id: 'U' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => 'execution-model', () => fake.child);
  assert.equal(await agent.complete({ cwd: '/fixture', instructions: 'Enhance', prompt: 'request', model: 'sonnet-on-gateway', provider: 'proxy' }, new AbortController().signal), 'Improved prompt');
  const thread = fake.received.find(item => item.method === 'thread/start')!;
  const turn = fake.received.find(item => item.method === 'turn/start')!;
  assert.equal(thread.params.modelProvider, 'proxy'); assert.equal(thread.params.ephemeral, true);
  assert.equal(turn.params.model, 'sonnet-on-gateway'); assert.equal(turn.params.effort, undefined);
  agent.dispose();
});

test('separate Codex adapters isolate identical session IDs, streaming and interrupts', async () => {
  const make = () => fakeCodex(method => {
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/start') return { thread: { id: 'SAME' }, model: 'm' };
    if (method === 'turn/start') return { turn: { id: 'TURN' } };
    return {};
  });
  const servers = [make(), make()];
  const agents = servers.map(server => new CodexAgent(() => '/bin/sh', () => '', () => server.child));
  const aborts = [new AbortController(), new AbortController()]; const outputs = [hooks(), hooks()];
  const runs = agents.map((agent, index) => agent.run({ text: `chat ${index}`, mode: 'ask', cwd: '/w' }, outputs[index]!.hooks, aborts[index]!.signal));
  // This tests interruption of streaming turns. Cancellation before the start acknowledgement tears down the RPC instead.
  for (let i = 0; i < 100 && !servers.every(server => server.acknowledged.has('turn/start')); i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(servers.every(server => server.acknowledged.has('turn/start')));
  servers[0]!.server.send({ method: 'item/agentMessage/delta', params: { threadId: 'SAME', itemId: 'reply', delta: 'A only' } });
  servers[1]!.server.send({ method: 'item/agentMessage/delta', params: { threadId: 'SAME', itemId: 'reply', delta: 'B only' } });
  assert.ok(outputs[0]!.events.some(event => event.type === 'text' && event.delta === 'A only'));
  assert.ok(!outputs[1]!.events.some(event => event.type === 'text' && event.delta === 'A only'));
  aborts[0]!.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(servers[0]!.received.some(message => message.method === 'turn/interrupt'));
  assert.ok(!servers[1]!.received.some(message => message.method === 'turn/interrupt'));
  for (const server of servers) server.server.send({ method: 'turn/completed', params: { threadId: 'SAME', turn: { id: 'TURN', status: 'completed' } } });
  await Promise.all(runs); agents.forEach(agent => agent.dispose());
});

test('closing a Codex chat during process launch kills the late process and prevents restart', async () => {
  const fake = fakeCodex(() => ({})); let killed = 0;
  fake.child.kill = () => { killed++; return true; };
  let release!: () => void;
  const launch = new Promise<import('node:child_process').ChildProcessWithoutNullStreams>(resolve => { release = () => resolve(fake.child); });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => launch);
  const starting = agent.connection();
  agent.dispose(); release();
  await assert.rejects(starting, /closed/);
  assert.equal(killed, 1);
  await assert.rejects(agent.connection(), /closed/);
});

test('Codex Send now uses turn/steer with a turn precondition, images and skills without changing run overrides', async () => {
  const fake = fakeCodex(method => {
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/start') return { thread: { id: 'STEER' }, model: 'm' };
    if (method === 'turn/start') return { turn: { id: 'ACTIVE' } };
    if (method === 'turn/steer') return { turnId: 'ACTIVE' };
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child); const output = hooks();
  const running = agent.run({ text: 'original task', mode: 'plan', cwd: '/work' }, output.hooks, new AbortController().signal);
  for (let i = 0; i < 100 && !fake.received.some(message => message.method === 'turn/start'); i++) await new Promise(resolve => setTimeout(resolve, 1));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await agent.steer({ text: 'new update', mode: 'full', cwd: '/elsewhere', model: 'different', effort: 'high',
    images: [{ mimeType: 'image/png', base64: 'image' }], skills: [{ id: 'skill', name: 'debug', description: '', path: '/w/SKILL.md' }] }), 'sent');
  const message = fake.received.find(message => message.method === 'turn/steer')!;
  assert.equal(message.params.threadId, 'STEER'); assert.equal(message.params.expectedTurnId, 'ACTIVE');
  assert.deepEqual(Object.keys(message.params).sort(), ['expectedTurnId', 'input', 'threadId']);
  assert.deepEqual(message.params.input, [{ type: 'text', text: PLAN_PREFIX + 'new update', text_elements: [] },
    { type: 'skill', name: 'debug', path: '/w/SKILL.md' }, { type: 'image', url: 'data:image/png;base64,image' }]);
  assert.equal(fake.received.filter(message => message.method === 'turn/start').length, 1);
  fake.server.send({ method: 'item/agentMessage/delta', params: { threadId: 'STEER', itemId: 'answer', delta: 'Continuing with the update' } });
  fake.server.send({ method: 'turn/completed', params: { threadId: 'STEER', turn: { id: 'ACTIVE', status: 'completed' } } });
  await running; assert.ok(output.events.some(event => event.type === 'text' && /update/.test(event.delta)));
  assert.equal(await agent.steer({ text: 'too late', cwd: '/w', mode: 'ask' }), 'idle'); agent.dispose();
});

for (const [code, message, expected] of [[-32601, 'Method not found', 'unavailable'], [-32600, 'No active turn', 'idle'], [-32000, 'Image rejected', 'error']] as const) {
  test(`Codex Send now handles ${message} without silently starting a new turn`, async () => {
    const fake = fakeCodex(method => {
      if (method === 'model/list') return { data: [] };
      if (method === 'thread/start') return { thread: { id: 'S' }, model: 'm' };
      if (method === 'turn/start') return { turn: { id: 'T' } };
      if (method === 'turn/steer') return { $error: { code, message } };
      return {};
    });
    const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
    const running = agent.run({ text: 'initial', cwd: '/w', mode: 'ask' }, hooks().hooks, new AbortController().signal);
    for (let i = 0; i < 100 && !fake.received.some(message => message.method === 'turn/start'); i++) await new Promise(resolve => setTimeout(resolve, 1));
    await new Promise(resolve => setImmediate(resolve));
    const forcing = agent.steer({ text: 'update', cwd: '/w', mode: 'ask' });
    if (expected === 'error') await assert.rejects(forcing, /Image rejected/); else assert.equal(await forcing, expected);
    assert.equal(fake.received.filter(message => message.method === 'turn/start').length, 1);
    fake.server.send({ method: 'turn/completed', params: { threadId: 'S', turn: { id: 'T', status: 'completed' } } });
    await running; agent.dispose();
  });
}

test('Claude Send now interrupts streaming input, waits for cleanup and resumes the same session', async () => {
  let release!: () => void; let cleaned = false; let calls = 0; let interruptions = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sdk: ClaudeSdk = {
    query(input) {
      const index = calls++;
      const messages = (async function* () {
        assert.notEqual(typeof input.prompt, 'string', 'streaming input enables SDK control requests');
        const incoming = [];
        for await (const item of input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>) { incoming.push(item); break; }
        if (index === 0) {
          try {
            yield { type: 'system', subtype: 'init', session_id: 'CLAUDE-SESSION' } as SDKMessage;
            yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'done-work', content: [{ type: 'text', text: 'Already inspected the files.' }] } } as SDKMessage;
            await gate;
            yield { type: 'result', subtype: 'success', is_error: true, result: 'Interrupted by user', duration_ms: 1 } as SDKMessage;
          } finally { cleaned = true; }
        } else {
          assert.ok(cleaned, 'the old process finished cleanup before continuation');
          assert.equal(input.options.resume, 'CLAUDE-SESSION');
          assert.match(JSON.stringify(incoming), /image/);
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Updated', duration_ms: 1 } as SDKMessage;
        }
      })();
      return Object.assign(messages, { async interrupt() { interruptions++; release(); } });
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const agent = new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk); const output = hooks();
  const running = agent.run({ text: 'original', cwd: '/w', mode: 'ask' }, output.hooks, new AbortController().signal);
  for (let i = 0; i < 100 && !output.events.some(event => event.type === 'session'); i++) await new Promise(resolve => setTimeout(resolve, 1));
  const update = { text: 'update', cwd: '/w', mode: 'ask' as const, images: [{ mimeType: 'image/png' as const, base64: 'image' }] };
  assert.equal(await agent.steer(update), 'resume'); await running;
  assert.equal(interruptions, 1); assert.ok(cleaned);
  assert.ok(output.events.some(event => event.type === 'textDone' && /Already inspected/.test(event.text)));
  assert.ok(!output.events.some(event => event.type === 'done'), 'interrupted work is not presented as finished');
  await agent.run({ ...update, conversationId: 'CLAUDE-SESSION' }, hooks().hooks, new AbortController().signal);
  assert.equal(await agent.steer(update), 'idle');
});

/** Fails instead of hanging when a turn never settles. */
function settles<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle`)), 2000); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
/** A CLI process that a background task (a Monitor, a background shell) keeps alive after its turn, until it is closed. */
function lingeringClaude(after: SDKMessage[]) {
  const state = { queries: 0, closed: 0, interrupts: 0, exited: false, env: [] as (Record<string, string | undefined> | undefined)[] };
  const sdk: ClaudeSdk = {
    query(input) {
      const index = state.queries++;
      state.env.push(input.options.env);
      let close!: () => void;
      const closing = new Promise<void>(resolve => { close = resolve; });
      const messages = (async function* () {
        for await (const _ of input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>) break; // One request.
        if (index > 0) {
          assert.ok(state.exited, 'the lingering process is closed before the session is resumed');
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Continued', duration_ms: 1 } as SDKMessage;
          return;
        }
        try {
          yield { type: 'system', subtype: 'init', session_id: 'LINGER' } as SDKMessage;
          yield { type: 'system', subtype: 'session_state_changed', state: 'running' } as SDKMessage;
          yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'reply', content: [{ type: 'text', text: 'Monitor is running.' }] } } as SDKMessage;
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Monitor is running.', duration_ms: 9000 } as SDKMessage;
          for (const message of after) yield message;
          await closing;
        } finally { state.exited = true; }
      })();
      return Object.assign(messages, { async interrupt() { state.interrupts++; }, close() { state.closed++; close(); } });
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  return { sdk, state };
}

test('Claude ends the turn when the CLI reports idle, although a background task keeps its process running', async () => {
  // The CLI goes idle, then the background task wakes it for a turn of its own that Jarvis can no longer serve.
  const { sdk, state } = lingeringClaude([
    { type: 'system', subtype: 'session_state_changed', state: 'idle' } as SDKMessage,
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'late', content: [{ type: 'text', text: 'Monitor event: still copying.' }] } } as SDKMessage,
  ]);
  const agent = new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk); const output = hooks();
  await settles(agent.run({ text: 'compress the drive', cwd: '/w', mode: 'full' }, output.hooks, new AbortController().signal), 'the turn');
  assert.equal(state.env[0]?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1', 'session state reaches Jarvis, not only the SDK');
  assert.equal(output.events.filter(event => event.type === 'done').length, 1);
  assert.ok(!output.events.some(event => event.type === 'textDone' && /Monitor event/.test(event.text)), 'nothing after the end of the turn is shown');
  assert.equal(await agent.steer({ text: 'Continue', cwd: '/w', mode: 'full' }), 'idle', 'Send now has no turn to wait for');
  assert.equal(state.closed, 0, 'background work is not stopped until the session is needed again');
  await settles(agent.run({ text: 'Continue', cwd: '/w', mode: 'full', conversationId: 'LINGER' }, hooks().hooks, new AbortController().signal), 'the next turn');
  assert.equal(state.closed, 1); assert.equal(state.interrupts, 0);
});

test('Claude Send now ends a replied turn that only background work keeps open, without interrupting', async () => {
  // No idle after the result: the CLI keeps the turn open while a background task runs.
  const { sdk, state } = lingeringClaude([]);
  const agent = new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk); const output = hooks();
  const running = agent.run({ text: 'compress the drive', cwd: '/w', mode: 'full' }, output.hooks, new AbortController().signal);
  for (let i = 0; i < 100 && !output.events.some(event => event.type === 'done'); i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(await settles(agent.steer({ text: 'Continue', cwd: '/w', mode: 'full' }), 'Send now'), 'idle');
  await settles(running, 'the turn');
  assert.equal(state.interrupts, 0, 'a finished reply has nothing to interrupt');
  await settles(agent.run({ text: 'Continue', cwd: '/w', mode: 'full', conversationId: 'LINGER' }, hooks().hooks, new AbortController().signal), 'the next turn');
  assert.equal(state.closed, 1);
  agent.dispose();
});

test('Claude blocks delegation even in full access and keeps nested workers and interleaved streams separate', async () => {
  const messages = [
    { type: 'assistant', message: { id: 'main', content: [{ type: 'tool_use', id: 'w1', name: 'Agent', input: { description: 'Review', prompt: 'Review the patch' } }] } },
    { type: 'stream_event', parent_tool_use_id: 'w1', event: { type: 'message_start', message: { id: 'worker-message' } } },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'main-message' } } },
    { type: 'stream_event', parent_tool_use_id: 'w1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Worker reply' } } },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Main reply' } } },
    { type: 'assistant', parent_tool_use_id: 'w1', message: { id: 'nested', content: [{ type: 'tool_use', id: 'w2', name: 'Task', input: { description: 'Test', run_in_background: true } }] } },
    { type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'task2', tool_use_id: 'w2', description: 'Test', is_backgrounded: true },
    { type: 'user', parent_tool_use_id: 'w1', message: { content: [{ type: 'tool_result', tool_use_id: 'w2', content: 'Started in background' }] } },
    { type: 'system', subtype: 'task_notification', task_id: 'task2', status: 'failed', summary: 'Test failed' },
    { type: 'result', subtype: 'success', is_error: false, result: 'OK', duration_ms: 1 },
  ];
  const sdk: ClaudeSdk = {
    async *query(input) {
      assert.deepEqual(input.options.disallowedTools, ['Agent', 'Task']);
      assert.equal(input.options.forwardSubagentText, true);
      const decision = await input.options.canUseTool!('Agent', {}, { signal: new AbortController().signal } as never);
      assert.equal(decision?.behavior, 'deny');
      for (const message of messages) yield message as unknown as SDKMessage;
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'Fix', mode: 'full', cwd: '/work', subagents: 'off' }, run.hooks, new AbortController().signal);
  assert.ok(run.events.some(event => event.type === 'text' && event.id === 'worker-message:0' && event.workerId === 'w1' && event.delta === 'Worker reply'));
  assert.ok(run.events.some(event => event.type === 'text' && event.id === 'main-message:0' && !event.workerId));
  const nested = run.events.filter((event): event is Extract<AgentEvent, { type: 'worker' }> => event.type === 'worker' && event.id === 'w2');
  assert.equal(nested.at(-1)?.parentId, 'w1');
  assert.equal(nested.at(-1)?.status, 'error');
  assert.equal(nested.filter(event => event.status === 'done').length, 0, 'background launch is not completion');
});

test('Codex controls delegation on resume and routes only known child threads, including nested workers', async () => {
  const settings: unknown[] = [];
  const fake = fakeCodex((method, params, server) => {
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/resume') { settings.push(params.config); return { thread: { id: 'main' }, model: 'm' }; }
    if (method === 'turn/start') {
      setImmediate(() => {
        server.send({ method: 'thread/started', params: { thread: { id: 'child', parentThreadId: 'main', agentNickname: 'Reviewer' } } });
        server.send({ method: 'thread/started', params: { thread: { id: 'nested', parentThreadId: 'child', agentNickname: 'Tester' } } });
        for (const threadId of ['other', 'child', 'nested', 'main']) server.send({ method: 'item/completed', params: { threadId, item: { id: 'same-id', type: 'agentMessage', text: threadId } } });
        server.send({ method: 'turn/completed', params: { threadId: 'child', turn: { status: 'completed' } } });
        server.send({ method: 'turn/completed', params: { threadId: 'main', turn: { id: 't', status: 'completed' } } });
      });
      return { turn: { id: 't' } };
    }
    return {};
  });
  const agent = new CodexAgent(() => '/bin/sh', () => '', () => fake.child);
  try {
    for (const subagents of ['off', 'auto'] as const) {
      const run = hooks();
      await agent.run({ text: 'Fix', mode: 'full', cwd: '/work', conversationId: 'main', subagents }, run.hooks, new AbortController().signal);
      assert.deepEqual(run.events.filter(event => event.type === 'textDone').map(event => [event.text, event.workerId]), [['child', 'child'], ['nested', 'nested'], ['main', undefined]]);
      assert.ok(run.events.some(event => event.type === 'worker' && event.id === 'nested' && event.parentId === 'child'));
      assert.equal(run.events.filter(event => event.type === 'done').length, 1);
    }
    assert.deepEqual(settings, [{ 'features.multi_agent': false }, { 'features.multi_agent': true }]);
  } finally { agent.dispose(); }
});

test('older Claude CLIs fall back to status/results without repeating a started session', async () => {
  let attempts = 0;
  const sdk: ClaudeSdk = {
    async *query(input) {
      attempts++;
      if (attempts === 1) {
        assert.equal(input.options.forwardSubagentText, true);
        throw new Error("unknown option '--forward-subagent-text'");
      }
      assert.equal(input.options.forwardSubagentText, undefined);
      yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', duration_ms: 1 } as SDKMessage;
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'Fix', mode: 'ask', cwd: '/work' }, run.hooks, new AbortController().signal);
  assert.equal(attempts, 2);
  assert.equal(run.events.filter(event => event.type === 'done').length, 1);
  assert.ok(run.events.some(event => event.type === 'status' && /version/.test(event.text)));
});

test('Codex MCP elicitation reaches the questions UI and returns structured answers to the native server',async()=>{
  const fake=fakeCodex((method,_params,server)=>{
    if(method==='thread/start')return{thread:{id:'MCP'},model:'m'};
    if(method==='model/list')return{data:[]};
    if(method==='turn/start'){
      setTimeout(()=>server.send({method:'mcpServer/elicitation/request',id:901,params:{threadId:'MCP',turnId:'U',serverName:'docs',mode:'form',message:'Choose city',requestedSchema:{type:'object',required:['city'],properties:{city:{type:'string'}}}}}),5);
      return{turn:{id:'U'}};
    }
    return{};
  });
  const agent=new CodexAgent(()=>process.execPath,()=>'',()=>fake.child);
  const output=hooks([{kind:'questions',answers:['Cairo']}]);const abort=new AbortController();
  const run=agent.run({text:'Use the tool',mode:'ask',cwd:'/fixture'},output.hooks,abort.signal);
  try{
    for(let i=0;!fake.received.some(message=>message.id===901)&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(fake.received.find(message=>message.id===901)?.result,{action:'accept',content:{city:'Cairo'},_meta:null});
    assert.equal(output.asks[0]?.kind,'questions');
    fake.server.send({method:'turn/completed',params:{threadId:'MCP',turn:{id:'U',status:'completed'}}});await run;
  }finally{abort.abort();agent.dispose();await run.catch(()=>{});}
});

test('Claude inline-style completions disable tools, settings and persistent sessions', async () => {
  const sdk: ClaudeSdk = {
    async *query(input) {
      assert.deepEqual(input.options.tools, []);
      assert.deepEqual(input.options.settingSources, []);
      assert.equal(input.options.persistSession, false);
      assert.equal(input.options.maxTurns, 1);
      assert.equal(input.options.model, 'explicit-model');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'return value;', duration_ms: 1 } as unknown as SDKMessage;
    },
    async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const agent = new ClaudeAgent(() => process.execPath, () => '', async () => sdk);
  try {
    assert.equal(await agent.complete({ instructions: 'Insert only', prompt: 'context', cwd: '/tmp', model: 'explicit-model' }, new AbortController().signal), 'return value;');
  } finally { agent.dispose(); }
});

test('Claude keeps the turn open while background work runs, then shows the turn the CLI starts when it finishes', async () => {
  let inputClosed = false; let promptUuid: string | undefined;
  const sdk: ClaudeSdk = {
    query(input) {
      return (async function* () {
        const prompt = (input.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
        promptUuid = (await prompt.next()).value?.uuid;
        void prompt.next().then(() => { inputClosed = true; });
        const step = async () => { await new Promise(resolve => setImmediate(resolve)); assert.equal(inputClosed, false, 'the CLI can still ask for permission'); };
        yield { type: 'system', subtype: 'init', session_id: 'BG' } as SDKMessage;
        yield { type: 'system', subtype: 'session_state_changed', state: 'running' } as SDKMessage;
        yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'w', task_type: 'monitor', description: 'Watch logs', ambient: true }] } as unknown as SDKMessage;
        yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'w', task_type: 'monitor', description: 'Watch logs', ambient: true }, { task_id: 'b1', task_type: 'local_bash', description: 'Run the full suite' }] } as unknown as SDKMessage;
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'a1', content: [{ type: 'text', text: 'Suite running; merging when green.' }] } } as SDKMessage;
        yield { type: 'result', subtype: 'success', is_error: false, result: 'x', duration_ms: 1000 } as SDKMessage;
        yield { type: 'system', subtype: 'session_state_changed', state: 'idle' } as SDKMessage;
        await step();
        yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'w', task_type: 'monitor', description: 'Watch logs', ambient: true }] } as unknown as SDKMessage;
        yield { type: 'system', subtype: 'session_state_changed', state: 'running' } as SDKMessage;
        await step();
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'a2', content: [{ type: 'text', text: 'Green. Merged.' }] } } as SDKMessage;
        yield { type: 'result', subtype: 'success', is_error: false, result: 'y', duration_ms: 1000 } as SDKMessage;
        yield { type: 'system', subtype: 'session_state_changed', state: 'idle' } as SDKMessage;
        await new Promise(resolve => setImmediate(resolve));
      })();
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const output = hooks();
  await settles(new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'run the suite and merge', cwd: '/w', mode: 'full' }, output.hooks, new AbortController().signal), 'the turn');
  const types = output.events.map(event => event.type === 'background' ? `background:${event.tasks.map(task => task.label).join(',')}` : event.type === 'textDone' ? `text:${event.text}` : event.type);
  assert.deepEqual(types.filter(type => type !== 'session'), ['prompt', 'text:Suite running; merging when green.', 'background:Run the full suite', 'background:', 'text:Green. Merged.', 'done'],
    'ambient watchers do not hold the turn; the done badge waits for the follow-up');
  assert.equal(output.events.find(event => event.type === 'prompt')?.type === 'prompt' && (output.events.find(event => event.type === 'prompt') as { id: string }).id, promptUuid, 'the prompt carries the id Jarvis reports');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inputClosed, true, 'input closes once the turn is over');
});

test('Claude branches a conversation just before an edited prompt and leaves the original alone', async () => {
  const forks: unknown[] = [];
  const sdk: ClaudeSdk = {
    query() { throw new Error('unused'); }, async listSessions() { return []; },
    async getSessionMessages() { return ['P1', 'a1', 't1', 'a2', 'P2', 'a3'].map(uuid => ({ type: 'user', uuid, session_id: 'S', message: {}, parent_tool_use_id: null, parent_agent_id: null })) as never; },
    async forkSession(id, options) { forks.push([id, options]); return { sessionId: 'FORK' }; },
  };
  const agent = new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk);
  assert.equal(await agent.branch('/w', 'S', 'P2'), 'FORK');
  assert.deepEqual(forks, [['S', { dir: '/w', upToMessageId: 'a2' }]]);
  assert.equal(await agent.branch('/w', 'S', 'P1'), undefined, 'nothing before the first prompt');
  await assert.rejects(agent.branch('/w', 'S', 'gone'), ActionFailure);
  assert.equal(forks.length, 1);
});

test('Claude asks for summarized thinking and fills a thinking block that streamed empty', async () => {
  const seen: Record<string, unknown>[] = [];
  const sdk: ClaudeSdk = {
    async *query(input) {
      seen.push(input.options as Record<string, unknown>);
      yield { type: 'system', subtype: 'init', session_id: 'T' } as SDKMessage;
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'M' } } } as unknown as SDKMessage;
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } } as unknown as SDKMessage;
      // Omitted thinking: deltas with no text, then the block itself.
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } } } as unknown as SDKMessage;
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'M', content: [{ type: 'thinking', thinking: 'Checked the totals first.' }] } } as SDKMessage;
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1 } as SDKMessage;
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'q', mode: 'ask', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.deepEqual(seen[0]?.extraArgs, { 'thinking-display': 'summarized' });
  assert.deepEqual(run.events.filter(event => event.type === 'thinking' || event.type === 'thinkingDone'), [
    { type: 'thinking', id: 'M:0:thinking', delta: '' },
    { type: 'thinkingDone', id: 'M:0:thinking', text: 'Checked the totals first.' },
  ]);
});

test('Claude retries without the thinking display option on a CLI that does not know it', async () => {
  const seen: Record<string, unknown>[] = [];
  const sdk: ClaudeSdk = {
    async *query(input) {
      seen.push(input.options as Record<string, unknown>);
      if ((input.options as Record<string, unknown>).extraArgs) throw new Error("error: unknown option '--thinking-display'");
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1 } as SDKMessage;
    }, async listSessions() { return []; }, async getSessionMessages() { return []; },
  };
  const run = hooks();
  await new ClaudeAgent(() => '/bin/sh', () => '', async () => sdk).run({ text: 'q', mode: 'ask', cwd: '/w' }, run.hooks, new AbortController().signal);
  assert.equal(seen.length, 2); assert.equal(seen[1]?.extraArgs, undefined);
  assert.ok(run.events.some(event => event.type === 'status' && /cannot share its reasoning/.test(event.text)));
  assert.equal(run.events.at(-1)?.type, 'done');
});

test('Codex in an unattended Autopilot turn works in a networked workspace sandbox and sends its requests to Jarvis', () => {
  const unattended = codexPolicy({ mode: 'full', unattended: true });
  assert.equal(unattended.approvalPolicy, 'on-request', 'requests reach the host, which applies the refusal list');
  assert.deepEqual([unattended.sandbox, unattended.sandboxPolicy.type, unattended.sandboxPolicy.networkAccess], ['workspace-write', 'workspaceWrite', true], 'installs and fetches need no phone approval');
  assert.equal(codexPolicy({ mode: 'full' }).approvalPolicy, 'never', 'a local full-access turn is unchanged');
  assert.equal(codexPolicy({ mode: 'auto', unattended: true }).sandboxPolicy.networkAccess, false, 'only full mode is affected');
});
