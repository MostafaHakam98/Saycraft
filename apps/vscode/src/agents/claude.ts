import { APP_VERSION } from '../version.js';
import { childEnv } from './env.js';
import { claudeModels } from '../composer-options.js';
import type { AgentCatalog, AgentEvent, SteerResult } from './types.js';
import { relative, isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { CanUseTool, Options, PermissionMode, ModelInfo, SlashCommand, SDKMessage, SessionMessage, SDKSessionInfo, SDKUserMessage, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { ActionFailure } from '@jarvis/audio/errors';
import { clip, LIMIT_TEXT, tidyCommand, UsageLimitReached, type Agent, type Completion, type Connection, type Conversation, type HistoryMessage, type Mode, type Question, type TurnHooks, type TurnInput } from './types.js';
import { launcher, locate } from './locate.js';
import { authCommand } from './auth.js';
import type { AccountAction } from './types.js';
import { elapsed, promptCache, usageWindow, VOICE_PREFIX } from './usage.js';
import type { Usage } from './types.js';
const execute = promisify(execFile);

export interface ClaudeSdk {
  query(input: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }): AsyncIterable<SDKMessage> & {
    interrupt?(): Promise<unknown>;
    close?(): void;
    supportedCommands?(): Promise<SlashCommand[]>;
    supportedModels?(): Promise<ModelInfo[]>;
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(options: { skipBehaviors: boolean }): Promise<SDKControlGetUsageResponse>;
  };
  listSessions(options: { dir: string; limit?: number }): Promise<SDKSessionInfo[]>;
  getSessionMessages(id: string, options: { dir: string }): Promise<SessionMessage[]>;
  forkSession?(id: string, options: { dir: string; upToMessageId?: string }): Promise<{ sessionId: string }>;
}
/**
 * How long the turn stays open after the CLI's background work ends while the CLI stays idle. The CLI normally starts a
 * turn about the finished work at once; without one, the turn ends after this.
 */
export const BACKGROUND_SETTLE_MS = 3000;
// Full access approves everything else in canUseTool, so questions and plan reviews still reach the user.
const modes: Record<Mode, PermissionMode> = { ask: 'default', auto: 'acceptEdits', full: 'acceptEdits', plan: 'plan' };

type Input = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value : '';
/** A short, human label for a tool call, plus the detail shown when asking for approval. */
export function describeClaudeTool(tool: string, input: Input, cwd: string): { title: string; detail: string; preview?: string } {
  const path = (value: unknown) => { const file = text(value); return file && isAbsolute(file) && !relative(cwd, file).startsWith('..') ? relative(cwd, file) : file; };
  switch (tool) {
    case 'Read': return { title: 'Read', detail: path(input.file_path) };
    case 'Write': return { title: 'Write', detail: path(input.file_path), preview: clip(text(input.content), 4000) };
    case 'Edit': return { title: 'Edit', detail: path(input.file_path), preview: clip(`${text(input.old_string).split('\n').map(line => `- ${line}`).join('\n')}\n${text(input.new_string).split('\n').map(line => `+ ${line}`).join('\n')}`, 4000) };
    case 'MultiEdit': return { title: 'Edit', detail: path(input.file_path) };
    case 'NotebookEdit': return { title: 'Edit notebook', detail: path(input.notebook_path) };
    case 'Bash': return { title: 'Run', detail: tidyCommand(text(input.command), cwd), ...(text(input.description) ? { preview: text(input.description) } : {}) };
    case 'Grep': return { title: 'Search', detail: text(input.pattern) };
    case 'Glob': return { title: 'Find files', detail: text(input.pattern) };
    case 'WebFetch': return { title: 'Fetch', detail: text(input.url) };
    case 'WebSearch': return { title: 'Web search', detail: text(input.query) };
    case 'TodoWrite': {
      const todos = Array.isArray(input.todos) ? input.todos as { content?: string; status?: string }[] : [];
      return { title: 'Update to-do list', detail: `${todos.filter(todo => todo.status === 'completed').length}/${todos.length} done`, preview: todos.map(todo => `${todo.status === 'completed' ? '[x]' : '[ ]'} ${todo.content ?? ''}`).join('\n') };
    }
    case 'Task': case 'Agent': return { title: 'Delegate', detail: text(input.description) };
    case 'Skill': return { title: 'Use skill', detail: text(input.skill) || text(input.command) };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
      return { title: mcp ? `Use ${mcp[1]} ${mcp[2]}` : tool, detail: '', preview: clip(JSON.stringify(input, null, 2), 2000) };
    }
  }
}
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => part && typeof part === 'object' && 'text' in part ? text(part.text) : '').join('\n');
  return '';
}
function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text').map(part => text(part.text)).join('\n');
}
const windowLabels: Record<string, string> = { five_hour: '5h', seven_day: '7d', seven_day_opus: '7d Opus', seven_day_sonnet: '7d Sonnet', seven_day_oauth_apps: '7d apps' };
export const claudeWindowLabel = (key: string) => windowLabels[key] ?? key.replaceAll('_', ' ');
/** Plan windows from the CLI's structured /usage reply. Windows that do not apply come back null and are skipped. */
export function claudeUsage(limits: SDKControlGetUsageResponse['rate_limits']): Usage {
  return { windows: Object.entries(limits ?? {}).flatMap(([key, value]) => {
    if (!value || typeof value !== 'object' || !('utilization' in value)) return [];
    const reset = 'resets_at' in value && typeof value.resets_at === 'string' ? Date.parse(value.resets_at) / 1000 : undefined;
    return usageWindow(claudeWindowLabel(key), value.utilization, reset);
  }) };
}
export function friendlyClaudeError(detail: string): string {
  if (/not logged in|\/login|invalid api key|authenticat|oauth/i.test(detail)) return 'Claude Code is not logged in. Open a terminal, run "claude", and log in once. Jarvis then uses that login.';
  if (LIMIT_TEXT.test(detail)) return `Claude usage limit reached. ${clip(detail.trim(), 300)}`;
  if (/session.*not found|no conversation found/i.test(detail)) return 'That Claude conversation could not be found. Pick another conversation or start a new one.';
  return `Claude stopped with an error: ${clip(detail.trim() || 'no details', 600)}`;
}

