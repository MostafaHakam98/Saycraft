import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { UsageLimitReached, type AgentId } from '../../../vscode/src/agents/types.js';
import type { DesktopState } from '../platform.js';
import type { JsonFile } from '../store.js';
import type { Pairing } from './bridge.js';
import type { Outbox } from './outbox.js';
import type { UnattendedAllow } from '../../../vscode/src/unattended.js';

/**
 * Mission control with one executor: a durable objective, an approved plan, one step at a time, verification run by
 * Jarvis itself (not the agent's claim), human checkpoints, budgets and a decision queue. Restarts stop at a step
 * boundary and never rerun a step automatically.
 */
export type StepState = 'pending' | 'running' | 'claimed' | 'verified' | 'failed' | 'skipped' | 'interrupted';
export interface Evidence { command: string; exitCode: number | null; passed: boolean; output: string; at: number; durationMs: number; timedOut?: boolean }
export interface MissionStep {
  id: number; title: string; instructions: string; verify?: string; checkpoint: boolean; dependsOn: number[];
  state: StepState; attempts: number; agent?: AgentId; startedAt?: number; endedAt?: number; report?: string; evidence?: Evidence; problem?: string;
  /** The planner's time for this step and for its verification, in minutes (the budget's step time and 10 when absent). */
  minutes?: number; verifyMinutes?: number;
  /** Every run of this step, owner retries included; attempts restarts at 0 on a retry, runs never does. */
  runs?: number;
}
export type MissionState = 'planning' | 'awaiting' | 'ready' | 'running' | 'done' | 'failed' | 'aborted';
export type DecisionKind = 'plan' | 'checkpoint' | 'step-failed' | 'interrupted' | 'budget' | 'planning-failed' | 'final-failed';
export type DecisionOption = 'approve' | 'replan' | 'continue' | 'retry' | 'skip' | 'abort' | 'extend';
export interface Decision { id: string; kind: DecisionKind; text: string; options: DecisionOption[]; createdAt: number; step?: number }
export interface Budget { maxSteps: number; maxMinutes: number; stepMinutes: number; deadlineAt?: number }
export interface Mission {
  id: string; name: string; objective: string; acceptance: string[]; repository: string; repositoryPath: string;
  agent: AgentId; mode: MissionMode; owner: Pick<Pairing, 'userId' | 'chatId'>; destinations: string[];
  state: MissionState; phase?: 'plan' | 'step' | 'final'; steps: MissionStep[]; finalVerify?: string; finalVerifyMinutes?: number; finalEvidence?: Evidence; risks?: string[];
  verdict?: 'verified' | 'partially verified' | 'unverified'; decision?: Decision; notes?: string;
  createdAt: number; updatedAt: number; budget: Budget; usedMs: number; log: { at: number; text: string }[];
  /** The Autopilot that opened this mission for one of its roadmap items; it answers or escalates the decisions. */
  autopilot?: string;
  /** A usage limit refused the last turn: no work starts before this time (epoch ms). */
  waitUntil?: number;
  /** Autopilot reports outcomes itself, so this mission sends no report of its own. */
  quiet?: boolean;
  /** What the Autopilot's owner allowed beyond the unattended refusal list. */
  allow?: UnattendedAllow;
}
/** session: one stable agent-session scope per mission, so each step does not add saved state. */
/** full: an unattended Autopilot item; Jarvis approves the agent's requests within its refusal list. Only Autopilot sets it. */
export type MissionMode = 'ask' | 'auto' | 'full';
export interface MissionSpec { id: string; session: string; name: string; prompt: string; agent: AgentId; mode: MissionMode; repository: string; repositoryPath: string; allow?: UnattendedAllow }
export interface MissionHost {
  state: JsonFile<DesktopState>; pairing(): Pairing | undefined; available(): boolean; outbox: Outbox;
  /** Runs one agent turn in a separate session and returns its written reply. */
  run(spec: MissionSpec, signal: AbortSignal): Promise<string>;
  /** Runs a verification command in the repository. Tests inject a fake. */
  verify?(command: string, cwd: string, signal: AbortSignal, timeoutMs: number): Promise<Omit<Evidence, 'command' | 'at'>>;
  /** Throws when the repository approval was revoked or moved. */
  resolve(repository: string): { path: string };
  /** A decision is waiting: tell the owner (with buttons where the channel has them). */
  decide?(mission: Mission): Promise<void>;
  /** A routine holds the single work slot. */
  blocked?(): boolean;
  /**
   * A usage limit refused the mission's turn. Return another provider to continue at once, or a time to wait until.
   * Without an answer the mission waits for the reported reset, or 20 minutes when the reset is unknown.
   */
  limited?(mission: Mission, resetsAt: number | undefined): { agent: AgentId } | { until: number } | undefined;
  /** Before each unit of work: the provider to use now, or a time to wait until (paused Autopilot, no quota left). */
  provider?(mission: Mission): { agent: AgentId } | { until: number } | undefined;
  now?(): number; changed?(): void;
}
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_STEPS = 12; const MAX_MISSIONS = 10; export const MAX_ACTIVE = 3; const REPAIRS = 1;
/** A plan, quota or rate limit refused the turn: not the agent's failure, so it never counts as an attempt. */
export function isLimit(error: unknown): error is Error {
  return error instanceof UsageLimitReached || (error instanceof Error && /\b(?:usage|rate) limit\b|\bquota (?:exceeded|reached|exhausted)\b/i.test(error.message));
}
const DONE: StepState[] = ['verified', 'claimed', 'skipped'];
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
/** Verification commands: one line. Long enough for a `cd <worktree> && ...` prefix plus a focused check. */
const VERIFY_LIMIT = 1000;
const COMMAND = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= VERIFY_LIMIT && !/[\0\r\n]/.test(value);
const DEFAULT_VERIFY_MINUTES = 10; const MAX_VERIFY_MINUTES = 30; const MAX_STEP_MINUTES = 240;
/** A whole number of minutes from the planner, within limits; undefined when absent or unusable. */
const minutes = (value: unknown, max: number) => typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.min(Math.round(value), max) : undefined;
const RETRIED = 'The owner chose to retry without new instructions. The previous attempt reported:';
/** Mission replies are read by Jarvis and briefed into later steps, so personal reply templates only add noise. */
const MACHINE_READ = 'Jarvis reads your reply: do not add sign-offs, handoff receipts or report templates from your personal instructions.';
const ICON: Record<StepState, string> = { pending: '·', running: '▶', claimed: '◐', verified: '✓', failed: '✗', skipped: '↷', interrupted: '!' };
export const OPTION_LABEL: Record<DecisionOption, string> = { approve: 'Approve plan', replan: 'Re-plan', continue: 'Continue', retry: 'Retry', skip: 'Skip', abort: 'Abort', extend: 'Extend budget' };

