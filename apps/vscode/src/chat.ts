import { createHash, randomUUID } from 'node:crypto';
import type { HistorySnapshot } from './history.js';
import { inactiveEntries } from './history.js';
import { ActionFailure } from '@jarvis/audio/errors';
import { unattendedRefusal, type UnattendedAllow } from './unattended.js';
import { clip, UsageLimitReached, type Agent, type AgentEvent, type AgentId, type RunOptions, type Answer, type Ask, type Mode, type ToolStatus, type ImageInput, type Usage } from './agents/types.js';
import { imageUrl } from './attachments.js';
import { brief, worthRefining, type Refiner } from './refine.js';
import { doing } from './activity.js';
import type { WorkJournal, WorkRecovery } from './recovery.js';

export type Entry = (
  | { kind: 'worker'; id: string; label: string; parentId?: string; status: import('./agents/types.js').WorkerStatus; prompt?: string; result?: string }
  /** refined: the enhanced prompt actually sent, and which model wrote it. */
  /** via: the channel a remote request came from ("telegram"); absent for requests typed or spoken here. */
  /** promptId: the provider's id for this prompt, which lets the agent branch its conversation when the prompt is edited. */
  | { kind: 'user'; id: string; text: string; attachments: string[]; history?: boolean; refined?: string; refinedBy?: string; via?: string; voice?: boolean; promptId?: string }
  | { kind: 'assistant'; id: string; text: string; history?: boolean }
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool'; id: string; title: string; detail?: string; status: ToolStatus; output?: string }
  | { kind: 'ask'; id: string; ask: Ask; state: 'pending' | 'answered' | 'expired'; answer?: Answer }
  | { kind: 'notice'; id: string; text: string; tone: 'info' | 'error' }
  | { kind: 'done'; id: string; text: string }
  | { kind: 'divider'; id: string; text: string }
) & { workerId?: string };
export interface Attachment { id: string; label: string; content: string; image?: ImageInput }
export interface QueuedFile { id: string; label: string; preview?: string; detail?: string }
export interface ConversationRef { id: string; title: string }
export interface ChatState {
  recoveryError?: string;
  queueSending?: string;
  /** Epoch ms when a paused queue resumes by itself after a usage limit resets. */
  queueResumesAt?: number;
  /** The reply is complete, but the agent continues by itself when this background work finishes. */
  background?: string[];
  earlierMessages?: number;
  agent: AgentId; mode: Mode; busy: boolean; status?: string; enhancing?: boolean;
  /** editing: open in the queue editor, which then also gets each attachment's preview (images) or content (text). */
  queue?: { id: string; text: string; attachments: string[]; mode: Mode; interrupted?: boolean; reviewKey?: string; editing?: boolean; files?: QueuedFile[] }[]; queuePaused?: boolean;
  conversation?: ConversationRef; attachments: { id: string; label: string; preview?: string }[]; usage?: Usage;
}
export type ChatPatch =
  | { type: 'state'; state: ChatState }
  | { type: 'entries'; entries: Entry[] }
  | { type: 'entry'; entry: Entry }
  | { type: 'append'; id: string; delta: string };
export interface ChatMemory {
  conversation(agent: AgentId): ConversationRef | undefined;
  remember(agent: AgentId, conversation: ConversationRef | undefined): void;
}

const MAX_ENTRIES = 400;
/** A thinking block that never received text: shown instead of a placeholder that would wait forever. */
const NO_REASONING = 'No reasoning was shared for this step.';
const HISTORY = 30;
const RECENT = 6;
const HANDOFF_MESSAGES = 16;
/** What the next agent needs to pick up where the other one left off. */
function handoffText(from: string, said: Extract<Entry, { kind: 'user' | 'assistant' }>[]): string {
  const recent = said.slice(-HANDOFF_MESSAGES);
  const lines = recent.map(entry => `${entry.kind === 'user' ? 'User' : from}: ${clip(entry.kind === 'user' ? entry.refined ?? entry.text : entry.text, 2000)}`);
  return `You are taking over a conversation the user had with ${from} in this same folder. ${said.length > recent.length ? 'Its latest messages' : 'What was said'}, oldest first:\n\n${lines.join('\n\n')}\n\nContinue from there. Check the code for anything you need; ${from}'s changes are already in the files.\n\n---\nThe user's new message:`;
}
const REFINE_TIMEOUT = 30_000;
/** Rejects when the signal aborts, so Stop ends a turn even if an agent is slow to wind down. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}
/** Quota windows arrive one or several at a time; keep each window's latest value. */
function mergeUsage(previous: Usage | undefined, next: Usage): Usage {
  const windows = next.windows && previous?.windows ? [...previous.windows.filter(old => !next.windows!.some(item => item.label === old.label)), ...next.windows] : next.windows ?? previous?.windows;
  return { ...previous, ...next, ...(windows ? { windows } : {}) };
}
/** What an unanswered ask resolves to when it expires. */
const declined = (ask: Ask): Answer => ask.kind === 'questions' ? { kind: 'questions', answers: [] } : ask.kind === 'plan' ? { kind: 'plan', approve: false }
  : ask.kind === 'refine' ? { kind: 'refine', send: 'cancel' } : { kind: 'permission', decision: 'deny' };