/** limited: the CLI already reported a rejected rate limit this turn, with its reset time in epoch seconds when known. */
export function claudeFailure(detail: string, limited?: { resetsAt?: number | undefined }): ActionFailure {
  const message = friendlyClaudeError(detail);
  if (!limited && !message.startsWith('Claude usage limit')) return new ActionFailure(message);
  const resetsAt = limited?.resetsAt;
  return new UsageLimitReached(message.startsWith('Claude usage limit') ? message : `Claude usage limit reached. ${message}`, resetsAt ? resetsAt * 1000 : undefined);
}

export class ClaudeAgent implements Agent {
  readonly id = 'claude' as const;
  readonly label = 'Claude';
  private forwardSubagentText = true;
  /**
   * Asks for Claude's summarized thinking. Headless Claude Code otherwise omits it: thinking blocks arrive with empty
   * text, so nothing could be shown. The full chain of thought is not available from the API, only this summary.
   */
  private summarizedThinking = true;
  /**
   * answered: the turn's result arrived, but the CLI has not reported it idle, because background work is pending.
   * end: ends the turn without waiting for that work.
   */
  private active: { interrupt?: () => Promise<unknown>; interruption?: Promise<boolean>; ended: Promise<void>; answered?: boolean; end?: () => void } | undefined;
  /**
   * The CLI process of the latest query. Background tasks (monitors, shells, subagents) can keep it running after its
   * turn is over, still writing to the session, while the SDK has already closed its input, so it can no longer ask
   * for permission or take an interrupt. It is closed before the next query, which may resume the same session.
   */
  private child: { close(): void; exited: Promise<void> } | undefined;