/** The plan rules the planner prompt states, so the planner writes to the limits parsePlan holds a plan to. */
const PLAN_RULES = `Jarvis runs each "verify" and "finalVerify" from the repository root, and each must be a single line of at most ${VERIFY_LIMIT} characters: give the one most telling check (cd into a worktree first if the work lives there), or leave verify out rather than chaining many commands. A check gets ${DEFAULT_VERIFY_MINUTES} minutes; a slower one sets "verifyMinutes" (at most ${MAX_VERIFY_MINUTES}) on its step, or "finalVerifyMinutes" for the final check. A step that needs longer than the default step time (building and running an end-to-end stack, for example) sets "minutes" (at most ${MAX_STEP_MINUTES}). Keep each title under 160 characters and each step's instructions under 4000. Steps are numbered from 1 in the order given; "dependsOn" lists only earlier step numbers.`;
/** Why the planner's verification command is unusable, for the owner; undefined when it is usable or absent. */
function unusableCommand(value: unknown): string | undefined {
  if (value === undefined || value === null || COMMAND(value) || (typeof value === 'string' && !value.trim())) return undefined;
  if (typeof value !== 'string') return `it was ${Array.isArray(value) ? 'a list' : `a ${typeof value}`}, not one command`;
  return /[\0\r\n]/.test(value) ? 'it spanned more than one line' : `it had ${value.length} characters, over the ${VERIFY_LIMIT} limit`;
}
/**
 * Extracts the planner's JSON plan: the last fenced json block, else the last parseable object.
 * Only a plan with no usable work is rejected. A field that breaks a limit is dropped or shortened instead, and each
 * change is returned in warnings for the owner to see before approving.
 */
export function parsePlan(text: string, maxSteps = MAX_STEPS): { steps: Omit<MissionStep, 'state' | 'attempts'>[]; finalVerify?: string; finalVerifyMinutes?: number; risks: string[]; warnings: string[] } {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(match => match[1]!);
  const candidates = [...fenced.reverse(), ...(text.lastIndexOf('{') >= 0 ? [text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)] : [])];
  let data: { steps?: unknown; finalVerify?: unknown; finalVerifyMinutes?: unknown; risks?: unknown } | undefined;
  for (const candidate of candidates) { try { const parsed = JSON.parse(candidate); if (parsed && typeof parsed === 'object' && Array.isArray(parsed.steps)) { data = parsed; break; } } catch { /* next */ } }
  if (!data) throw new Error('The planner did not return a JSON plan.');
  const raw = data.steps as unknown[];
  if (!raw.length || raw.length > maxSteps) throw new Error(`The plan needs 1 to ${maxSteps} steps; it had ${raw.length}.`);
  const warnings: string[] = [];
  // Steps are numbered from 1, so a 0 means the planner counted from 0: shift every dependency rather than misread them all.
  const shift = raw.some(item => { const ids = (item as Record<string, unknown> | null)?.dependsOn; return Array.isArray(ids) && ids.some(id => Number(id) === 0); }) ? 1 : 0;
  if (shift) warnings.push('Step dependencies were numbered from 0, so Jarvis renumbered them from 1.');
  const steps = raw.map((item, index) => {
    const step = (item ?? {}) as Record<string, unknown>;
    const title = typeof step.title === 'string' ? step.title.trim() : '';
    const instructions = typeof step.instructions === 'string' ? step.instructions.trim() : '';
    if (!title || !instructions) throw new Error(`Step ${index + 1} needs a title and instructions.`);
    const changes: string[] = [];
    const unusable = unusableCommand(step.verify);
    if (unusable) changes.push(`its verification command was dropped because ${unusable}, so the step runs without automatic verification`);
    if (instructions.length > 4000) changes.push(`its instructions were cut from ${instructions.length} to 4000 characters`);
    const listed = Array.isArray(step.dependsOn) ? step.dependsOn.map(id => Number(id) + shift) : [];
    const dependsOn = listed.filter(id => Number.isInteger(id) && id >= 1 && id <= index);
    if (dependsOn.length < listed.length) changes.push('dependencies that were not earlier steps were removed');
    if (changes.length) warnings.push(`Step ${index + 1}: ${changes.join(', and ')}.`);
    const stepMinutes = minutes(step.minutes, MAX_STEP_MINUTES); const verifyMinutes = minutes(step.verifyMinutes, MAX_VERIFY_MINUTES);
    return { id: index + 1, title: clip(title, 160), instructions: clip(instructions, 4000), ...(COMMAND(step.verify) ? { verify: step.verify.trim() } : {}), checkpoint: step.checkpoint === true, dependsOn: [...new Set(dependsOn)],
      ...(stepMinutes ? { minutes: stepMinutes } : {}), ...(verifyMinutes ? { verifyMinutes } : {}) };
  });
  const unusableFinal = unusableCommand(data.finalVerify);
  if (unusableFinal) warnings.push(`The final verification command was dropped because ${unusableFinal}.`);
  const risks = Array.isArray(data.risks) ? data.risks.filter((risk): risk is string => typeof risk === 'string').slice(0, 5).map(risk => clip(risk, 300)) : [];
  const finalMinutes = minutes(data.finalVerifyMinutes, MAX_VERIFY_MINUTES);
  return { steps, ...(COMMAND(data.finalVerify) ? { finalVerify: data.finalVerify.trim() } : {}), ...(finalMinutes ? { finalVerifyMinutes: finalMinutes } : {}), risks, warnings };
}