/** When every exhausted quota window has reset (epoch ms), or undefined when no window says. */
function limitResetsAt(usage: Usage | undefined): number | undefined {
  const exhausted = usage?.windows?.filter(window => window.usedPercent >= 100 && window.resetsAt) ?? [];
  return exhausted.length ? Math.max(...exhausted.map(window => window.resetsAt!)) * 1000 : undefined;
}
/** Margin after the reset time, so the provider has lifted the limit before the queue retries. */
const LIMIT_GRACE = 60_000;
const clock = (at: number) => new Date(at).toDateString() === new Date().toDateString()
  ? new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  : new Date(at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
/**
 * request: the prompt already sent once, after enhancement, reused when a usage limit sends the item back.
 * continuation: the item continues work already in the session instead of starting it.
 */
interface Queued {
  id: string; text: string; attachments: Attachment[]; voice: boolean; mode: Mode; options: RunOptions; continuation?: boolean; forced?: boolean; request?: string; via?: string; modeCeiling?: Mode; unattended?: boolean; allow?: UnattendedAllow;
  /** Set while the user edits the item: what Cancel restores. The queue waits for this item until the edit ends. */
  editing?: { text: string; attachments: Attachment[] };
  interrupted?: boolean;
}
/** Clipboard images commonly all arrive as image.png. Only replace text context by label. */
function withAttachment(list: Attachment[], attachment: Attachment): Attachment[] {
  const replaces = (item: Attachment) => item.id === attachment.id || (!item.image && !attachment.image && item.label === attachment.label);
  if (list.length >= 10 && !list.some(replaces)) throw new ActionFailure('Attach up to 10 files at a time.');
  return [...list.filter(item => !replaces(item)), attachment];
}
const title = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 80) || 'New conversation';
const reviewKey = (item: Queued) => createHash('sha256').update(JSON.stringify(item)).digest('hex');
/** Modes from least to most permissive. `plan` only reads and proposes. */
const PERMISSIVENESS: Record<Mode, number> = { plan: 0, ask: 1, auto: 2, full: 3 };
/** The chat's mode, unless it allows more than the ceiling: then the ceiling. A chat in plan mode stays in plan mode. */
export function clampMode(mode: Mode, ceiling?: Mode): Mode { return ceiling && PERMISSIVENESS[mode] > PERMISSIVENESS[ceiling] ? ceiling : mode; }
/** A request from another channel: where it came from, and the most permissive mode it may run in. */
/** voice: the words came from a voice note, so prompt enhancement treats them as spoken. */
/** unattended: a local Autopilot turn allowed to run in full (Jarvis approves within its refusal list). The phone never sets it. */
/** allow: what the Autopilot's owner permitted beyond the refusal list (unattended turns only). */
export interface RemoteRequest { via: string; modeCeiling: Mode; voice?: boolean; attachments?: Attachment[]; unattended?: boolean; allow?: UnattendedAllow }

/** One conversation with one agent at a time. Owns the transcript shown in the view and the turn lifecycle. */
export class Chat {
  private entries: Entry[] = [];
  private earlier: Entry[] = [];
  private visibleLimit = MAX_ENTRIES;
  private archiveId = randomUUID() as string;
  private historySource: 'jarvis' | AgentId = 'jarvis';
  private attachments: Attachment[] = [];
  private conversation: ConversationRef | undefined;
  private busy = false;
  private queue: Queued[] = [];
  private journalActive: Queued | undefined;
  private recoveryBlocked: string | undefined;
  /** Set while a queue paused by a usage limit waits for the limit to reset. */
  private limitWait: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private draining = false;
  private disposed = false;
  private steering: { id: string; settled: Promise<void> } | undefined;
  private activeRun: { abort: AbortController; mode: Mode; options: RunOptions } | undefined;
  private allowRunPermissions = false;
  private runCeiling: Mode | undefined;
  private runAllow: UnattendedAllow | undefined;
  private queuePaused = false;
  private status: string | undefined;
  private enhancing = false;
  /** The user entry of the running turn, which receives the provider's prompt id. */
  private turnUser: string | undefined;
  private background: string[] = [];
  /** Set when the other agent takes over a conversation: what was said so far, sent with the next request. */
  private handoff: { text: string; title: string } | undefined;
  private abort: AbortController | undefined;
  private readonly asks = new Map<string, (answer: Answer) => void>();
  private next = 0;
  private readonly usage: Partial<Record<AgentId, Usage>> = {};

  constructor(private readonly agents: Record<AgentId, Agent>, private readonly cwd: string, private readonly memory: ChatMemory,
    private readonly publish: (patch: ChatPatch) => void, private agent: AgentId = 'claude', private mode: Mode = 'ask',
    private readonly refiner?: Refiner, private readonly workspace = '', private readonly execution?: () => RunOptions,
    private readonly beforeTurn?: (text: string) => Promise<{ finish(): Promise<void>; notice?: string } | undefined>,
    private readonly journal?: WorkJournal, private readonly remoteCeiling?: () => 'ask' | 'auto') {}

