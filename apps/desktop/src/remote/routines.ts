import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AgentId } from '../../../vscode/src/agents/types.js';
import type { UnattendedAllow } from '../../../vscode/src/unattended.js';
import type { DesktopState } from '../platform.js';
import type { JsonFile } from '../store.js';
import type { Pairing } from './bridge.js';
import type { Outbox } from './outbox.js';
import { describeSchedule, missedBetween, next, upcoming, validSchedule, type Schedule } from './schedule.js';
export { duration, interval } from './schedule.js';

export type RoutineMode = 'ask' | 'auto' | 'plan';
/** once: after an outage, run one catch-up and record what was missed. skip: record the miss and wait for the next slot. */
export type CatchUp = 'once' | 'skip';
/** always: every result. changes: only meaningful changes since the last delivered report. failures: only failed or interrupted runs. */
export type Notify = 'always' | 'changes' | 'failures';
export type RunStatus = 'running' | 'done' | 'failed' | 'stopped' | 'interrupted' | 'missed' | 'unchanged';
export interface RunRecord {
  id: string; trigger: 'schedule' | 'manual' | 'catch-up'; startedAt: number; endedAt?: number; status: RunStatus;
  summary?: string; missed?: number; reason?: string; lateMs?: number; delivered?: boolean;
}
export interface Routine {
  id: string; name: string; repository: string; repositoryPath: string; prompt: string; agent: AgentId; mode: RoutineMode;
  owner: Pick<Pairing, 'userId' | 'chatId'>; enabled: boolean; nextAt: number;
  schedule: Schedule; catchUp: CatchUp; notify: Notify; destinations: string[]; timeoutMinutes: number;
  lastAt?: number; status?: 'running' | 'done' | 'failed' | 'stopped' | 'interrupted';
  runs?: RunRecord[];
  /** Change-aware jobs: the last delivered result (bounded) and its fingerprint. */
  lastReport?: string; lastDigest?: string;
  /** Before 0.12: an undelivered report and the elapsed interval. Migrated on load. */
  pendingReport?: string; intervalMs?: number;
}
/** What a separate agent session needs: routines and mission steps both run through it. */
/** full: an unattended Autopilot turn whose own requests Jarvis approves (within the refusal list); only set locally. */
/** allow: what an Autopilot's owner permitted beyond the unattended refusal list (full mode only). */
export type SessionTask = Pick<Routine, 'id' | 'name' | 'agent' | 'prompt'> & { mode: RoutineMode | 'full'; allow?: UnattendedAllow };
export type RoutineInput = Pick<Routine, 'name' | 'repository' | 'repositoryPath' | 'prompt' | 'agent' | 'mode' | 'schedule'> & Partial<Pick<Routine, 'catchUp' | 'notify' | 'destinations' | 'timeoutMinutes'>>;
export type RoutineConfig = Partial<Pick<Routine, 'agent' | 'mode' | 'prompt' | 'schedule' | 'catchUp' | 'notify' | 'destinations' | 'timeoutMinutes'>>;
interface RoutineHost {
  state: JsonFile<DesktopState>; pairing(): Pairing | undefined; available(): boolean;
  run(task: Routine, signal: AbortSignal): Promise<string>;
  outbox: Outbox;
  /** Another executor (a mission step) holds the single work slot. */
  blocked?(): boolean;
  now?(): number;
  /** A routine was created, changed, started or finished. */
  changed?(): void;
}
/** Late by more than this, a scheduled run counts as missed (the timer ticks every 15 s). */
export const GRACE_MS = 3 * 60_000;
export const NO_CHANGES = 'NO_CHANGES';
const HISTORY = 20;
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const took = (ms: number) => ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
const fingerprint = (text: string) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex');