/** Runs a verification command with a time limit, without Jarvis's own secrets in its environment. */
export function runCommand(command: string, cwd: string, signal: AbortSignal, timeoutMs: number): Promise<Omit<Evidence, 'command' | 'at'>> {
  const started = Date.now();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^JARVIS_/i.test(key)));
  return new Promise(resolve => {
    const child = spawn(command, { cwd, shell: true, env: { ...env, CI: env.CI ?? '1' }, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let timedOut = false;
    const keep = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-8000); };
    child.stdout!.on('data', keep); child.stderr!.on('data', keep);
    const kill = () => { try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const abort = () => kill(); signal.addEventListener('abort', abort, { once: true });
    const done = (exitCode: number | null) => {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      resolve({ exitCode, passed: exitCode === 0 && !timedOut && !signal.aborted, output: output.slice(-4000), durationMs: Date.now() - started, ...(timedOut ? { timedOut } : {}) });
    };
    child.once('error', error => { output += `\n${error.message}`; done(null); });
    child.once('close', code => done(code));
  });
}

export class Missions {
  private active: { id: string; abort: AbortController } | undefined;
  private ticking = false;
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  get busy() { return !!this.active; }
  constructor(private readonly host: MissionHost) {
    this.now = host.now ?? Date.now;
    for (const mission of this.all()) {
      if (mission.state !== 'running') continue;
      const step = mission.steps.find(item => item.state === 'running');
      const phase = mission.phase ?? 'step'; delete mission.phase;
      this.interrupt(mission, phase, step);
    }
    void this.host.state.save();
  }
  /** The host stopped mid-work: the step is marked interrupted and the owner decides. Nothing reruns on its own. */
  private interrupt(mission: Mission, phase: NonNullable<Mission['phase']>, step: MissionStep | undefined) {
    if (step) { step.state = 'interrupted'; step.endedAt = this.now(); }
    this.ask(mission, { kind: 'interrupted', options: phase === 'plan' ? ['retry', 'abort'] : ['retry', 'skip', 'abort'], ...(step ? { step: step.id } : {}),
      text: phase === 'plan' ? 'Jarvis stopped while planning. Planning is read-only; retry to plan again.'
        : `Jarvis stopped during ${step ? `step ${step.id} "${step.title}"` : 'final verification'}. It may already have changed files. Inspect the repository (and /checkpoints) before retrying; nothing reruns automatically.` });
  }
  /** After any agent turn or check: an owner abort ends with its report; a host stop becomes an interruption decision. */
  private async halted(mission: Mission, phase: NonNullable<Mission['phase']>, step?: MissionStep): Promise<boolean> {
    if ((mission.state as MissionState) === 'aborted') { if (step) { step.state = 'interrupted'; step.endedAt = this.now(); } await this.save(); await this.report(mission); return true; }
    if (this.stopping) { this.interrupt(mission, phase, step); await this.save(); return true; }
    return false;
  }
  private all(): Mission[] {
    const data = this.host.state.data.global.missions;
    if (!Array.isArray(data)) { this.host.state.data.global.missions = []; return this.host.state.data.global.missions as Mission[]; }
    return (data as Mission[]).filter(item => !!item && typeof item.id === 'string' && NAME.test(item.name) && Array.isArray(item.steps) && typeof item.owner?.userId === 'string');
  }
  private owned(mission: Mission) { const me = this.host.pairing(); return !!me && me.userId === mission.owner.userId && me.chatId === mission.owner.chatId; }
  list(): Mission[] { return this.all().filter(mission => this.owned(mission)); }
  /**
   * Missions that can still use the work slot, across owners: the open-mission limit counts these. A mission waiting for
   * the owner's answer holds nothing, so it does not count; otherwise a few unanswered questions overnight stop all work.
   */
  openCount(): number { return this.all().filter(item => !['done', 'failed', 'aborted', 'awaiting'].includes(item.state)).length; }
  /** Every unfinished mission, waiting ones included: bounded separately so unanswered missions cannot pile up. */
  private unfinished(): number { return this.all().filter(item => !['done', 'failed', 'aborted'].includes(item.state)).length; }
  find(name: string): Mission { const mission = this.list().find(item => item.name === name || item.id === name); if (!mission) throw new Error('No such mission. Use /mission list.'); return mission; }
  /** Every waiting decision across the owner's missions, oldest first. */
  decisions(): { mission: Mission; decision: Decision }[] {
    return this.list().filter(mission => mission.decision).map(mission => ({ mission, decision: mission.decision! })).sort((a, b) => a.decision.createdAt - b.decision.createdAt);
  }
  private note(mission: Mission, text: string) { mission.log = [...(mission.log ?? []), { at: this.now(), text: clip(text, 300) }].slice(-40); mission.updatedAt = this.now(); }
  private ask(mission: Mission, decision: Omit<Decision, 'id' | 'createdAt'>) {
    mission.state = 'awaiting';
    mission.decision = { ...decision, id: randomBytes(4).toString('hex'), createdAt: this.now() };
    // The reason goes in the log too: a retry later replaces the step's problem, and the log is what is left to audit.
    this.note(mission, `Waiting for you: ${decision.kind}. ${decision.text.replace(/\s+/g, ' ')}`);
    void this.host.decide?.(mission).catch(() => {});
  }
  private async save() { try { await this.host.state.save(); } finally { this.host.changed?.(); } }