  async steer(_input: TurnInput): Promise<SteerResult> {
    const run = this.active;
    if (!run) return 'idle';
    // Nothing is left to interrupt: the reply is complete and only background work keeps the turn open.
    if (run.answered && run.end) { run.end(); await run.ended; return 'idle'; }
    if (!run.interrupt) return 'unavailable';
    // Wait for the old query's cleanup before the queue resumes the same native session.
    run.interruption ??= Promise.resolve().then(run.interrupt).then(() => true, () => false);
    if (!await run.interruption) return 'unavailable';
    await run.ended;
    return 'resume';
  }
  constructor(private readonly executable: () => string, private readonly model: () => string,
    private readonly sdk: () => Promise<ClaudeSdk> = () => import('@anthropic-ai/claude-agent-sdk')) {}

  private async cli() { return launcher(await locate(this.executable(), 'Install Claude Code (https://claude.com/claude-code) and log in once, or set the Jarvis "claudePath" setting.')); }
  /** For the SDK: an executable, or a .js entry point that it runs with node. */
  private async find() { const { file, args } = await this.cli(); return args.at(-1) ?? file; }
  async check() { await this.cli(); }
  async login(action: AccountAction) { await authCommand(await this.cli(), ['auth', 'login', '--claudeai'], action); }
  async logout() { await authCommand(await this.cli(), ['auth', 'logout']); }
  async connection(): Promise<Connection> {
    const env = { ...childEnv() }; delete env.CLAUDECODE;
    const { file, args } = await this.cli();
    const { stdout } = await execute(file, [...args, 'auth', 'status', '--json'], { env, timeout: 15_000, maxBuffer: 64_000, windowsHide: true });
    const status = JSON.parse(stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string; email?: string };
    if (status.loggedIn === false) throw new ActionFailure('Sign in to Claude Code once with "claude auth login". Jarvis automatically uses that account.');
    const usage = await this.planUsage().catch(() => undefined);
    return { label: status.email || (status.subscriptionType ? `Claude · ${status.subscriptionType}` : 'Claude Code login'), ...(usage?.windows?.length ? { usage } : {}) };
  }
  /** Plan quota without a model request: an idle session answers /usage over the control channel, then closes. */
  private async planUsage(): Promise<Usage | undefined> {
    const [executable, sdk] = await Promise.all([this.find(), this.sdk()]);
    const env: Record<string, string | undefined> = { ...childEnv(), CLAUDE_AGENT_SDK_CLIENT_APP: `jarvis/${APP_VERSION}` };
    delete env.CLAUDECODE;
    const abortController = new AbortController();
    let release = () => {};
    const closed = new Promise<void>(resolve => { release = resolve; });
    async function* idle(): AsyncIterable<SDKUserMessage> { await closed; }
    const query = sdk.query({ prompt: idle(), options: { cwd: homedir(), pathToClaudeCodeExecutable: executable, env, abortController, tools: [], settingSources: [], persistSession: false } });
    const timer = setTimeout(() => abortController.abort(), 15_000);
    const drained = (async () => { try { for await (const _ of query) { /* Nothing is sent, so nothing arrives. */ } } catch { /* Closed. */ } })();
    try {
      const reply = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true });
      return reply?.rate_limits ? claudeUsage(reply.rate_limits) : undefined;
    } finally {
      clearTimeout(timer); release(); abortController.abort();
      await drained;
    }
  }

  async catalog(cwd: string): Promise<AgentCatalog> {
    const [executable, sdk] = await Promise.all([this.find(), this.sdk()]);
    const abortController = new AbortController();
    const env = { ...childEnv() }; delete env.CLAUDECODE;
    let release!: () => void;
    const closed = new Promise<void>(resolve => { release = resolve; });
    async function* idle(): AsyncIterable<SDKUserMessage> { await closed; }
    const query = sdk.query({ prompt: idle(), options: { cwd, pathToClaudeCodeExecutable: executable, env, abortController,
      settingSources: ['user', 'project', 'local'], persistSession: false, tools: [] } });
    const timer = setTimeout(() => abortController.abort(), 20_000);
    const drained = (async () => { try { for await (const _ of query) { /* Discovery sends no model request. */ } } catch { /* Closed. */ } })();
    try {
      if (!query.supportedCommands || !query.supportedModels) throw new ActionFailure('Update Claude Code and the Agent SDK to discover skills and models.');
      const [commands, models] = await Promise.all([query.supportedCommands(), query.supportedModels()]);
      return { skills: commands.filter(command => !command.builtin).map(command => ({ id: command.name, name: command.name,
        description: command.description, scope: 'Claude CLI' })), models: claudeModels(models), providers: [], defaultModel: 'default' };
    } finally { clearTimeout(timer); release(); abortController.abort(); await drained; }
  }

  async list(cwd: string): Promise<Conversation[]> {
    const sessions = await (await this.sdk()).listSessions({ dir: cwd, limit: 50 });
    return sessions.filter(session => !session.cwd || session.cwd === cwd)
      .map(session => ({ id: session.sessionId, title: (session.customTitle || session.summary || session.firstPrompt || 'Untitled conversation').replace(/\s+/g, ' ').slice(0, 120), updatedAt: session.lastModified }));
  }

  async history(cwd: string, conversationId: string): Promise<HistoryMessage[]> {
    const messages = await (await this.sdk()).getSessionMessages(conversationId, { dir: cwd });
    return messages.filter(item => !item.parent_tool_use_id && (item.type === 'user' || item.type === 'assistant'))
      .map(item => ({ role: item.type as 'user' | 'assistant', text: messageText(item.message).trim(), ...(item.type === 'user' && item.uuid ? { id: item.uuid } : {}) }))
      // Skip tool results, command wrappers and system reminders that are not part of what people wrote or read.
      .filter(item => item.text && !/^<(command-|local-command|system-reminder|ide_)/.test(item.text));
  }

  /** A fork that ends just before the prompt: the original session stays as it was, so the earlier branch is kept. */
  async branch(cwd: string, conversationId: string, promptId: string): Promise<string | undefined> {
    const sdk = await this.sdk();
    if (!sdk.forkSession) throw new ActionFailure('Update Claude Code and the Agent SDK to edit earlier prompts.');
    const messages = await sdk.getSessionMessages(conversationId, { dir: cwd });
    const index = messages.findIndex(message => message.uuid === promptId);
    if (index < 0) throw new ActionFailure('That prompt is not in the saved Claude conversation.');
    if (index === 0) return undefined;
    return (await sdk.forkSession(conversationId, { dir: cwd, upToMessageId: messages[index - 1]!.uuid })).sessionId;
  }

  async complete(request: Completion, signal: AbortSignal): Promise<string> {
    const executable = await this.find();
    const sdk = await this.sdk();
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const env: Record<string, string | undefined> = { ...childEnv(), CLAUDE_AGENT_SDK_CLIENT_APP: `jarvis/${APP_VERSION}` };
    delete env.CLAUDECODE;
    let stderr = '';
    try {
      async function* multimodal(): AsyncIterable<SDKUserMessage> {
        yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [
          { type: 'text', text: request.prompt }, ...(request.images ?? []).map(image => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.mimeType, data: image.base64 } })),
        ] } };
      }
      for await (const message of sdk.query({ prompt: request.images?.length ? multimodal() : request.prompt, options: {
        cwd: request.cwd, pathToClaudeCodeExecutable: executable, env, abortController, systemPrompt: request.instructions,
        tools: [], settingSources: [], persistSession: false, maxTurns: 1, permissionMode: 'default', thinking: { type: 'disabled' },
        stderr: data => { stderr = (stderr + data).slice(-4000); },
        ...(request.model ? { model: request.model } : {}),
      } })) {
        if (message.type !== 'result') continue;
        if (message.subtype !== 'success' || message.is_error) throw claudeFailure(message.subtype === 'success' ? message.result : message.errors?.join('\n') || message.subtype);
        return message.result;
      }
      throw claudeFailure(stderr || 'Claude exited before replying.');
    } catch (error) {
      if (signal.aborted || error instanceof ActionFailure) throw error;
      throw claudeFailure(`${error instanceof Error ? error.message : String(error)}\n${stderr}`);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /** The next query may resume the same session, so the previous process must be gone first, or both would write to it. */
  private async release() {
    const previous = this.child;
    if (!previous) return;
    previous.close();
    await previous.exited;
    if (this.child === previous) this.child = undefined;
  }

  async run(input: TurnInput, hooks: TurnHooks, signal: AbortSignal): Promise<void> {
    const executable = await this.find();
    const sdk = await this.sdk();
    await this.release();
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    // Forwards the CLI's session state, which otherwise only the SDK sees: 'idle' after a result is its signal that the turn is over.
    const env: Record<string, string | undefined> = { ...childEnv(), CLAUDE_AGENT_SDK_CLIENT_APP: `jarvis/${APP_VERSION}`, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' };
    delete env.CLAUDECODE;
    let stderr = '';
    const streamed = new Set<string>();
    /** Thinking blocks that streamed some text; a block streamed empty still gets its final text. */
    const thinking = new Set<string>();
    const currentMessages = new Map<string, string>();
    const workers = new Map<string, Extract<AgentEvent, { type: 'worker' }>>();
    const tasks = new Map<string, string>();
    const background = new Set<string>();
    const updateWorker = (id: string, update: Partial<Extract<AgentEvent, { type: 'worker' }>>) => {
      const worker: Extract<AgentEvent, { type: 'worker' }> = { type: 'worker', id, label: 'Subagent', status: 'running', ...workers.get(id), ...update };
      workers.set(id, worker); hooks.emit(worker);
    };
    let blocks = 0;
    let finished = false;
    let started = false;
    /** Set when the CLI reports that the plan limit rejected this turn. */
    let limited: { resetsAt?: number | undefined } | undefined;
    /** The CLI's session state, when it reports one. */
    let state: 'idle' | 'running' | 'requires_action' | undefined;
    /**
     * The turn ends when the CLI says so, not when its process exits: background tasks can keep the process alive
     * long after the reply. Anything it sends after that is read and dropped until it exits or the next query closes it.
     */
    let over = false;
    /**
     * Background shells and monitors do not hold the CLI's result back: it reports idle while they run, then starts a
     * turn of its own when one finishes. live: that work. waiting: the reply is complete and the turn stays open for it.
     */
    let live: { id: string; label: string }[] = [];
    let waiting = false;
    /** The first reply's done badge, held back while the turn waits for background work. */
    let doneHeld = false;
    let resumed = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    let resolveTurn!: () => void; let rejectTurn!: (error: unknown) => void;
    const turn = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
    const finish = () => { if (!over) { over = true; clearTimeout(settleTimer); resolveTurn(); } };
    const fail = (error: unknown) => { if (!over) { over = true; clearTimeout(settleTimer); rejectTurn(error); } };
    // The CLI's input stays open until the turn is over, so a turn it starts after background work can still ask for permission.
    const turnOver = turn.then(() => {}, () => {});
    let ended!: () => void;
    const control: NonNullable<ClaudeAgent['active']> = { ended: new Promise(resolve => { ended = resolve; }), end: finish };
    /** Ends the turn once the reply is complete, the CLI is idle and no background work is left. */
    const settle = () => {
      if (!finished || state === 'running' || state === 'requires_action') return;
      if (live.length) {
        control.answered = true; clearTimeout(settleTimer); settleTimer = undefined;
        waiting = true; hooks.emit({ type: 'background', tasks: live });
        return;
      }
      if (!waiting) { finish(); return; }
      settleTimer ??= setTimeout(() => {
        if (state === 'running' || state === 'requires_action' || live.length) return;
        hooks.emit({ type: 'background', tasks: [] });
        if (doneHeld) hooks.emit({ type: 'done', summary: elapsed(Date.now() - startedAt) });
        finish();
      }, BACKGROUND_SETTLE_MS);
    };

    const canUseTool: CanUseTool = async (tool, toolInput, options) => {
      const asking = AbortSignal.any([signal, options.signal]);
      if (input.subagents === 'off' && (tool === 'Agent' || tool === 'Task')) return { behavior: 'deny', message: 'Subagents are off for this run. Do the work in the main agent.' };
      if (tool === 'AskUserQuestion') {
        const questions = (Array.isArray(toolInput.questions) ? toolInput.questions : []) as Question[];
        const answer = await hooks.ask({ kind: 'questions', questions: questions.map(item => ({ question: item.question, ...(item.header ? { header: item.header } : {}), options: item.options ?? [], multiSelect: !!item.multiSelect })) }, asking);
        if (answer.kind !== 'questions') return { behavior: 'deny', message: 'The user did not answer.' };
        return { behavior: 'allow', updatedInput: { ...toolInput, answers: Object.fromEntries(questions.map((item, index) => [item.question, answer.answers[index] ?? ''])) } };
      }
      if (tool === 'ExitPlanMode') {
        const answer = await hooks.ask({ kind: 'plan', plan: text(toolInput.plan) }, asking);
        return answer.kind === 'plan' && answer.approve ? { behavior: 'allow', updatedInput: toolInput } : { behavior: 'deny', message: 'The user wants to keep planning. Ask what to change.' };
      }
      // Full access allows outright, except unattended: then the host decides, so the refusal list holds for Claude too.
      if (input.mode === 'full' && !input.unattended) return { behavior: 'allow', updatedInput: toolInput };
      const described = describeClaudeTool(tool, toolInput, input.cwd);
      const answer = await hooks.ask({ kind: 'permission', title: `${described.title}${described.detail ? ` ${described.detail}` : ''}`, ...(described.preview ? { detail: described.preview } : {}), canAlways: !!options.suggestions?.length }, asking);
      if (answer.kind !== 'permission' || answer.decision === 'deny') return { behavior: 'deny', message: 'The user denied this action.' };
      return { behavior: 'allow', updatedInput: toolInput, ...(answer.decision === 'always' && options.suggestions ? { updatedPermissions: options.suggestions } : {}) };
    };

    try {
      const model = input.model ?? this.model();
      const textPrompt = (input.voice ? VOICE_PREFIX : '') + input.text;
      // Jarvis chooses the prompt's id, so the prompt can be found in the session later to edit it.
      const promptId = randomUUID();
      async function* multimodal(): AsyncIterable<SDKUserMessage> {
        yield { type: 'user', uuid: promptId, parent_tool_use_id: null, message: { role: 'user', content: [
          { type: 'text', text: textPrompt }, ...(input.images ?? []).map(image => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.mimeType, data: image.base64 } })),
        ] } };
        await turnOver;
      }
      let prompted = false;
      // Streaming input enables SDK control requests, including interrupt(), for text and images alike.
      const query = sdk.query({ prompt: multimodal(), options: {
        cwd: input.cwd, pathToClaudeCodeExecutable: executable, env, abortController, canUseTool,
        permissionMode: modes[input.mode], includePartialMessages: true, settingSources: ['user', 'project', 'local'],
        ...(this.forwardSubagentText ? { forwardSubagentText: true } : {}),
        ...(this.summarizedThinking ? { extraArgs: { 'thinking-display': 'summarized' } } : {}),
        ...(input.subagents === 'off' ? { disallowedTools: ['Agent', 'Task'] } : {}),
        stderr: data => { stderr = (stderr + data).slice(-4000); },
        ...(model ? { model } : {}),
        ...(input.effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(input.effort) ? { effort: input.effort as import('@anthropic-ai/claude-agent-sdk').EffortLevel } : {}),
        ...(input.conversationId ? { resume: input.conversationId } : {}),
      } });
      if (query.interrupt) control.interrupt = () => query.interrupt!();
      this.active = control;
      const refreshUsage = async () => {
        // Optional, experimental surface: older CLIs can continue without it.
        try {
          const usage = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true });
          if (usage?.rate_limits && !finished && !signal.aborted) {
            const plan = claudeUsage(usage.rate_limits);
            if (plan.windows?.length) hooks.emit({ type: 'usage', usage: plan });
          }
        } catch { /* Rate-limit display must never block a conversation. */ }
      };
      const handle = async (message: SDKMessage) => {
        started = true;
        const workerId = 'parent_tool_use_id' in message ? message.parent_tool_use_id || undefined : undefined;
        if (workerId && !workers.has(workerId)) updateWorker(workerId, {});
        const emit = (event: AgentEvent) => hooks.emit(workerId ? { ...event, workerId } : event);
        switch (message.type) {
          case 'rate_limit_event': {
            const info = message.rate_limit_info;
            const rejected = info.status === 'rejected' && info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning';
            if (rejected) limited = { resetsAt: info.resetsAt };
            const windows = usageWindow(info.rateLimitType ? claudeWindowLabel(info.rateLimitType) : 'Plan', typeof info.utilization === 'number' ? info.utilization * 100 : rejected ? 100 : undefined, info.resetsAt);
            if (windows.length) hooks.emit({ type: 'usage', usage: { windows } });
            break;
          }
          case 'system':
            if (message.subtype === 'init') {
              hooks.emit({ type: 'session', id: message.session_id });
              if (!prompted) { prompted = true; hooks.emit({ type: 'prompt', id: promptId }); }
              void refreshUsage();
            }
            else if (message.subtype === 'session_state_changed') {
              state = message.state;
              if (state !== 'idle') {
                // Running again after the result: a background task finished and the CLI continues the turn.
                control.answered = false;
                if (waiting) { waiting = false; resumed = true; clearTimeout(settleTimer); settleTimer = undefined; hooks.emit({ type: 'background', tasks: [] }); }
              }
              // A result followed by idle: the turn is over, unless background work is still running.
              settle();
            }
            else if (message.subtype === 'background_tasks_changed') {
              const next = message.tasks.filter(task => !task.ambient).map(task => ({ id: task.task_id, label: clip(task.description || task.subagent_type || task.task_type, 120) }));
              const changed = JSON.stringify(next) !== JSON.stringify(live);
              live = next;
              if (changed || !live.length) settle();
            }
            else if (message.subtype === 'task_started' && message.tool_use_id && (message.task_type === 'local_agent' || message.subagent_type || workers.has(message.tool_use_id))) {
              tasks.set(message.task_id, message.tool_use_id);
              if (message.is_backgrounded) background.add(message.tool_use_id);
              updateWorker(message.tool_use_id, { label: message.description || message.subagent_type || 'Subagent', status: 'running',
                ...(message.parent_task_id && tasks.get(message.parent_task_id) ? { parentId: tasks.get(message.parent_task_id)! } : {}),
                ...(message.prompt ? { prompt: message.prompt } : {}) });
            } else if (message.subtype === 'task_notification') {
              const id = tasks.get(message.task_id) ?? message.tool_use_id;
              if (id && workers.has(id)) updateWorker(id, { status: message.status === 'completed' ? 'done' : message.status === 'failed' ? 'error' : 'stopped', result: message.summary });
            }
            break;
          case 'stream_event': {
            const event = message.event;
            if (event.type === 'message_start') currentMessages.set(workerId ?? '', event.message.id);
            const currentMessage = currentMessages.get(workerId ?? '') ?? '';
            if (event.type === 'message_start') break;
            if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
              emit({ type: 'thinking', id: `${currentMessage}:${event.index}:thinking`, delta: '' });
            } else if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') {
              const id = `${currentMessage}:${event.index}:thinking`;
              if (event.delta.thinking) { thinking.add(id); emit({ type: 'thinking', id, delta: event.delta.thinking }); }
            }
            else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
              streamed.add(currentMessage);
              emit({ type: 'text', id: `${currentMessage}:${event.index}`, delta: event.delta.text });
            }
            break;
          }
          case 'assistant':
            if (message.error === 'rate_limit') limited ??= {};
            for (const [index, block] of message.message.content.entries()) {
              if (block.type === 'thinking' && !thinking.has(`${message.message.id}:${index}:thinking`)) emit({ type: 'thinkingDone', id: `${message.message.id}:${index}:thinking`, text: block.thinking });
              if (block.type === 'text' && !streamed.has(message.message.id) && block.text.trim()) emit({ type: 'textDone', id: `${message.message.id}:t${blocks++}`, text: block.text });
              if (block.type === 'tool_use') {
                if (block.name === 'Agent' || block.name === 'Task') {
                  const args = block.input as Input;
                  updateWorker(block.id, { label: text(args.description) || text(args.subagent_type) || 'Subagent', status: 'running',
                    ...(workerId ? { parentId: workerId } : {}), ...(text(args.prompt) ? { prompt: text(args.prompt) } : {}) });
                  if (args.run_in_background) background.add(block.id);
                }
                const described = describeClaudeTool(block.name, block.input as Input, input.cwd);
                emit({ type: 'tool', id: block.id, title: described.title, detail: described.detail, status: 'running', ...(block.name === 'TodoWrite' && described.preview ? { output: described.preview } : {}) });
              }
            }
            break;
          case 'user': {
            const content = message.message.content;
            if (!Array.isArray(content)) break;
            for (const block of content) {
              if (block.type === 'tool_result') {
                const output = clip(resultText(block.content), 6000);
                emit({ type: 'tool', id: block.tool_use_id, status: block.is_error ? 'error' : 'done', output });
                if (workers.has(block.tool_use_id) && (!background.has(block.tool_use_id) || block.is_error)) updateWorker(block.tool_use_id, { status: block.is_error ? 'error' : 'done', result: output });
              }
            }
            break;
          }
          case 'result':
            finished = true;
            if (message.modelUsage) {
              const models = Object.values(message.modelUsage);
              const inputTokens = models.reduce((n, item) => n + item.inputTokens + item.cacheReadInputTokens + item.cacheCreationInputTokens, 0);
              hooks.emit({ type: 'usage', usage: { inputTokens,
                cache: promptCache(inputTokens, models.reduce((n, item) => n + item.cacheReadInputTokens, 0), models.reduce((n, item) => n + item.cacheCreationInputTokens, 0)),
                outputTokens: models.reduce((n, item) => n + item.outputTokens, 0), costUsd: message.total_cost_usd } });
            }
            if (control.interruption && await control.interruption) { finish(); break; }
            if (message.subtype !== 'success') throw claudeFailure(message.errors?.join('\n') || message.subtype, limited);
            if (message.is_error) throw claudeFailure(message.result, limited);
            // With background work running, the CLI continues by itself later: the done badge waits for that.
            doneHeld = live.length > 0;
            if (!doneHeld) hooks.emit({ type: 'done', summary: elapsed(resumed ? Date.now() - startedAt : message.duration_ms) });
            // The SDK's own rule for the end of a run: no session state yet, or already idle. Otherwise wait for idle.
            control.answered = true;
            settle();
            break;
        }
      };
      const exited = (async () => {
        try {
          for await (const message of query) {
            if (over) continue;
            try { await handle(message); } catch (error) { fail(error); }
          }
          if (!finished && !signal.aborted) fail(claudeFailure(stderr || 'Claude exited before finishing.', limited)); else finish();
        } catch (error) { fail(error); }
      })();
      this.child = { close: () => { if (query.close) query.close(); else abortController.abort(); }, exited };
      await turn;
    } catch (error) {
      if (!signal.aborted && control.interruption && await control.interruption) return;
      if (signal.aborted || error instanceof ActionFailure) throw error;
      // Older CLIs can still run the main conversation and report delegation tool results.
      // An unknown option fails before a session starts, so this retry cannot repeat work.
      const detail = `${error instanceof Error ? error.message : String(error)}\n${stderr}`;
      if (!started && this.forwardSubagentText && /(?:unknown|unrecognized|unexpected) (?:option|argument).*forward-subagent-text/i.test(detail)) {
        this.forwardSubagentText = false;
        hooks.emit({ type: 'status', text: 'This Claude version reports subagent status/results only. Continuing…' });
        return await this.run(input, hooks, signal);
      }
      if (!started && this.summarizedThinking && /(?:unknown|unrecognized|unexpected) (?:option|argument).*thinking-display/i.test(detail)) {
        this.summarizedThinking = false;
        hooks.emit({ type: 'status', text: 'This Claude version cannot share its reasoning. Continuing…' });
        return await this.run(input, hooks, signal);
      }
      throw claudeFailure(detail, limited);
    } finally {
      if (this.active === control) this.active = undefined;
      ended();
      signal.removeEventListener('abort', abort);
    }
  }
  dispose() { this.child?.close(); }
}