  get state(): ChatState {
    return { earlierMessages: this.earlier.length, agent: this.agent, mode: this.mode, busy: this.busy, ...(this.recoveryBlocked ? { recoveryError: this.recoveryBlocked } : {}), ...(this.status ? { status: this.status } : {}), ...(this.enhancing ? { enhancing: true } : {}),
      ...(this.conversation ? { conversation: this.conversation } : this.handoff ? { conversation: { id: '', title: this.handoff.title } } : {}), ...(this.usage[this.agent] ? { usage: this.usage[this.agent] } : {}),
      queue: this.queue.map(item => { const { id, text, attachments, mode, editing, interrupted } = item; return { id, text, attachments: attachments.map(item => item.label), mode, ...(interrupted ? { interrupted, reviewKey: reviewKey(item) } : {}),
        // Previews only for the item being edited: state is published often, and images are large.
        ...(editing ? { editing: true, files: attachments.map(file => ({ id: file.id, label: file.label, ...(file.image ? { preview: imageUrl(file.image) } : { detail: clip(file.content, 4000) }) })) } : {}) }; }),
      queuePaused: this.queuePaused,
      ...(this.steering ? { queueSending: this.steering.id } : {}), ...(this.limitWait ? { queueResumesAt: this.limitWait.at } : {}),
      ...(this.background.length ? { background: this.background } : {}),
      attachments: this.attachments.map(({ id, label, image }) => ({ id, label, ...(image ? { preview: imageUrl(image) } : {}) })) };
  }
  get transcript(): Entry[] { return this.entries; }
  /** Restore intent, never live processes or approvals. Even quota retries wait for a fresh operator decision. */
  restoreWork(saved: WorkRecovery) {
    this.idle();
    if (!saved.queue.length && !saved.active) return;
    this.archiveId = saved.archiveId; this.agent = saved.agent;
    this.conversation = saved.conversation; this.handoff = saved.handoff;
    this.queue = structuredClone([...(saved.active ? [{ ...saved.active, interrupted: true }] : []), ...saved.queue]) as Queued[];
    for (const item of this.queue) {
      if (item.interrupted) item.continuation = true;
      // An editor open at shutdown reopens as the last saved request, not as an abandoned editing lock.
      if (item.editing) { item.text = item.editing.text; item.attachments = item.editing.attachments; delete item.editing; }
      this.clampRemote(item);
    }
    this.queuePaused = true;
    this.next = this.queue.reduce((latest, item) => Math.max(latest, Number(/^e(\d+)$/.exec(item.id)?.[1] ?? 0)), this.next);
    this.notice('Saved work recovered and paused. Review queued requests and attachments, then Resume. Interrupted requests may already have performed actions: check the transcript, files and checkpoints before allowing a retry.', 'info');
    this.changed();
  }
  recoveryProblem(message: string) { this.recoveryBlocked = message; this.queuePaused = true; this.notice(message, 'error'); this.changed(); }
  private saveWork() {
    if (this.disposed) return;
    if (this.recoveryBlocked) throw new ActionFailure(this.recoveryBlocked);
    try {
      this.journal?.save({ archiveId: this.archiveId, agent: this.agent,
        ...(this.conversation ? { conversation: this.conversation } : {}), ...(this.handoff ? { handoff: this.handoff } : {}),
        queue: this.queue.filter(item => item.id !== this.journalActive?.id), ...(this.journalActive ? { active: this.journalActive } : {}) });
    } catch (error) { this.queuePaused = true; throw error; }
  }
  private clampRemote(item: Queued) {
    if (!item.via) return;
    // Requests from other channels stay within the phone ceiling. Only a local unattended Autopilot turn may go to full, and only once Auto is allowed.
    const ceiling = this.remoteCeiling?.() ?? 'auto';
    const limit: Mode = item.unattended && ceiling === 'auto' ? 'full' : ceiling;
    item.modeCeiling = clampMode(item.modeCeiling ?? 'ask', limit); item.mode = clampMode(item.mode, item.modeCeiling);
  }
  /** Acknowledges uncertain execution; Resume remains a separate action. */
  allowRetry(id: string, key: string) {
    const item = this.queue.find(item => item.id === id);
    if (!item?.interrupted || this.busy) return;
    if (reviewKey(item) !== key) throw new ActionFailure('This request changed. Review it again before allowing a retry.');
    item.interrupted = false; this.saveWork(); this.changed();
  }
  /** Phone recovery can only reduce authority, including for requests originally queued locally. */
  async recoverRemote(action: 'resume' | 'remove' | 'retry', id: string | undefined, ceiling: 'ask' | 'auto') {
    if (this.busy) throw new ActionFailure('Stop or finish this chat before recovering queued work.');
    if (action === 'remove') { if (id) this.removeQueued(id); return; }
    for (const item of this.queue) { item.modeCeiling = clampMode(item.modeCeiling ?? ceiling, ceiling); item.mode = clampMode(item.mode, item.modeCeiling); }
    if (action === 'retry') { const item = this.queue.find(item => item.id === id); if (item) this.allowRetry(item.id, reviewKey(item)); return; }
    if (this.queue.some(item => item.interrupted)) throw new ActionFailure('Review interrupted requests and allow a retry or remove them before resuming.');
    this.cancelLimitWait(); this.saveWork(); this.queuePaused = false; this.changed();
    void this.drain().catch(error => this.recoveryProblem(error instanceof Error ? error.message : String(error)));
  }
  get snapshot(): HistorySnapshot {
    return { format: 'jarvis-chat', version: 1, id: this.archiveId, title: this.conversation?.title ?? this.handoff?.title ?? title((this.earlier.find(item => item.kind === 'user') ?? this.entries.find(item => item.kind === 'user'))?.text ?? ''),
      workspace: this.cwd, agent: this.agent, source: this.historySource, updatedAt: Date.now(), entries: [...this.earlier, ...this.entries],
      ...(this.conversation ? { conversation: this.conversation } : {}) };
  }
  restore(saved: HistorySnapshot) {
    this.idle();
    this.clearPromptCache();
    this.archiveId = saved.id; this.historySource = saved.source; this.agent = saved.agent;
    const all = inactiveEntries(saved.entries as Entry[]).map(entry => entry.kind === 'thinking' && !entry.text ? { ...entry, text: NO_REASONING } : entry);
    this.visibleLimit = MAX_ENTRIES; this.earlier = all.slice(0, -MAX_ENTRIES); this.entries = all.slice(-MAX_ENTRIES);
    this.next = all.reduce((latest, item) => Math.max(latest, /^e\d+$/.test(item.id) ? Number(item.id.slice(1)) : 0), this.next);
    this.conversation = saved.workspace === this.cwd ? saved.conversation : undefined;
    const said = this.entries.filter((entry): entry is Extract<Entry, { kind: 'user' | 'assistant' }> => entry.kind === 'user' || entry.kind === 'assistant' && !entry.workerId);
    this.handoff = !this.conversation && said.length ? { text: handoffText(this.agents[saved.agent].label, said), title: saved.title } : undefined;
    this.memory.remember(this.agent, this.conversation);
    this.publish({ type: 'entries', entries: this.entries }); this.changed();
  }

  loadEarlier() {
    this.entries = [...this.earlier.splice(-100), ...this.entries]; this.visibleLimit = Math.max(this.visibleLimit, this.entries.length);
    this.publish({ type: 'entries', entries: this.entries }); this.changed();
  }

  /** Reopens the conversation last used with the current agent in this workspace. */
  open(): Promise<void> { return this.select(this.memory.conversation(this.agent)); }