  async create(input: { name: string; repository: string; repositoryPath: string; objective: string; acceptance?: string[]; agent: AgentId; mode: MissionMode; destinations?: string[]; budget?: Partial<Budget>; autopilot?: string; quiet?: boolean; allow?: UnattendedAllow }): Promise<Mission> {
    const me = this.host.pairing();
    if (!me) throw new Error('Pair your phone first.');
    if (!NAME.test(input.name)) throw new Error('Use a short mission name of lowercase letters, numbers and hyphens.');
    if (this.list().some(item => item.name === input.name)) throw new Error('That mission name already exists. Remove it or choose another.');
    if (this.openCount() >= MAX_ACTIVE) throw new Error(`At most ${MAX_ACTIVE} missions can be open at once. Finish or abort one first.`);
    if (this.unfinished() >= MAX_MISSIONS) throw new Error(`${MAX_MISSIONS} missions are unfinished, most of them waiting for your answers. Answer or abort some first.`);
    if (!input.objective.trim() || input.objective.length > 4000) throw new Error('Describe the objective in at most 4000 characters.');
    const acceptance = (input.acceptance ?? []).map(item => item.trim()).filter(Boolean);
    if (acceptance.length > 10 || acceptance.some(item => item.length > 500)) throw new Error('Use at most 10 acceptance criteria of 500 characters each.');
    const budget: Budget = { maxSteps: Math.min(Math.max(input.budget?.maxSteps ?? 8, 1), MAX_STEPS), maxMinutes: Math.min(Math.max(input.budget?.maxMinutes ?? 120, 5), 24 * 60),
      stepMinutes: Math.min(Math.max(input.budget?.stepMinutes ?? 30, 1), 240), ...(input.budget?.deadlineAt ? { deadlineAt: input.budget.deadlineAt } : {}) };
    const now = this.now();
    const mission: Mission = { id: randomUUID(), name: input.name, objective: input.objective.trim(), acceptance, repository: input.repository, repositoryPath: input.repositoryPath,
      agent: input.agent, mode: input.mode, owner: { userId: me.userId, chatId: me.chatId }, destinations: input.destinations?.length ? input.destinations : ['telegram'],
      state: 'planning', steps: [], createdAt: now, updatedAt: now, budget, usedMs: 0, log: [], ...(input.autopilot ? { autopilot: input.autopilot } : {}), ...(input.quiet ? { quiet: true } : {}), ...(input.allow?.branches ? { allow: { branches: true } } : {}) };
    this.note(mission, 'Created; planning next.');
    // Keep finished missions as history, but never more than the limit.
    const kept = this.all(); while (kept.length >= MAX_MISSIONS) { const index = kept.findIndex(item => ['done', 'failed', 'aborted'].includes(item.state)); if (index < 0) break; kept.splice(index, 1); }
    this.host.state.data.global.missions = [...kept, mission]; await this.save(); return mission;
  }