/** One job at a time. Definitions, run history and undelivered results survive restarts; missed slots are never replayed in a burst. */
export class Routines {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: { id: string; abort: AbortController } | undefined;
  private ticking = false;
  get busy() { return !!this.active; }
  private readonly once = new Set<string>();
  private readonly now: () => number;
  private readonly startedAt: number;
  private lastTick: number | undefined;
  private blockedReason: string | undefined;
  constructor(private readonly host: RoutineHost) {
    this.now = host.now ?? Date.now;
    this.startedAt = this.now();
    for (const task of this.all()) {
      if (task.pendingReport) {
        host.outbox.enqueue({ source: task.name, owner: task.owner, destinations: ['telegram'], subject: `Jarvis routine ${task.name}`, text: task.pendingReport });
        delete task.pendingReport;
      }
      if (task.status !== 'running') continue;
      task.status = 'interrupted';
      const run = task.runs?.find(item => item.status === 'running');
      if (run) { run.status = 'interrupted'; run.endedAt = this.now(); run.reason = 'Jarvis stopped while this run was in progress. It was not rerun automatically.'; }
      this.reschedule(task, this.now());
      this.deliver(task, run, `Routine ${task.name} (${task.repository}) was interrupted when Jarvis stopped. It was not rerun automatically; check the repository before running it again.`, true);
    }
    void this.host.state.save();
  }
  private all(): Routine[] {
    const data = this.host.state.data.global.remoteRoutines;
    if (!Array.isArray(data)) { this.host.state.data.global.remoteRoutines = []; return []; }
    return data.filter((task): task is Routine => {
      if (!task || typeof task.id !== 'string' || typeof task.name !== 'string' || typeof task.repository !== 'string' || typeof task.repositoryPath !== 'string'
        || typeof task.prompt !== 'string' || task.prompt.length > 6000 || !Number.isFinite(task.nextAt) || !['claude', 'codex', 'gemini'].includes(task.agent)
        || !['ask', 'auto', 'plan'].includes(task.mode) || typeof task.owner?.userId !== 'string' || typeof task.owner?.chatId !== 'string') return false;
      // Migration from elapsed-interval routines (before 0.12).
      if (!task.schedule && Number.isFinite(task.intervalMs) && task.intervalMs >= 60_000) task.schedule = { kind: 'interval', everyMs: task.intervalMs };
      if (!validSchedule(task.schedule)) return false;
      delete task.intervalMs;
      task.catchUp = task.catchUp === 'skip' ? 'skip' : 'once';
      task.notify = ['changes', 'failures'].includes(task.notify) ? task.notify : 'always';
      task.destinations = Array.isArray(task.destinations) && task.destinations.length ? task.destinations.filter((item: unknown) => typeof item === 'string').slice(0, 6) : ['telegram'];
      task.timeoutMinutes = Number.isInteger(task.timeoutMinutes) && task.timeoutMinutes >= 1 && task.timeoutMinutes <= 240 ? task.timeoutMinutes : 30;
      return true;
    });
  }
  private owned(task: Routine): boolean { const me = this.host.pairing(); return !!me && me.userId === task.owner.userId && me.chatId === task.owner.chatId; }
  list(): Routine[] { return this.all().filter(task => this.owned(task)); }
  find(name: string): Routine { const task = this.list().find(item => item.name === name || item.id === name); if (!task) throw new Error('No such routine. Use /routine list.'); return task; }
  private validate(value: RoutineConfig) {
    if (value.schedule !== undefined && !validSchedule(value.schedule)) throw new Error('Use a schedule such as 1h, daily 08:00 or weekdays 09:00.');
    if (value.prompt !== undefined && (!value.prompt.trim() || value.prompt.length > 6000)) throw new Error('Use a nonempty task of at most 6000 characters.');
    if (value.timeoutMinutes !== undefined && (!Number.isInteger(value.timeoutMinutes) || value.timeoutMinutes < 1 || value.timeoutMinutes > 240)) throw new Error('Use a time limit from 1 to 240 minutes.');
    if (value.destinations !== undefined && (!value.destinations.length || value.destinations.length > 6)) throw new Error('Choose from one to six destinations.');
  }
  async create(input: RoutineInput): Promise<Routine> {
    const me = this.host.pairing();
    if (!me) throw new Error('Pair your phone first.');
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(input.name)) throw new Error('Use a short routine name containing lowercase letters, numbers and hyphens.');
    if (this.list().some(task => task.name === input.name)) throw new Error('That routine name already exists.');
    if (this.all().length >= 20) throw new Error('At most 20 routines can be saved. Remove an unused one first.');
    if (!input.prompt?.trim()) throw new Error('Use a nonempty task.');
    this.validate(input);
    const now = this.now();
    // Interval jobs start now (as before); calendar jobs wait for their first slot.
    const first = input.schedule.kind === 'interval' ? now : next(input.schedule, now);
    if (first === undefined) throw new Error('That time has already passed.');
    const task: Routine = { ...input, prompt: input.prompt.trim(), id: randomUUID(), owner: { userId: me.userId, chatId: me.chatId }, enabled: true, nextAt: first,
      catchUp: input.catchUp ?? 'once', notify: input.notify ?? 'always', destinations: input.destinations ?? ['telegram'], timeoutMinutes: input.timeoutMinutes ?? 30, runs: [] };
    this.host.state.data.global.remoteRoutines = [...this.all(), task]; await this.save(); return task;
  }
  private reschedule(task: Routine, from: number) {
    const at = next(task.schedule, from);
    if (at === undefined) { task.enabled = false; return; }
    task.nextAt = at;
  }
  async change(name: string, action: 'pause' | 'resume' | 'run' | 'stop' | 'remove'): Promise<void> {
    const task = this.find(name);
    if (action === 'pause' || action === 'stop') task.enabled = false;
    if (action === 'resume') {
      if (task.schedule.kind === 'once' && task.schedule.at <= this.now()) throw new Error('That one-time job has passed. Give it a new time first.');
      task.enabled = true; this.reschedule(task, this.now());
    }
    if (action === 'run') { if (this.active?.id === task.id || this.once.has(task.id)) throw new Error('That routine is already running or queued.'); this.once.add(task.id); }
    if (action === 'stop' || action === 'remove') { if (this.active?.id === task.id) this.active.abort.abort(); this.once.delete(task.id); }
    if (action === 'remove') { this.host.state.data.global.remoteRoutines = this.all().filter(item => item.id !== task.id); await this.host.outbox.drop(task.name); }
    await this.save();
  }
  async configure(name: string, value: RoutineConfig): Promise<void> {
    const task = this.find(name);
    if (this.active?.id === task.id) throw new Error('Stop the routine before changing its agent or mode.');
    this.validate(value);
    if (value.schedule && value.schedule.kind === 'once' && value.schedule.at <= this.now()) throw new Error('That time has already passed.');
    Object.assign(task, value);
    if (value.prompt !== undefined) { task.prompt = value.prompt.trim(); delete task.lastDigest; delete task.lastReport; }
    if (value.schedule !== undefined) { this.reschedule(task, this.now()); if (task.schedule.kind === 'once') task.enabled = task.enabled && task.schedule.at > this.now(); }
    await this.save();
  }
  start() { if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 15_000); this.timer.unref(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.active?.abort.abort(); this.once.clear(); }
  async pauseAll() { for (const task of this.all()) task.enabled = false; this.stop(); await this.save(); }
  private async save() { try { await this.host.state.save(); } finally { this.host.changed?.(); } }
  /** The next scheduled runs of every enabled job within `hours`: a dry-run preview of what will happen. */
  agenda(hours = 24): { at: number; task: Routine }[] {
    const now = this.now(); const end = now + hours * 3_600_000;
    const items = this.list().filter(task => task.enabled).flatMap(task => [task.nextAt, ...upcoming(task.schedule, task.nextAt, 4)].filter((at, index, all) => at <= end && all.indexOf(at) === index).slice(0, 5).map(at => ({ at: Math.max(at, now), task })));
    return items.sort((a, b) => a.at - b.at).slice(0, 30);
  }
  private record(task: Routine, run: RunRecord) { task.runs = [run, ...(task.runs ?? []).filter(item => item.id !== run.id)].slice(0, HISTORY); }
  private deliver(task: Routine, run: RunRecord | undefined, text: string, failure: boolean) {
    if (task.notify === 'failures' && !failure) return;
    this.host.outbox.enqueue({ source: task.name, ...(run ? { runId: run.id } : {}), owner: task.owner, destinations: task.destinations,
      subject: `Jarvis routine ${task.name}: ${run?.status ?? 'update'}`, text });
    if (run) run.delivered = true;
  }
  /** Why a scheduled slot passed without running. */
  private missReason(task: Routine, gap: number | undefined): string {
    if (this.startedAt > task.nextAt) return 'Jarvis was not running at the scheduled time.';
    if (gap !== undefined && gap > 90_000) return 'The host was asleep or suspended at the scheduled time.';
    return this.blockedReason ?? 'Another job or mission step was still running.';
  }
  private prompt(task: Routine): string {
    if (task.notify !== 'changes') return task.prompt;
    return `${task.prompt}\n\n[Jarvis scheduled job] Report only what changed since the previous report.${task.lastReport
      ? ` If nothing meaningful changed, reply with exactly ${NO_CHANGES} and nothing else.\nPrevious report:\n${task.lastReport}` : ' This is the first report, so summarize the current state.'}`;
  }
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const now = this.now(); const gap = this.lastTick === undefined ? undefined : now - this.lastTick; this.lastTick = now;
    try {
      await this.host.outbox.flush().catch(() => {});
      if (!this.host.available()) { this.blockedReason = 'Telegram was disconnected, so the job could not ask for approvals.'; return; }
      if (this.host.blocked?.()) { this.blockedReason = 'A mission step was running in the single work slot.'; return; }
      // Manual requests first, then the longest-overdue job, so a frequent job cannot starve the others.
      const task = this.list().filter(item => this.once.has(item.id) || (item.enabled && item.nextAt <= now))
        .sort((a, b) => (this.once.has(a.id) ? 0 : a.nextAt) - (this.once.has(b.id) ? 0 : b.nextAt))[0];
      if (!task) { this.blockedReason = undefined; return; }
      const manual = this.once.delete(task.id) && !(task.enabled && task.nextAt <= now);
      const late = manual ? 0 : now - task.nextAt;
      const run: RunRecord = { id: randomBytes(4).toString('hex'), trigger: manual ? 'manual' : 'schedule', startedAt: now, status: 'running' };
      if (late > GRACE_MS) {
        // The slot at nextAt plus every later slot that also passed.
        const missed = 1 + missedBetween(task.schedule, task.nextAt, now);
        const reason = this.missReason(task, gap);
        if (task.catchUp === 'skip') {
          this.record(task, { ...run, status: 'missed', endedAt: now, missed, reason });
          this.reschedule(task, now); this.blockedReason = undefined; await this.save(); return;
        }
        Object.assign(run, { trigger: 'catch-up', missed, reason, lateMs: late });
      }
      this.blockedReason = undefined;
      const abort = new AbortController(); this.active = { id: task.id, abort };
      task.status = 'running'; task.lastAt = now; this.reschedule(task, now); this.record(task, run); await this.save();
      let result: string; let failure = false;
      try {
        result = await this.host.run({ ...task, prompt: this.prompt(task) }, AbortSignal.any([abort.signal, AbortSignal.timeout(task.timeoutMinutes * 60_000)]));
        task.status = abort.signal.aborted ? 'stopped' : 'done';
      } catch (error) {
        failure = true;
        task.status = abort.signal.aborted ? 'stopped' : 'failed';
        result = error instanceof Error ? error.message : 'The task could not finish.';
      } finally { this.active = undefined; }
      const ended = this.now();
      run.status = task.status; run.endedAt = ended; run.summary = clip(result.replace(/\s+/g, ' ').trim(), 300);
      if (!failure && task.notify === 'changes') {
        const digest = fingerprint(result);
        if (result.trim().startsWith(NO_CHANGES) || digest === task.lastDigest) run.status = 'unchanged';
        else { task.lastDigest = digest; task.lastReport = clip(result.trim(), 1500); }
      }
      if (this.all().includes(task) && run.status !== 'unchanged') {
        const head = `Routine ${task.name} (${task.repository}): ${run.status} in ${took(ended - now)}${run.trigger === 'catch-up' ? `. Catch-up run: ${run.missed} scheduled run(s) missed. ${run.reason}` : ''}`;
        this.deliver(task, run, `${head}\n\n${failure ? `Problem: ${result}` : result}`.slice(0, 60_000), failure);
      }
      await this.save();
      await this.host.outbox.flush().catch(() => {});
      this.host.changed?.();
    } finally { this.ticking = false; }
  }
  /** Shown in /routine show and the dialog. */
  static describe(task: Routine) { return describeSchedule(task.schedule); }
}