  /**
   * With a conversation on screen, the other agent continues it: the transcript stays, and the next request carries
   * what was said so far. With nothing on screen, the agent's own last conversation reopens.
   */
  async setAgent(agent: AgentId): Promise<void> {
    if (agent === this.agent) return;
    this.idle();
    const from = this.agents[this.agent].label;
    const said = this.entries.filter((entry): entry is Extract<Entry, { kind: 'user' | 'assistant' }> => entry.kind === 'user' || entry.kind === 'assistant' && !entry.workerId);
    this.agent = agent;
    if (!said.length) { await this.select(this.memory.conversation(agent)); return; }
    this.clearPromptCache();
    this.handoff = { text: handoffText(from, said), title: this.conversation?.title ?? title(said[0]!.text) };
    this.conversation = undefined;
    this.add({ kind: 'divider', id: this.id(), text: `${this.agents[agent].label} continues from here` });
    this.changed();
  }
  setMode(mode: Mode) {
    this.mode = mode;
    if (this.busy && this.abort && !this.abort.signal.aborted) {
      // The adapter's sandbox is fixed for this turn. Resolve its approval callbacks here,
      // without interrupting the run or persisting an "always allow" rule in the CLI.
      this.allowRunPermissions = clampMode(mode, this.runCeiling) === 'full';
      if (this.allowRunPermissions) for (const id of [...this.asks.keys()]) {
        const entry = this.entries.find(entry => entry.id === id);
        if (entry?.kind === 'ask' && entry.ask.kind === 'permission') this.answer(id, { kind: 'permission', decision: 'allow' });
      }
    }
    this.changed();
  }

  async select(conversation: ConversationRef | undefined): Promise<void> {
    this.idle();
    this.clearPromptCache();
    this.handoff = undefined;
    this.archiveId = randomUUID(); this.historySource = 'jarvis';
    this.conversation = conversation;
    this.memory.remember(this.agent, conversation);
    this.entries = []; this.earlier = []; this.visibleLimit = MAX_ENTRIES;
    this.publish({ type: 'entries', entries: this.entries });
    this.changed();
    if (!conversation) return;
    this.status = 'Loading conversation…'; this.changed();
    try {
      const messages = await this.agents[this.agent].history(this.cwd, conversation.id);
      if (this.conversation !== conversation) return;
      const mapped = messages.map((message): Entry => message.role === 'user'
        ? { kind: 'user', id: this.id(), text: message.text, attachments: [], history: true, ...(message.id ? { promptId: message.id } : {}) }
        : { kind: 'assistant', id: this.id(), text: message.text, history: true });
      this.earlier = mapped.slice(0, -HISTORY); this.entries = mapped.slice(-HISTORY);
      this.publish({ type: 'entries', entries: this.entries });
    } catch (error) {
      if (this.conversation === conversation) this.notice(`Could not load this conversation's history. You can still continue it. ${error instanceof Error ? error.message : ''}`, 'error');
    } finally {
      if (this.conversation === conversation) { this.status = undefined; this.changed(); }
    }
  }

  /** A different conversation or handoff cannot reuse the previous conversation's cache statistics. */
  private clearPromptCache() {
    for (const usage of Object.values(this.usage)) if (usage) delete usage.cache;
  }

  attach(attachment: Attachment) {
    this.attachments = withAttachment(this.attachments, attachment);
    this.changed();
  }
  detach(id: string) { this.attachments = this.attachments.filter(item => item.id !== id); this.changed(); }

  /** Phone requests carry their own attachments, preserve composer drafts, and run within their mode ceiling. */
  async send(text: string, voice = false, options?: RunOptions, remote?: RemoteRequest): Promise<void> {
    if (this.disposed) throw new ActionFailure('This chat is closed.');
    if (!text.trim() && !(remote ? remote.attachments?.length : this.attachments.length)) return;
    if (this.queue.length >= 10) throw new ActionFailure('The queue is full (10 requests). Remove a queued request before sending another.');
    if (!this.busy && !this.queue.length) this.queuePaused = false;
    this.queue.push({ id: this.id(), text: text.trim(), attachments: remote ? structuredClone(remote.attachments ?? []) : this.attachments, voice, mode: clampMode(this.mode, remote?.modeCeiling),
      options: structuredClone({ ...this.execution?.(), ...options }), ...(remote ? { via: remote.via, modeCeiling: remote.modeCeiling, ...(remote.unattended ? { unattended: true, ...(remote.allow ? { allow: remote.allow } : {}) } : {}) } : {}) });
    try { this.saveWork(); } catch (error) { this.queue.pop(); this.queuePaused = true; throw error; }
    if (!remote) this.attachments = [];
    this.changed();
    await this.drain();
  }

  /**
   * Edits a sent prompt, as in ChatGPT: the transcript is cut back to just before that prompt and the new text is sent
   * in its place. When the agent can, it branches its conversation at that point, so the original conversation stays
   * as it was; otherwise the new conversation starts with the earlier messages as text. This chat's previous version
   * stays in History. Files changed after that prompt are not touched. Attachments are not sent again.
   */
  async editSent(id: string, text: string, options?: RunOptions): Promise<void> {
    if (this.disposed) throw new ActionFailure('This chat is closed.');
    this.idle();
    const entry = this.entries.find(item => item.id === id);
    if (entry?.kind !== 'user' || entry.workerId) throw new ActionFailure('That message can no longer be edited.');
    const trimmed = text.trim();
    if (!trimmed) throw new ActionFailure('Write the new prompt, or cancel the edit.');
    const agent = this.agents[this.agent];
    const name = this.conversation?.title ?? this.handoff?.title ?? title(trimmed);
    /** Set when the agent branched: the new conversation, or undefined when nothing came before the prompt. */
    let branched: { conversation: ConversationRef | undefined } | undefined;
    if (this.conversation && entry.promptId && agent.branch) {
      this.status = 'Branching the conversation…'; this.changed();
      try {
        const forked = await agent.branch(this.cwd, this.conversation.id, entry.promptId);
        branched = { conversation: forked ? { id: forked, title: name } : undefined };
      } catch (error) {
        this.notice(`${agent.label} could not branch its conversation at that prompt, so the edited prompt starts a new conversation that carries the earlier messages as text. ${error instanceof Error ? error.message : ''}`.trim(), 'info');
      } finally { this.status = undefined; this.changed(); }
    }
    // Something may have been sent while the branch was made.
    this.idle();
    const index = this.entries.findIndex(item => item.id === id);
    if (index < 0) throw new ActionFailure('That message can no longer be edited.');
    const kept = [...this.earlier, ...this.entries.slice(0, index)];
    this.clearPromptCache();
    // A new archive id: the version before the edit stays in History under its own.
    this.archiveId = randomUUID();
    if (branched) { this.conversation = branched.conversation; this.handoff = undefined; }
    else {
      const said = kept.filter((item): item is Extract<Entry, { kind: 'user' | 'assistant' }> => item.kind === 'user' || item.kind === 'assistant' && !item.workerId);
      this.conversation = undefined;
      this.handoff = said.length ? { text: handoffText(agent.label, said), title: name } : undefined;
    }
    this.memory.remember(this.agent, this.conversation);
    this.entries = this.entries.slice(0, index);
    this.publish({ type: 'entries', entries: this.entries });
    this.add({ kind: 'divider', id: this.id(), text: 'Prompt edited · the earlier version is in History' });
    this.queuePaused = false;
    this.queue.push({ id: this.id(), text: trimmed, attachments: [], voice: false, mode: this.mode, options: structuredClone({ ...this.execution?.(), ...options }) });
    try { this.saveWork(); } catch (error) { this.queue.pop(); this.queuePaused = true; throw error; }
    this.changed();
    await this.drain();
  }