  /** Answers the mission's waiting decision. The decision ID guards against answering an older question. */
  async decide(name: string, decisionId: string | undefined, option: DecisionOption, note?: string): Promise<string> {
    const mission = this.find(name); const decision = mission.decision;
    if (!decision || (decisionId && decision.id !== decisionId)) throw new Error('That decision is no longer waiting. Use /decisions.');
    if (!decision.options.includes(option)) throw new Error(`Choose one of: ${decision.options.join(', ')}.`);
    delete mission.decision;
    const step = decision.step ? mission.steps.find(item => item.id === decision.step) : undefined;
    let reply = '';
    if (option === 'abort') { mission.state = 'aborted'; this.note(mission, 'Aborted by the owner.'); reply = `${mission.name}: aborted. Changes already made stay in the repository.`; await this.report(mission); }
    else if (decision.kind === 'plan') {
      if (option === 'approve') { mission.state = 'ready'; this.note(mission, 'Plan approved.'); reply = `${mission.name}: plan approved; step 1 starts when the work slot is free.`; }
      else { mission.state = 'planning'; mission.steps = []; if (note) mission.notes = clip(note, 2000); this.note(mission, 'Re-planning requested.'); reply = `${mission.name}: re-planning${note ? ' with your notes' : ''}.`; }
    } else if (decision.kind === 'planning-failed' || (decision.kind === 'interrupted' && !step && !mission.steps.length)) {
      mission.state = 'planning'; this.note(mission, 'Planning retried.'); reply = `${mission.name}: planning again.`;
    } else if (decision.kind === 'final-failed') {
      if (option === 'retry') { mission.state = 'ready'; delete mission.finalEvidence; reply = `${mission.name}: final verification will run again.`; }
      else { await this.finish(mission, true); reply = `${mission.name}: finished without passing final verification (${mission.verdict}).`; }
    } else if (decision.kind === 'budget') {
      mission.budget.maxMinutes = Math.min(mission.budget.maxMinutes * 2, 48 * 60);
      if (mission.budget.deadlineAt) mission.budget.deadlineAt = Math.max(mission.budget.deadlineAt, this.now()) + 24 * 3_600_000;
      mission.state = 'ready'; this.note(mission, 'Budget extended.'); reply = `${mission.name}: budget extended to ${mission.budget.maxMinutes} minutes.`;
    } else if (!step && option === 'skip') {
      await this.finish(mission, true); reply = `${mission.name}: finished without final verification (${mission.verdict}).`;
    } else {
      // checkpoint, step-failed, interrupted
      // A note on a retry briefs the next attempt (Autopilot passes the failure output or tells a blocked agent how to proceed).
      // A retry without a note keeps what the last attempt reported, so the next one does not walk into the same wall blind.
      if (step && option === 'retry') {
        step.state = 'pending'; step.attempts = 0;
        if (note) step.problem = clip(note, 1500);
        else if (step.problem && !step.problem.startsWith(RETRIED)) step.problem = `${RETRIED}\n${clip(step.problem, 1200)}\nCheck whether that still holds, and try another way around it before reporting blocked again.`;
      }
      if (step && option === 'skip') { step.state = 'skipped'; this.note(mission, `Step ${step.id} skipped by the owner.`); }
      mission.state = 'ready'; if (option === 'continue') this.note(mission, 'Checkpoint approved.');
      reply = `${mission.name}: ${option === 'continue' ? 'continuing' : option === 'retry' ? `step ${step?.id} will run again` : `step ${step?.id} skipped`}.`;
    }
    await this.save(); return reply;
  }
  async abort(name: string) {
    const mission = this.find(name);
    if (['done', 'failed', 'aborted'].includes(mission.state)) throw new Error('That mission has already finished.');
    const running = this.active?.id === mission.id;
    if (running) this.active!.abort.abort();
    delete mission.decision; mission.state = 'aborted'; this.note(mission, 'Aborted by the owner.'); await this.save();
    // A running step reports once it has stopped.
    if (!running) await this.report(mission);
  }
  async remove(name: string) {
    const mission = this.find(name);
    if (this.active?.id === mission.id) throw new Error('Abort the mission before removing it.');
    this.host.state.data.global.missions = this.all().filter(item => item.id !== mission.id); await this.host.outbox.drop(`mission ${mission.name}`); await this.save();
  }
  /** Changing provider keeps the objective, constraints and results: the next step is briefed from the durable capsule. */
  async configure(name: string, value: { agent?: AgentId; mode?: 'ask' | 'auto'; verify?: { step: number; command: string | undefined } }) {
    const mission = this.find(name);
    if (this.active?.id === mission.id) throw new Error('Wait for the current step to finish (or abort) before changing the mission.');
    if (value.agent) { this.note(mission, `Provider changed from ${mission.agent} to ${value.agent}.`); mission.agent = value.agent; }
    if (value.mode) mission.mode = value.mode;
    if (value.verify) {
      const step = mission.steps.find(item => item.id === value.verify!.step);
      if (!step || !['pending', 'failed', 'interrupted'].includes(step.state)) throw new Error('Choose a step that has not completed.');
      if (value.verify.command !== undefined && !COMMAND(value.verify.command)) throw new Error(`Use a one-line command of at most ${VERIFY_LIMIT} characters.`);
      if (value.verify.command) step.verify = value.verify.command.trim(); else delete step.verify;
      this.note(mission, `Verification for step ${step.id} changed by the owner.`);
    }
    await this.save();
  }

  start() { this.stopping = false; if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 15_000); this.timer.unref(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; if (this.active) { this.stopping = true; this.active.abort.abort(); } }