  removeQueued(id: string) {
    if (this.steering?.id === id) return;
    this.queue = this.queue.filter(item => item.id !== id);
    this.saveWork();
    if (!this.queue.length) this.cancelLimitWait();
    this.changed();
  }
  /** Opens a queued request for editing. Until it is saved or cancelled the queue does not pass it, so order is kept. */
  editQueued(id: string) {
    const item = this.queue.find(item => item.id === id);
    if (!item) throw new ActionFailure('That request has already been sent.');
    if (this.steering?.id === id) throw new ActionFailure('This request is being sent now.');
    if (item.editing) return;
    item.editing = { text: item.text, attachments: item.attachments };
    this.saveWork();
    this.changed();
  }
  attachQueued(id: string, attachment: Attachment) {
    const item = this.edited(id);
    item.attachments = withAttachment(item.attachments, attachment);
    this.saveWork();
    this.changed();
  }
  detachQueued(id: string, attachmentId: string) {
    const item = this.edited(id);
    item.attachments = item.attachments.filter(file => file.id !== attachmentId);
    this.saveWork();
    this.changed();
  }
  async saveQueued(id: string, text: string): Promise<void> {
    const item = this.edited(id);
    const trimmed = text.trim();
    if (!trimmed && !item.attachments.length) throw new ActionFailure('Add some text or an attachment, or remove the queued request instead.');
    // An enhanced prompt kept from a usage-limit retry described the old words.
    if (trimmed !== item.editing!.text) delete item.request;
    item.text = trimmed; delete item.editing;
    this.saveWork();
    this.changed();
    await this.drain();
  }
  async cancelQueued(id: string): Promise<void> {
    const item = this.queue.find(item => item.id === id);
    if (!item?.editing) return;
    item.text = item.editing.text; item.attachments = item.editing.attachments; delete item.editing;
    this.saveWork();
    this.changed();
    await this.drain();
  }
  private edited(id: string): Queued {
    const item = this.queue.find(item => item.id === id);
    if (!item) throw new ActionFailure('That request has already been sent.');
    if (!item.editing) throw new ActionFailure('Open the queued request for editing first.');
    return item;
  }
  /** Reserve the item until the adapter confirms delivery, so a finishing run cannot dequeue it twice. */
  async forceQueued(id: string): Promise<void> {
    const item = this.queue.find(item => item.id === id);
    if (!item || this.steering || item.editing) return;
    this.clampRemote(item);
    if (item.interrupted) throw new ActionFailure('Review this interrupted request and allow its retry first.');
    let release!: () => void;
    this.steering = { id, settled: new Promise(resolve => { release = resolve; }) };
    this.changed();
    const active = this.activeRun;
    try {
      // A crash between steering and acknowledgement must not silently resend this message.
      if (active) { item.interrupted = true; this.saveWork(); }
      const agent = this.agents[this.agent];
      const result = active && !active.abort.signal.aborted && clampMode(active.mode, item.modeCeiling) === active.mode
        ? await untilAborted(Promise.resolve(agent.steer?.({ ...item.options, text: [item.text, ...item.attachments.map(file => file.content)].filter(Boolean).join('\n\n'),
          images: item.attachments.flatMap(file => file.image ? [file.image] : []), voice: item.voice, cwd: this.cwd, mode: active.mode })), active.abort.signal) ?? 'unavailable'
        : 'idle';
      if (this.disposed) return;
      if (result === 'sent') {
        this.queue = this.queue.filter(queued => queued !== item);
        this.add({ kind: 'user', id: this.id(), text: item.text, attachments: item.attachments.map(file => file.label), ...(item.via ? { via: item.via } : {}), ...(item.voice ? { voice: true } : {}) });
      } else if (active?.abort.signal.aborted) {
        item.interrupted = true;
        this.notice('The run was stopped. Your message is still queued.', 'info');
      } else {
        delete item.interrupted;
        item.forced = true;
        this.queue = [item, ...this.queue.filter(queued => queued !== item)];
        if (result === 'resume' && active) {
          item.continuation = true; item.mode = active.mode;
          item.options = { ...active.options, skills: item.options.skills ?? [] };
        } else if (this.busy || active) this.notice('Live delivery is unavailable or the turn has ended. This message will run next in the same conversation.', 'info');
        // Explicit Send now also starts a selected item from an idle, paused queue.
        if (!active) this.queuePaused = false;
      }
    } catch (error) {
      if (item.interrupted) this.queuePaused = true;
      if (!this.disposed) this.notice(active?.abort.signal.aborted ? 'The run was stopped before delivery was confirmed. Your message is still queued.'
        : `Could not confirm Send now. Your message is still queued. ${error instanceof Error ? error.message : String(error)}`, active?.abort.signal.aborted ? 'info' : 'error');
    } finally {
      this.steering = undefined; release(); this.saveWork(); this.changed();
    }
    await this.drain();
  }
  async resumeQueue() {
    if (this.queue.some(item => item.interrupted)) throw new ActionFailure('Review interrupted requests and allow a retry or remove them before resuming.');
    this.cancelLimitWait(); this.saveWork(); this.queuePaused = false; this.changed(); await this.drain();
  }
  private async drain(): Promise<void> {
    if (this.draining || this.queuePaused) return;
    this.draining = true;
    try {
      while (this.queue.length && !this.queuePaused) {
        if (this.steering) await this.steering.settled;
        // The next request is open in the editor: wait for Save or Cancel rather than send it half edited or out of order.
        if (!this.queue.length || this.queuePaused || this.queue[0]!.editing || this.queue[0]!.interrupted) break;
        const next = this.queue.shift()!;
        this.journalActive = next;
        try { this.saveWork(); }
        catch (error) { this.journalActive = undefined; this.queue.unshift(next); this.queuePaused = true; this.changed(); throw error; }
        const outcome = await this.runTurn(next);
        this.journalActive = undefined;
        if (this.disposed) break;
        if (outcome === 'failed' && next.forced) {
          // A failed continuation must not consume the user's only in-memory copy of their attachments.
          this.queue.unshift(next); this.changed();
        }
        try { this.saveWork(); }
        catch (error) { this.queuePaused = true; this.recoveryProblem(error instanceof Error ? error.message : String(error)); break; }
      }
    } finally { this.draining = false; }
  }

  /** On a usage limit, records on the item what a retry needs and returns the limit error. */
  private async runTurn(item: Queued): Promise<'completed' | 'failed' | UsageLimitReached> {
    this.clampRemote(item);
    const { text, attachments, voice, mode, options, continuation = false, via } = item;
    this.cancelLimitWait();
    const user: Extract<Entry, { kind: 'user' }> = { kind: 'user', id: this.id(), text: text.trim(), attachments: attachments.map(item => item.label), ...(via ? { via } : {}), ...(voice ? { voice: true } : {}) };
    const recent = this.recent();
    this.add(user);
    this.turnUser = user.id; this.background = [];
    const agent = this.agents[this.agent];
    const abort = new AbortController();
    this.abort = abort; this.busy = true; this.runCeiling = item.modeCeiling; this.runAllow = item.unattended ? item.allow : undefined; this.allowRunPermissions = mode === 'full'; this.status = 'On it…'; this.changed();
    const first = text.trim() || attachments[0]?.label || '';
    let outcome: 'completed' | 'failed' | UsageLimitReached = 'failed';
    let sent: string | undefined;
    let progressed = false;
    const workers = new Set<string>();
    let checkpoint: { finish(): Promise<void>; notice?: string } | undefined;
    let executionWork: Promise<void> | undefined; let executionSettled = false;
    try {
      await untilAborted(agent.check(), abort.signal);
      abort.signal.throwIfAborted();
      let request = item.request ?? text.trim();
      if (!continuation && item.request === undefined && this.refiner && this.refiner.mode !== 'off' && worthRefining(request)) {
        // A remote request is enhanced without the review step: nobody at the desktop may be there to review it.
        const chosen = await this.enhance(user, attachments, recent, voice, mode, abort.signal, !!via);
        if (chosen === undefined) { this.queuePaused = true; return 'failed'; }
        request = chosen;
        this.status = `Handing it to ${agent.label}…`; this.changed();
      }
      sent = request;
      item.request = request; this.saveWork();
      const continuationNote = continuation && !/^[/!$]/.test(request.trimStart()) ? 'Continue the in-progress task using the work already done, applying this user update:' : '';
      const prompt = [this.handoff?.text, continuationNote, request, ...attachments.map(item => item.content)].filter(Boolean).join('\n\n');
      const images = attachments.flatMap(item => item.image ? [item.image] : []);
      try { checkpoint = await this.beforeTurn?.(text); if (checkpoint?.notice) this.notice(checkpoint.notice, 'info'); }
      catch (error) { item.request = request; if (!item.forced) this.queue.unshift(item); throw error; }
      abort.signal.throwIfAborted();
      this.activeRun = { abort, mode, options };
      // An unattended turn tells the agent so: its requests must reach Jarvis's refusal list instead of being allowed outright.
      executionWork = agent.run({ ...options, text: prompt, mode, cwd: this.cwd, ...(this.runCeiling === 'full' && mode === 'full' ? { unattended: true } : {}), ...(images.length ? { images } : {}), ...(voice ? { voice } : {}), ...(this.conversation ? { conversationId: this.conversation.id } : {}) }, {
        emit: event => {
          if (abort.signal.aborted) return;
          if (event.type === 'worker') workers.add(`worker:${event.id}`);
          if (event.type === 'text' || event.type === 'textDone' || event.type === 'tool') progressed = true;
          this.apply(event, first);
        },
        ask: (ask, signal) => this.ask(ask, signal),
      }, abort.signal);
      void executionWork.then(() => { executionSettled = true; }, () => { executionSettled = true; });
      await untilAborted(executionWork, abort.signal);
      outcome = 'completed';
    } catch (error) {
      this.queuePaused = true;
      if (abort.signal.aborted) this.notice('Stopped. Anything already changed stays as it is.', 'info');
      else if (error instanceof UsageLimitReached) {
        outcome = error;
        if (sent !== undefined) item.request = sent;
        // Work the agent already did stays in the session; the retry picks it up rather than starting over.
        if (progressed) item.continuation = true;
        // Publish the failure while this turn is still busy, so observers and notifications see its real outcome.
        this.queue.unshift(item); this.waitForLimit(error);
      } else {
        if (!executionWork && !this.queue.includes(item) && !item.forced) this.queue.unshift(item);
        this.notice(error instanceof ActionFailure ? error.message : `Something went wrong: ${error instanceof Error ? error.message : String(error)}`, 'error');
      }
    } finally {
      try {
        if (checkpoint && executionWork && !executionSettled) {
          // Stop returns promptly, but the lease remains until the provider actually winds down.
          const pending = checkpoint;
          void executionWork.catch(() => {}).then(() => pending.finish()).catch(error => this.notice(`Checkpoint unavailable: ${String(error)}`, 'error'));
        } else await checkpoint?.finish();
      }
      catch (error) { this.notice(`Checkpoint could not be completed: ${error instanceof Error ? error.message : String(error)}. Restoration is unavailable for this task.`, 'error'); }
      for (const entry of this.entries) if (entry.kind === 'thinking' && !entry.text) this.replace({ ...entry, text: NO_REASONING });
      for (const entry of this.entries) if (entry.kind === 'worker' && entry.status === 'running' && workers.has(entry.id)) {
        this.replace({ ...entry, status: 'unknown', result: entry.result || 'The provider did not report completion before this run ended. Live updates are no longer available.' });
      }
      if (this.activeRun?.abort === abort) this.activeRun = undefined;
      if (this.abort === abort) { this.abort = undefined; this.busy = false; this.runCeiling = undefined; this.runAllow = undefined; this.allowRunPermissions = false; this.status = undefined; this.enhancing = false; this.turnUser = undefined; this.background = []; }
      this.expireAsks();
      this.changed();
    }
    return outcome;
  }