  /** The compact continuity capsule each step receives: intent, constraints and verified results, never a raw transcript. */
  capsule(mission: Mission, step: MissionStep): string {
    const prior = mission.steps.filter(item => item.id !== step.id && DONE.includes(item.state));
    return [
      `You are executing step ${step.id} of ${mission.steps.length} of the Jarvis mission "${mission.name}" in this repository (${mission.repository}).`,
      `Objective: ${mission.objective}`,
      ...(mission.acceptance.length ? ['Mission acceptance criteria:', ...mission.acceptance.map(item => `- ${item}`)] : []),
      'Constraints: work only inside this repository and only on this step. Do not push, merge, deploy, publish or contact anyone. Do not start later steps.',
      ...(prior.length ? ['Completed steps (results as recorded by Jarvis):', ...prior.map(item => `${item.id}. ${item.title}: ${item.state === 'verified' ? `verified by \`${item.evidence?.command}\`` : item.state === 'skipped' ? 'skipped by the owner' : 'claimed done, not independently verified'}${item.report ? `. Summary: ${clip(item.report.replace(/\s+/g, ' '), 400)}` : ''}`)] : []),
      `Current step ${step.id}: ${step.title}`, step.instructions,
      ...(step.problem ? [`The previous attempt did not pass. Fix this within the step's scope:\n${step.problem}`] : []),
      step.verify ? `After you finish, Jarvis itself runs this verification: \`${step.verify}\`. It must exit 0.` : 'This step has no automatic verification; describe how you checked it.',
      MACHINE_READ,
      'End your reply with exactly one line: "STEP RESULT: done" or "STEP RESULT: blocked - <reason>".',
    ].join('\n');
  }
  private plannerPrompt(mission: Mission): string {
    return [
      `Plan the Jarvis mission "${mission.name}" in this repository (${mission.repository}). Planning is read-only: inspect files and history, but do not modify files, install packages, push or contact anyone.`,
      `Objective: ${mission.objective}`,
      ...(mission.acceptance.length ? ['Acceptance criteria:', ...mission.acceptance.map(item => `- ${item}`)] : []),
      ...(mission.notes ? [`The owner asked for these changes to the previous plan: ${mission.notes}`] : []),
      `Break the work into 1 to ${mission.budget.maxSteps} steps that a coding agent completes one at a time, each small enough to review. For each step give a deterministic shell verification command that exits 0 on success when one exists (for example a focused test); Jarvis runs it itself. Set "checkpoint": true where a person should review before continuing, such as before risky, broad or irreversible changes.`,
      PLAN_RULES, MACHINE_READ,
      'Briefly state your analysis, then end with one fenced json block in exactly this shape:',
      '```json\n{"steps":[{"title":"...","instructions":"...","verify":"npm test -- path","checkpoint":false,"dependsOn":[]}],"finalVerify":"npm test","risks":["..."]}\n```',
    ].join('\n');
  }
  private spec(mission: Mission, suffix: string, prompt: string, mode: MissionMode): MissionSpec {
    return { id: `${mission.id}-${suffix}`, session: mission.id, name: `${mission.name} ${suffix}`, prompt, agent: mission.agent, mode, repository: mission.repository, repositoryPath: mission.repositoryPath, ...(mission.allow && mode === 'full' && suffix.startsWith('step-') ? { allow: mission.allow } : {}) };
  }
  private async verify(command: string, cwd: string, signal: AbortSignal, limit = DEFAULT_VERIFY_MINUTES): Promise<Evidence> {
    const at = this.now();
    const result = await (this.host.verify ?? runCommand)(command, cwd, signal, limit * 60_000);
    return { command, at, ...result };
  }
  /** Picks the next unit of work (planning, one step, or final verification) for one mission and runs it. */
  async tick(): Promise<void> {
    if (this.ticking || this.active || !this.host.available() || this.host.blocked?.()) return;
    this.ticking = true;
    try {
      const started = this.now();
      const mission = this.list().filter(item => (item.state === 'planning' || item.state === 'ready') && !(item.waitUntil && item.waitUntil > started)).sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (!mission) return;
      delete mission.waitUntil;
      const pick = this.host.provider?.(mission);
      if (pick && 'until' in pick) { mission.waitUntil = pick.until; await this.save(); return; }
      if (pick && pick.agent !== mission.agent) { this.note(mission, `Continuing with ${pick.agent} (quota).`); mission.agent = pick.agent; }
      let path: string;
      try { path = this.host.resolve(mission.repository).path; if (path !== mission.repositoryPath) throw new Error('moved'); }
      catch { mission.state = 'failed'; this.note(mission, 'The repository approval was revoked or moved; the mission stopped.'); await this.save(); await this.report(mission); return; }
      const now = this.now();
      if (mission.usedMs >= mission.budget.maxMinutes * 60_000 || (mission.budget.deadlineAt && now > mission.budget.deadlineAt)) {
        this.ask(mission, { kind: 'budget', options: ['extend', 'abort'], text: `The mission used ${Math.round(mission.usedMs / 60_000)} of ${mission.budget.maxMinutes} minutes${mission.budget.deadlineAt && now > mission.budget.deadlineAt ? ' and passed its deadline' : ''}. Extend the budget or abort?` });
        await this.save(); return;
      }
      if (mission.state === 'planning') return await this.plan(mission);
      const step = mission.steps.find(item => item.state === 'pending' && item.dependsOn.every(id => DONE.includes(mission.steps.find(other => other.id === id)?.state ?? 'pending')));
      if (step) return await this.step(mission, step, path);
      const blocked = mission.steps.find(item => item.state === 'pending');
      if (blocked) {
        this.ask(mission, { kind: 'step-failed', step: blocked.id, options: ['skip', 'abort'], text: `Step ${blocked.id} "${blocked.title}" depends on a step that did not complete. Skip it or abort?` });
        await this.save(); return;
      }
      await this.finish(mission, false, path);
    } finally { this.ticking = false; }
  }
  private async execute<T>(mission: Mission, phase: NonNullable<Mission['phase']>, work: (signal: AbortSignal) => Promise<T>, minutes: number): Promise<T> {
    const abort = new AbortController(); this.active = { id: mission.id, abort };
    mission.state = 'running'; mission.phase = phase; await this.save();
    const started = this.now();
    try { return await work(AbortSignal.any([abort.signal, AbortSignal.timeout(minutes * 60_000)])); }
    finally {
      this.active = undefined; mission.usedMs += this.now() - started; delete mission.phase;
      if (mission.state === 'running') mission.state = 'ready';
    }
  }
  /** A usage limit: switch provider when the host offers one, otherwise wait for the reset. The step keeps its attempts. */
  private wait(mission: Mission, error: Error) {
    const resetsAt = error instanceof UsageLimitReached ? error.resetsAt : undefined;
    const answer = this.host.limited?.(mission, resetsAt);
    if (answer && 'agent' in answer && answer.agent !== mission.agent) {
      this.note(mission, `${mission.agent} is out of quota; continuing with ${answer.agent}.`); mission.agent = answer.agent; delete mission.waitUntil; return;
    }
    mission.waitUntil = answer && 'until' in answer ? answer.until : resetsAt && resetsAt > this.now() ? resetsAt + 60_000 : this.now() + 20 * 60_000;
    this.note(mission, `${mission.agent} usage limit reached; waiting until ${new Date(mission.waitUntil).toISOString().slice(11, 16)} UTC.`);
  }
  private async plan(mission: Mission) {
    let reply: string;
    try { reply = await this.execute(mission, 'plan', signal => this.host.run(this.spec(mission, 'plan', this.plannerPrompt(mission), mission.mode === 'full' ? 'full' : 'ask'), signal), mission.budget.stepMinutes); }
    catch (error) {
      if (await this.halted(mission, 'plan')) return;
      if (isLimit(error)) { this.wait(mission, error); mission.state = 'planning'; await this.save(); return; }
      this.ask(mission, { kind: 'planning-failed', options: ['retry', 'abort'], text: `Planning failed: ${clip(error instanceof Error ? error.message : String(error), 500)}` });
      await this.save(); return;
    }
    if (await this.halted(mission, 'plan')) return;
    try {
      const plan = parsePlan(reply, mission.budget.maxSteps);
      mission.steps = plan.steps.map(step => ({ ...step, state: 'pending', attempts: 0 }));
      if (plan.finalVerify) mission.finalVerify = plan.finalVerify; else delete mission.finalVerify;
      if (plan.finalVerifyMinutes) mission.finalVerifyMinutes = plan.finalVerifyMinutes; else delete mission.finalVerifyMinutes;
      mission.risks = [...plan.risks, ...plan.warnings]; delete mission.notes;
      if (plan.warnings.length) this.note(mission, `Plan adjusted: ${plan.warnings.join(' ')}`);
      this.ask(mission, { kind: 'plan', options: ['approve', 'replan', 'abort'], text: this.planText(mission) });
    } catch (error) {
      this.ask(mission, { kind: 'planning-failed', options: ['retry', 'abort'], text: `The plan was unusable: ${error instanceof Error ? error.message : String(error)}` });
    }
    await this.save();
  }
  planText(mission: Mission): string {
    return [`Mission ${mission.name}: proposed plan (${mission.steps.length} steps, ${mission.agent}, ${mission.mode} mode)`, `Objective: ${clip(mission.objective, 400)}`,
      ...mission.steps.map(step => `${step.id}. ${step.title}${step.checkpoint ? ' [checkpoint]' : ''}${step.dependsOn.length ? ` (after ${step.dependsOn.join(', ')})` : ''}${step.minutes ? ` [up to ${step.minutes} min]` : ''}\n   Verify: ${step.verify ? `\`${step.verify}\`${step.verifyMinutes ? ` (${step.verifyMinutes} min)` : ''}` : 'none (agent claim only)'}`),
      ...(mission.finalVerify ? [`Final verification: \`${mission.finalVerify}\``] : []),
      ...(mission.risks?.length ? [`Risks: ${mission.risks.join('; ')}`] : []),
      'Approving allows Jarvis to run these verification commands in the repository.'].join('\n');
  }
  private async step(mission: Mission, step: MissionStep, path: string) {
    step.state = 'running'; step.attempts++; step.runs = (step.runs ?? 0) + 1; step.startedAt = this.now(); step.agent = mission.agent; delete step.evidence;
    this.note(mission, `Step ${step.id} started (${mission.agent}, attempt ${step.attempts}${(step.runs ?? 1) > step.attempts ? `, run ${step.runs}` : ''}).`);
    let reply: string;
    try { reply = await this.execute(mission, 'step', signal => this.host.run(this.spec(mission, `step-${step.id}`, this.capsule(mission, step), mission.mode), signal), Math.min(step.minutes ?? mission.budget.stepMinutes, mission.budget.maxMinutes)); }
    catch (error) {
      step.endedAt = this.now();
      if (await this.halted(mission, 'step', step)) return;
      if (isLimit(error)) { step.state = 'pending'; step.attempts = Math.max(0, step.attempts - 1); this.wait(mission, error); await this.save(); return; }
      step.state = 'failed'; step.problem = clip(error instanceof Error ? error.message : String(error), 1500);
      this.ask(mission, { kind: 'step-failed', step: step.id, options: ['retry', 'skip', 'abort'], text: `Step ${step.id} "${step.title}" failed: ${clip(step.problem, 500)}` });
      await this.save(); return;
    }
    step.endedAt = this.now(); step.report = clip(reply.trim(), 4000);
    if (await this.halted(mission, 'step', step)) return;
    const blocked = /STEP RESULT:\s*blocked\b[\s:-]*(.*)$/im.exec(reply);
    if (blocked) {
      step.state = 'failed'; step.problem = `The agent reported it was blocked: ${clip(blocked[1]!.trim() || 'no reason given', 600)}`;
      this.ask(mission, { kind: 'step-failed', step: step.id, options: ['retry', 'skip', 'abort'], text: `Step ${step.id} "${step.title}": ${step.problem}` });
      await this.save(); return;
    }
    // The step stays "running" until its check finishes, so a restart during verification is recognised as this step.
    if (step.verify) {
      const evidence = await this.execute(mission, 'step', signal => this.verify(step.verify!, path, signal, step.verifyMinutes), (step.verifyMinutes ?? DEFAULT_VERIFY_MINUTES) + 1);
      if (await this.halted(mission, 'step', step)) return;
      step.evidence = evidence;
      if (!evidence.passed) {
        step.problem = `\`${step.verify}\` ${evidence.timedOut ? 'timed out' : `exited ${evidence.exitCode}`}. Output tail:\n${evidence.output.slice(-1500)}`;
        if (step.attempts <= REPAIRS) { step.state = 'pending'; this.note(mission, `Step ${step.id} verification failed; one repair attempt follows.`); await this.save(); return; }
        step.state = 'failed';
        this.ask(mission, { kind: 'step-failed', step: step.id, options: ['retry', 'skip', 'abort'], text: `Step ${step.id} "${step.title}" claimed done, but verification failed after ${step.attempts} attempts.\n${clip(step.problem, 800)}` });
        await this.save(); return;
      }
      step.state = 'verified'; delete step.problem;
    } else step.state = 'claimed';
    this.note(mission, `Step ${step.id} ${step.state}.`);
    if (step.checkpoint && mission.steps.some(item => item.state === 'pending')) {
      this.ask(mission, { kind: 'checkpoint', step: step.id, options: ['continue', 'abort'], text: `Checkpoint after step ${step.id} "${step.title}" (${step.state}). Review the repository, then continue or abort.\n${clip(step.report ?? '', 600)}` });
    }
    await this.save();
  }
  private async finish(mission: Mission, accepted: boolean, path?: string) {
    if (!accepted && mission.finalVerify && !mission.finalEvidence?.passed && path) {
      const evidence = await this.execute(mission, 'final', signal => this.verify(mission.finalVerify!, path, signal, mission.finalVerifyMinutes), (mission.finalVerifyMinutes ?? DEFAULT_VERIFY_MINUTES) + 1);
      if (await this.halted(mission, 'final')) return;
      mission.finalEvidence = evidence;
      if (!mission.finalEvidence.passed) {
        this.ask(mission, { kind: 'final-failed', options: ['retry', 'skip', 'abort'], text: `All steps ran, but final verification \`${mission.finalVerify}\` ${mission.finalEvidence.timedOut ? 'timed out' : `exited ${mission.finalEvidence.exitCode}`}.\n${clip(mission.finalEvidence.output.slice(-800), 800)}\nRetry it, finish anyway (skip) or abort?` });
        await this.save(); return;
      }
    }
    const worked = mission.steps.filter(step => step.state !== 'skipped');
    const verified = worked.filter(step => step.state === 'verified').length;
    const finalOk = !mission.finalVerify || !!mission.finalEvidence?.passed;
    mission.verdict = worked.length && verified === worked.length && finalOk ? 'verified' : verified || mission.finalEvidence?.passed ? 'partially verified' : 'unverified';
    mission.state = 'done'; this.note(mission, `Finished: ${mission.verdict}.`);
    await this.save(); await this.report(mission);
  }
  /** The outcome report: what was verified versus only claimed, with evidence. Delivered through the durable outbox. */
  summary(mission: Mission): string {
    const minutes = Math.round(mission.usedMs / 60_000);
    return [`Mission ${mission.name}: ${mission.state}${mission.verdict ? ` (${mission.verdict})` : ''}`, `Objective: ${clip(mission.objective, 500)}`,
      `Repository ${mission.repository} · ${mission.agent} · ${minutes} of ${mission.budget.maxMinutes} minutes used`,
      ...mission.steps.map(step => `${ICON[step.state]} ${step.id}. ${step.title}: ${step.state}${step.evidence ? ` (\`${step.evidence.command}\` ${step.evidence.passed ? 'passed' : `failed, exit ${step.evidence.exitCode}`})` : step.state === 'claimed' ? ' (agent claim, not independently verified)' : ''}`),
      ...(mission.finalVerify ? [`Final verification \`${mission.finalVerify}\`: ${mission.finalEvidence ? mission.finalEvidence.passed ? 'passed' : 'failed' : 'not run'}`] : []),
      ...(mission.acceptance.length ? ['Acceptance criteria to confirm:', ...mission.acceptance.map(item => `- ${item}`)] : []),
      'Nothing was pushed or merged by the mission. Review the changes before publishing them.'].join('\n');
  }
  private async report(mission: Mission) {
    if (mission.quiet) { await this.save(); return; }
    this.host.outbox.enqueue({ source: `mission ${mission.name}`, owner: mission.owner, destinations: mission.destinations, subject: `Jarvis mission ${mission.name}: ${mission.state}${mission.verdict ? ` (${mission.verdict})` : ''}`, text: this.summary(mission) });
    await this.save(); await this.host.outbox.flush().catch(() => {});
  }
}