  /** Pauses the queue until the limit resets. With a known reset time the queue resumes by itself shortly after it. */
  private waitForLimit(error: UsageLimitReached) {
    this.cancelLimitWait();
    const at = error.resetsAt ?? limitResetsAt(this.usage[this.agent]);
    const others = this.queue.length - 1;
    const kept = others ? `This request and ${others} queued ${others === 1 ? 'request are' : 'requests are'} kept` : 'This request is kept in the queue';
    if (at && at > Date.now()) {
      const timer = setTimeout(() => {
        this.limitWait = undefined;
        void this.resumeQueue().catch(error => this.recoveryProblem(error instanceof Error ? error.message : String(error)));
      }, Math.min(at - Date.now() + LIMIT_GRACE, 2 ** 31 - 1));
      timer.unref?.();
      this.limitWait = { at, timer };
      this.notice(`${error.message} ${kept} and will send after the limit resets at ${clock(at)}. Choose Resume to try sooner, or remove ${others ? 'them' : 'it'} to cancel.`, 'error');
    } else {
      this.notice(`${error.message} ${kept}. Choose Resume once the limit resets, or remove ${others ? 'them' : 'it'} to cancel.`, 'error');
    }
    this.changed();
  }
  /** Accounts are changing: a queue waiting for a limit reset must not start halfway through, so it waits for Resume instead. */
  holdQueue() {
    if (!this.limitWait) return;
    this.cancelLimitWait();
    this.notice('The account is changing, so the queue will not resume by itself. Choose Resume to send the queued requests.', 'info');
    this.changed();
  }
  private cancelLimitWait() { if (this.limitWait) { clearTimeout(this.limitWait.timer); this.limitWait = undefined; } }

  stop() { this.cancelLimitWait(); this.queuePaused = true; this.abort?.abort(); this.expireAsks(); this.changed(); }

  /** Rewrites the request into a clearer prompt. Returns what to send, or undefined when the user cancels in review. */
  private async enhance(user: Extract<Entry, { kind: 'user' }>, attachments: Attachment[], recent: Entry[], voice: boolean, mode: Mode, signal: AbortSignal, remote = false): Promise<string | undefined> {
    const refiner = this.refiner!;
    const review = refiner.mode === 'review' && !remote;
    this.enhancing = true; this.status = 'Sharpening your request…'; this.changed();
    let refined;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(refiner.timeoutMs ?? REFINE_TIMEOUT)]);
    try {
      refined = await untilAborted(refiner.refine({ text: user.text, voice, executor: this.agent, mode, cwd: this.cwd, workspace: this.workspace,
        attachments: attachments.map(({ label, content, image }) => ({ label, content, ...(image ? { image } : {}) })),
        recent: recent.flatMap(entry => entry.kind === 'user' || entry.kind === 'assistant' && !entry.workerId ? [{ role: entry.kind, text: entry.kind === 'user' ? entry.refined ?? entry.text : entry.text }] : []) }, limit), limit);
    } catch (error) {
      if (signal.aborted) throw error;
      this.notice(limit.aborted ? 'Enhancing took too long, so your words were sent as written.' : `Could not enhance the prompt, so it was sent as written. ${error instanceof Error ? error.message : ''}`.trim(), 'info');
      return user.text;
    } finally { this.enhancing = false; }
    if (refined.text.trim() === user.text) return user.text;
    let text = refined.text;
    if (review) {
      const answer = await this.ask({ kind: 'refine', original: user.text, refined: refined.text, by: refined.by }, signal);
      if (answer.kind !== 'refine' || answer.send === 'cancel') { if (!signal.aborted) this.notice('Not sent. Edit your request and send it again.', 'info'); return undefined; }
      if (answer.send === 'original') return user.text;
      text = answer.text?.trim() || refined.text;
    }
    this.replace({ ...user, refined: text, refinedBy: refined.by });
    return brief(text, user.text);
  }
  private recent(): Entry[] {
    return this.entries.filter(entry => entry.kind === 'user' || entry.kind === 'assistant' && !entry.workerId).slice(-RECENT);
  }

  answer(id: string, answer: Answer) {
    const resolve = this.asks.get(id);
    const entry = this.entries.find(item => item.id === id);
    if (!resolve || entry?.kind !== 'ask') return;
    this.asks.delete(id);
    const updated: Entry = { ...entry, state: 'answered', answer };
    this.replace(updated);
    if (!this.asks.size) { this.status = 'Working…'; this.changed(); }
    resolve(answer);
  }

  dispose() { this.disposed = true; this.queue = []; this.stop(); for (const agent of Object.values(this.agents)) agent.dispose(); this.journal?.dispose?.(); }

  private apply(event: AgentEvent, first: string) {
    // Provider IDs can overlap between the main agent and its workers.
    const workerId = event.workerId;
    if (workerId && 'id' in event) event = { ...event, id: `${workerId}:${event.id}` };
    switch (event.type) {
      case 'worker': {
        const entry: Entry = { ...event, kind: 'worker', id: `worker:${event.id}` };
        const previous = this.entries.find(item => item.id === entry.id);
        if (previous?.kind === 'worker') this.replace({ ...previous, ...entry }); else this.add(entry);
        break;
      }
      case 'session':
        if (this.conversation?.id !== event.id) {
          this.conversation = { id: event.id, title: this.conversation?.title ?? this.handoff?.title ?? title(first) };
          this.handoff = undefined;
          this.memory.remember(this.agent, this.conversation);
          try { this.saveWork(); } catch (error) { this.stop(); throw error; }
          this.changed();
        }
        break;
      case 'thinking': {
        const entry = this.entries.find(item => item.id === event.id);
        if (entry?.kind === 'thinking') { entry.text += event.delta; this.publish({ type: 'append', id: event.id, delta: event.delta }); }
        else this.add({ kind: 'thinking', id: event.id, text: event.delta, ...(workerId ? { workerId } : {}) });
        this.status = 'Thinking…'; this.changed();
        break;
      }
      case 'thinkingDone': {
        const entry: Entry = { kind: 'thinking', id: event.id, text: event.text || NO_REASONING, ...(workerId ? { workerId } : {}) };
        if (this.entries.some(item => item.id === event.id)) this.replace(entry); else if (event.text.trim()) this.add(entry);
        break;
      }
      case 'text': {
        const entry = this.entries.find(item => item.id === event.id);
        if (entry?.kind === 'assistant') { entry.text += event.delta; this.publish({ type: 'append', id: event.id, delta: event.delta }); }
        else this.add({ kind: 'assistant', id: event.id, text: event.delta, ...(workerId ? { workerId } : {}) });
        if (this.status !== 'Writing back…') { this.status = 'Writing back…'; this.changed(); }
        break;
      }
      case 'textDone': {
        const entry = this.entries.find(item => item.id === event.id);
        if (entry?.kind === 'assistant') this.replace({ ...entry, text: event.text }); else this.add({ kind: 'assistant', id: event.id, text: event.text, ...(workerId ? { workerId } : {}) });
        break;
      }
      case 'tool': {
        const entry = this.entries.find(item => item.id === event.id);
        const base = entry?.kind === 'tool' ? entry : { kind: 'tool' as const, id: event.id, title: 'Tool', status: event.status, ...(workerId ? { workerId } : {}) };
        const merged: Entry = { ...base, status: event.status,
          ...(event.title ? { title: event.title } : {}), ...(event.detail ? { detail: event.detail } : {}), ...(event.output !== undefined ? { output: event.output } : {}) };
        if (entry) this.replace(merged); else this.add(merged);
        this.status = event.status === 'running' ? `${doing(merged.title)}${merged.detail ? ` ${merged.detail}` : ''}…` : 'Working…';
        this.changed();
        break;
      }
      case 'status':
        this.status = event.text; this.changed();
        break;
      case 'usage':
        this.usage[this.agent] = mergeUsage(this.usage[this.agent], event.usage); this.changed();
        break;
      case 'done':
        this.add({ kind: 'done', id: this.id(), text: event.summary ? `Done in ${event.summary}` : 'Done' });
        break;
      case 'prompt': {
        const entry = this.entries.find(item => item.id === this.turnUser);
        if (entry?.kind === 'user') this.replace({ ...entry, promptId: event.id });
        break;
      }
      case 'background': {
        const labels = event.tasks.map(task => task.label);
        if (labels.length && !this.background.length) {
          const agent = this.agents[this.agent].label;
          this.notice(`${agent} replied, and left ${labels.length === 1 ? 'background work' : `${labels.length} background tasks`} running: ${labels.join('; ')}. `
            + `${agent} continues by itself when ${labels.length === 1 ? 'it finishes' : 'they finish'}, so this chat stays busy and queued requests wait. `
            + 'Send now or Stop ends the wait and stops that work.', 'info');
        }
        this.background = labels;
        this.status = labels.length ? `Waiting for ${labels.length === 1 ? labels[0] : `${labels.length} background tasks`}…` : 'Working…';
        this.changed();
        break;
      }
    }
  }

  private ask(ask: Ask, signal: AbortSignal): Promise<Answer> {
    if (ask.kind === 'permission' && this.allowRunPermissions && !signal.aborted && this.abort && !this.abort.signal.aborted) {
      // Unattended background work (an Autopilot allowed to run commands) still never crosses this line for you.
      const refusal = this.runCeiling === 'full' ? unattendedRefusal(ask, this.cwd, this.runAllow) : undefined;
      if (refusal) { this.notice(`Jarvis refused "${clip(ask.title, 160)}": ${refusal}.`, 'info'); return Promise.resolve({ kind: 'permission', decision: 'deny' }); }
      return Promise.resolve({ kind: 'permission', decision: 'allow' });
    }
    const id = this.id();
    this.add({ kind: 'ask', id, ask, state: 'pending' });
    this.status = 'Waiting for you'; this.changed();
    return new Promise(resolve => {
      const expire = () => {
        if (!this.asks.delete(id)) return;
        const entry = this.entries.find(item => item.id === id);
        if (entry?.kind === 'ask') this.replace({ ...entry, state: 'expired' });
        resolve(declined(ask));
      };
      this.asks.set(id, answer => { signal.removeEventListener('abort', expire); resolve(answer); });
      signal.addEventListener('abort', expire, { once: true });
      if (signal.aborted) expire();
    });
  }
  private expireAsks() {
    for (const [id, resolve] of [...this.asks]) {
      this.asks.delete(id);
      const entry = this.entries.find(item => item.id === id);
      if (entry?.kind === 'ask') this.replace({ ...entry, state: 'expired' });
      resolve(entry?.kind === 'ask' ? declined(entry.ask) : { kind: 'permission', decision: 'deny' });
    }
  }
  private idle() { if (this.busy || this.queue.length) throw new ActionFailure('Stop the current request and remove queued requests first.'); }
  private notice(text: string, tone: 'info' | 'error') { this.add({ kind: 'notice', id: this.id(), text, tone }); }
  private add(entry: Entry) {
    this.entries.push(entry);
    if (this.entries.length > this.visibleLimit) { this.earlier.push(...this.entries.splice(0, this.entries.length - this.visibleLimit)); this.publish({ type: 'entries', entries: this.entries }); }
    else this.publish({ type: 'entry', entry });
  }
  private replace(entry: Entry) {
    const index = this.entries.findIndex(item => item.id === entry.id);
    if (index >= 0) this.entries[index] = entry;
    this.publish({ type: 'entry', entry });
  }
  private changed() { this.publish({ type: 'state', state: this.state }); }
  private id() { return `e${++this.next}`; }
}
