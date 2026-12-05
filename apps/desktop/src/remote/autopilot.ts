import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { AgentId, Usage } from '../../../vscode/src/agents/types.js';
import type { DesktopState } from '../platform.js';
import type { JsonFile } from '../store.js';
import type { Pairing } from './bridge.js';
import type { Outbox } from './outbox.js';
import { runCommand, MAX_ACTIVE, type DecisionOption, type Evidence, type Mission, type MissionSpec, type Missions } from './missions.js';
import { hasSection, insertItems, parseItem, parseProposals, parseRoadmap, roadmapKey, roadmapSections, setMark, type RoadmapMark } from './roadmap.js';
import { choose, observe, quotaLines, refused, succeeded, type QuotaBook } from './quota.js';
import { baseFor, changes, excluding, parseWorktrees, snapshot, type WorktreeChange, type WorktreeState } from './worktrees.js';
import { AUTOPILOT_OPTION_LABEL, DEFAULT_ANSWER_HOURS, DEFAULT_LIMITS, PRESETS, PROTECTED_BRANCHES, RULE_KEYS, presetOf, presetRules,
  RULES, type AutopilotDraft, type AutopilotOption, type AutopilotState, type ItemState, type Limits, type Preset, type ReadinessCheck, type RoadmapPreview, type RuleAction, type RuleKey } from './autopilot-policy.js';

/**
 * Autopilot: carries a repository through a roadmap to a defined endpoint while you are away. Each roadmap item runs as a
 * mission (read-only plan, one verified step at a time); Autopilot answers or escalates the mission's decisions with the
 * rules you set, keeps the roadmap file current, paces work against provider quota, asks a second model to review each
 * item, commits it, waits at gates you put in the roadmap, and finishes when the endpoint check passes.
 *
 * Safety: Autopilot never pushes or merges by itself (an after-item command you write may), never commits to a protected
 * branch, refuses to start on a dirty working tree when it commits, and every answer it takes for you is logged and reported.
 */
export interface AutopilotItem {
  id: string; text: string; kind: 'task' | 'gate'; until?: string; state: ItemState;
  source: 'roadmap' | 'jarvis' | 'review' | 'endpoint';
  /** Context for items Jarvis added: review findings or the failing endpoint output. */
  detail?: string;
  mission?: string; missionName?: string; passes: number; retries: number; extended: number;
  verdict?: string; summary?: string; startSha?: string; commit?: string; startedAt?: number; endedAt?: number; note?: string;
  reviewed?: boolean; polledAt?: number; restarts?: number;
  /** Every worktree's HEAD, branch and uncommitted paths when the item started: reviews and commits use what changed since. */
  snapshot?: WorktreeState[];
  /** Where the item's work landed, recorded at review or commit time. */
  changed?: { path: string; branch?: string; from: string; to: string }[];
  /** The last time the agent reported it was blocked, and how often in a row for the same reason. */
  blocked?: { step: number; decision: string; reason: string; count: number };
  /** The mission whose time is already added to the Autopilot's work time. */
  folded?: string;
  /** Why the reviewer could not review the item, when it said so. */
  reviewNote?: string;
}
export interface AutopilotDecision {
  /** order: an item was set aside and the items after it build on it (whileWaiting "hold"), so they wait for your answer. */
  id: string; kind: 'gate' | 'roadmap' | 'review' | 'endpoint' | 'hook' | 'item' | 'deadline' | 'quota' | 'order';
  text: string; options: AutopilotOption[]; createdAt: number; item?: string; stop: boolean; remindedAt?: number;
  /** The answer taken when nobody replies within the configured time; gates have none. */
  fallback?: AutopilotOption;
  payload?: { add?: string[]; drop?: string[]; findings?: string };
}
export interface AutopilotSpec {
  name: string; repository: string; endpoint: string; acceptance: string[]; doneWhen?: string | undefined; roadmapFile?: string | undefined;
  /** One heading of the roadmap file, such as "M3": only its checklist is the work; its "Acceptance criteria" list joins the endpoint. */
  roadmapSection?: string | undefined;
  /** Checklist text for a roadmap kept in Jarvis (ignored when roadmapFile is set). */
  roadmap?: string | undefined; playbook: string;
  /** full: edit and run commands without asking (Jarvis approves within its refusal list); auto: edits only; ask: your phone approves. */
  /** whileWaiting: hold runs the roadmap strictly in order (an item starts only after every earlier one is done or skipped); continue treats items as independent. */
  agent: AgentId; fallbacks: AgentId[]; reviewer?: AgentId | undefined; mode: 'ask' | 'auto' | 'full';
  rules: Record<RuleKey, RuleAction>; answerWithinHours: number; whileWaiting: 'continue' | 'hold'; digestHours: number; destinations: string[];
  commit: boolean; branch?: string | undefined; afterItem?: string | undefined; limits: Limits;
  /**
   * Unattended agents may push feature branches (never by force, never a protected branch) and rebase or merge locally,
   * for roadmaps whose items publish their own branch. Off: Jarvis refuses pushes, merges and rebases.
   */
  pushBranches?: boolean | undefined;
}
export interface Autopilot extends Omit<AutopilotSpec, 'roadmap'> {
  id: string; repositoryPath: string; owner: Pick<Pairing, 'userId' | 'chatId'>; state: AutopilotState; items: AutopilotItem[];
  decisions: AutopilotDecision[]; escalated: { id: string; mission: string; at: number; remindedAt?: number; stop: boolean }[];
  /** Why a running Autopilot is not starting new work right now. */
  hold?: string; quotaUntil?: number; quotaNoticeUntil?: number;
  seq: number; endpointRounds: number; usedMs: number; createdAt: number; updatedAt: number; startedAt?: number; finishedAt?: number; deadlineAt?: number;
  lastDigestAt?: number; changes: number; verdict?: 'reached' | 'partial' | 'not reached'; endpointEvidence?: { passed: boolean; output: string; at: number };
  roadmapStamp?: string; log: { at: number; text: string; level: 'info' | 'good' | 'warn' | 'bad' }[];
  /** Facts earlier items reported with "NOTE+" lines (how to run the test stack, where fixtures live): later items are briefed with them. */
  notes?: string[];
  /** When nothing started running while questions waited for you; notified is set once the owner was told. */
  stalled?: { since: number; notified?: boolean };
  /** The worktree where the Autopilot's branch is checked out, when it is not the main checkout: commits go there. */
  workdir?: string;
  /** The roadmap section's own acceptance criteria, read from the file; every step sees them. */
  criteria?: { text: string; mark: RoadmapMark }[];
}
export interface AutopilotHost {
  state: JsonFile<DesktopState>; pairing(): Pairing | undefined; available(): boolean; outbox: Outbox; missions: Missions;
  resolve(repository: string): { path: string };
  /** One agent turn in a separate session (reviews and drafting). */
  run(spec: MissionSpec, signal: AbortSignal): Promise<string>;
  /** Shell command in the repository, without Jarvis secrets (gate checks, endpoint check, after-item command). */
  command?(command: string, cwd: string, signal: AbortSignal, timeoutMs: number): Promise<Omit<Evidence, 'command' | 'at'>>;
  /** git without a shell. Resolves with stdout; rejects with stderr. */
  git?(args: string[], cwd: string): Promise<string>;
  read?(path: string): Promise<string>; write?(path: string, text: string): Promise<void>;
  /** Sends an Autopilot decision to the owner with one button per option. */
  ask?(autopilot: Autopilot, decision: AutopilotDecision): Promise<void>;
  /** Sends a mission decision (escalated by a rule) to the owner. */
  escalate?(mission: Mission, autopilot: Autopilot): Promise<void>;
  autoAllowed(): boolean;
  /** Routines or a mission hold the single work slot. */
  blocked?(): boolean;
  /** Host checks for a real run: provider sign-in, power and sleep, how long this host stays up. */
  extraChecks?(autopilot: Autopilot): Promise<ReadinessCheck[]>;
  now?(): number; changed?(): void;
}
const NAME = /^[a-z0-9][a-z0-9-]{0,27}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,100}(?<![./])$/;
const MAX_AUTOPILOTS = 8; const MAX_ITEMS = 80; const MINUTE = 60_000; const HOUR = 60 * MINUTE;
const GATE_POLL = 5 * MINUTE; const FINISHED: ItemState[] = ['done', 'failed', 'skipped'];
const STALL_GRACE = 2 * MINUTE; const MAX_NOTES = 12; const BLOCKED = 'The agent reported it was blocked: ';
const OBJECTIVE_LIMIT = 4000;
/** Two blocked reasons say the same thing when most of their words match (agents reword the same wall each time). */
export function sameReason(a: string, b: string, threshold = 0.6): boolean {
  const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []);
  const left = words(a); const right = words(b);
  if (!left.size || !right.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  const shared = [...left].filter(word => right.has(word)).length;
  return shared / Math.min(left.size, right.size) >= threshold;
}
/** "NOTE+ <fact>" lines from agent replies. */
export function parseNotes(text: string): string[] {
  return [...text.matchAll(/^\s*NOTE\+\s*(.+)$/gim)].map(match => match[1]!.trim()).filter(Boolean);
}
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const COMMAND = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 300 && !/[\0\r\n]/.test(value);
const ICON: Record<ItemState, string> = { todo: '○', active: '▶', waiting: '⏸', review: '◎', finishing: '◎', done: '✓', failed: '✗', skipped: '↷' };

function gitDefault(args: string[], cwd: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^JARVIS_/i.test(key)));
  return new Promise((done, fail) => execFile('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 },
    (error, stdout, stderr) => error ? fail(new Error(oneLine(String(stderr || error.message)).slice(0, 500))) : done(String(stdout))));
}
/** The spec as the host checks it: limits clamped, rules complete, names and commands valid. */
export function normalizeSpec(input: AutopilotSpec): AutopilotSpec {
  if (!NAME.test(input.name)) throw new Error('Use a short name (up to 28 lowercase letters, numbers and hyphens).');
  const endpoint = input.endpoint.trim();
  if (!endpoint || endpoint.length > 2000) throw new Error('Describe the endpoint in at most 2000 characters.');
  const acceptance = input.acceptance.map(item => item.trim()).filter(Boolean);
  if (acceptance.length > 10 || acceptance.some(item => item.length > 300)) throw new Error('Use at most 10 endpoint criteria of 300 characters each.');
  for (const [label, command] of [['done-when check', input.doneWhen], ['after-item command', input.afterItem]] as const)
    if (command !== undefined && command.trim() && !COMMAND(command)) throw new Error(`The ${label} must be one line of at most 300 characters.`);
  const roadmapFile = input.roadmapFile?.trim() || undefined;
  const roadmapSection = roadmapFile ? input.roadmapSection?.trim().slice(0, 120) || undefined : undefined;
  if (roadmapFile && (isAbsolute(roadmapFile) || roadmapFile.split(/[\\/]/).includes('..') || roadmapFile.length > 200)) throw new Error('Give the roadmap file as a path inside the repository, such as docs/roadmap.md.');
  const branch = input.branch?.trim() || undefined;
  if (branch && !BRANCH.test(branch)) throw new Error('That branch name is not valid.');
  if (branch && PROTECTED_BRANCHES.test(branch)) throw new Error(`Autopilot does not commit to ${branch}. Use a feature branch.`);
  const fallbacks = [...new Set(input.fallbacks.filter(agent => agent !== input.agent))].slice(0, 2);
  const rules = { ...presetRules('balanced'), ...input.rules };
  for (const key of RULE_KEYS) if (!['auto', 'notify', 'ask', 'stop'].includes(rules[key])) rules[key] = 'ask';
  if (rules.quota === 'ask') rules.quota = 'stop';
  const limit = (value: number, min: number, max: number, fallback: number) => Number.isFinite(value) ? Math.min(Math.max(Math.round(value), min), max) : fallback;
  const limits: Limits = { itemMinutes: limit(input.limits.itemMinutes, 10, 480, DEFAULT_LIMITS.itemMinutes), hours: limit(input.limits.hours, 1, 336, DEFAULT_LIMITS.hours),
    retries: limit(input.limits.retries, 0, 5, DEFAULT_LIMITS.retries), endpointRounds: limit(input.limits.endpointRounds, 0, 5, DEFAULT_LIMITS.endpointRounds), reserve: limit(input.limits.reserve, 0, 50, DEFAULT_LIMITS.reserve) };
  return { ...input, name: input.name, endpoint, acceptance, ...(input.doneWhen?.trim() ? { doneWhen: input.doneWhen.trim() } : { doneWhen: undefined }),
    ...(roadmapFile ? { roadmapFile } : { roadmapFile: undefined }), roadmapSection, playbook: clip(input.playbook.trim(), 4000), fallbacks,
    ...(input.reviewer && input.reviewer !== input.agent ? { reviewer: input.reviewer } : { reviewer: undefined }), rules,
    answerWithinHours: limit(input.answerWithinHours, 0, 168, 0), digestHours: limit(input.digestHours, 0, 72, 6), destinations: input.destinations.length ? input.destinations : ['telegram'],
    ...(branch ? { branch } : { branch: undefined }), ...(input.afterItem?.trim() ? { afterItem: input.afterItem.trim() } : { afterItem: undefined }), limits,
    pushBranches: input.pushBranches === true ? true : undefined };
}

export class Autopilots {
  private ticking = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private work: { id: string; abort: AbortController } | undefined;
  private readonly now: () => number;
  get busy() { return !!this.work; }
  constructor(private readonly host: AutopilotHost) {
    this.now = host.now ?? Date.now;
  }
  private get quota(): QuotaBook {
    const global = this.host.state.data.global;
    if (!global.autopilotQuota || typeof global.autopilotQuota !== 'object') global.autopilotQuota = {};
    return global.autopilotQuota as QuotaBook;
  }
  private all(): Autopilot[] {
    const data = this.host.state.data.global.autopilots;
    if (!Array.isArray(data)) { this.host.state.data.global.autopilots = []; return this.host.state.data.global.autopilots as Autopilot[]; }
    return (data as Autopilot[]).filter(item => !!item && typeof item.id === 'string' && NAME.test(item.name) && Array.isArray(item.items) && typeof item.owner?.userId === 'string');
  }
  private owned(autopilot: Autopilot) { const me = this.host.pairing(); return !!me && me.userId === autopilot.owner.userId && me.chatId === autopilot.owner.chatId; }
  list(): Autopilot[] { return this.all().filter(item => this.owned(item)); }
  find(name: string): Autopilot { const found = this.list().find(item => item.name === name || item.id === name); if (!found) throw new Error('No such Autopilot. Use /autopilot list.'); return found; }
  /** Whether this mission belongs to an Autopilot, which then handles its decisions. */
  owns(mission: Mission): Autopilot | undefined { return mission.autopilot ? this.all().find(item => item.id === mission.autopilot) : undefined; }
  /** Mission decisions an Autopilot has passed to you (the rest it answers itself). */
  escalated(id: string): boolean { return this.all().some(item => item.escalated.some(entry => entry.id === id)); }
  decisions(): { autopilot: Autopilot; decision: AutopilotDecision }[] {
    return this.list().flatMap(autopilot => autopilot.decisions.map(decision => ({ autopilot, decision }))).sort((a, b) => a.decision.createdAt - b.decision.createdAt);
  }
  private note(autopilot: Autopilot, text: string, level: Autopilot['log'][number]['level'] = 'info') {
    autopilot.log = [...autopilot.log, { at: this.now(), text: clip(oneLine(text), 300), level }].slice(-80); autopilot.updatedAt = this.now(); autopilot.changes++;
  }
  private async save() { try { await this.host.state.save(); } finally { this.host.changed?.(); } }
  private run(command: string, cwd: string, signal: AbortSignal, timeoutMs: number) { return (this.host.command ?? runCommand)(command, cwd, signal, timeoutMs); }
  private git(args: string[], cwd: string) { return (this.host.git ?? gitDefault)(args, cwd); }
  private read(path: string) { return (this.host.read ?? (file => readFile(file, 'utf8')))(path); }
  private write(path: string, text: string) { return (this.host.write ?? (async (file, value) => { await writeFile(file, value, 'utf8'); }))(path, text); }
  /** The worktree (other than the main checkout) that has the Autopilot's branch checked out, if any. */
  private async branchWorktree(autopilot: Autopilot): Promise<string | undefined> {
    if (!autopilot.branch) return undefined;
    try { return parseWorktrees(await this.git(['worktree', 'list', '--porcelain'], autopilot.repositoryPath)).find(item => item.branch === autopilot.branch && item.path !== autopilot.repositoryPath)?.path; }
    catch { return undefined; }
  }
  private roadmapPath(autopilot: Autopilot) {
    const path = resolve(autopilot.repositoryPath, autopilot.roadmapFile!);
    if (relative(autopilot.repositoryPath, path).startsWith('..')) throw new Error('The roadmap file must be inside the repository.');
    return path;
  }

  // ---- Defining ---------------------------------------------------------------------------------------------------

  /** Saves a new Autopilot as a draft, or changes one that is not running. */
  async define(input: AutopilotSpec, repositoryPath: string): Promise<Autopilot> {
    const me = this.host.pairing(); if (!me) throw new Error('Pair your phone first: Autopilot asks and reports on your channel.');
    const spec = normalizeSpec(input);
    if (spec.mode !== 'ask' && !this.host.autoAllowed()) throw new Error('Auto exceeds the phone permission ceiling. Raise "Phone requests may" to Auto in settings, or choose Ask.');
    const existing = this.list().find(item => item.name === spec.name);
    if (existing && existing.state === 'running') throw new Error('Pause the Autopilot before changing it.');
    if (existing && existing.repository !== spec.repository) throw new Error('An Autopilot keeps its repository. Create a new one for another repository.');
    const items = spec.roadmapFile ? existing?.roadmapFile === spec.roadmapFile && existing.roadmapSection === spec.roadmapSection ? existing.items : [] : this.inlineItems(spec.roadmap ?? '', existing?.items ?? []);
    if (!spec.roadmapFile && !items.some(item => item.state === 'todo')) throw new Error('Add at least one unchecked roadmap item ("- [ ] ..."), or point to a roadmap file.');
    const now = this.now();
    const { roadmap: _roadmap, ...rest } = spec;
    const autopilot: Autopilot = existing ? Object.assign(existing, rest, { items, updatedAt: now, ...(existing.roadmapFile !== spec.roadmapFile || existing.roadmapSection !== spec.roadmapSection ? { roadmapStamp: undefined } : {}) }) : {
      ...rest, id: randomUUID(), repositoryPath, owner: { userId: me.userId, chatId: me.chatId }, state: 'draft', items, decisions: [], escalated: [],
      seq: 0, endpointRounds: 0, usedMs: 0, createdAt: now, updatedAt: now, changes: 0, log: [] };
    if (!existing) {
      const kept = this.all(); while (kept.length >= MAX_AUTOPILOTS) { const index = kept.findIndex(item => item.state !== 'running' && item.state !== 'paused'); if (index < 0) throw new Error(`At most ${MAX_AUTOPILOTS} Autopilots are kept. Remove one first.`); kept.splice(index, 1); }
      this.host.state.data.global.autopilots = [...kept, autopilot];
    }
    for (const key of Object.keys(autopilot) as (keyof Autopilot)[]) if (autopilot[key] === undefined) delete autopilot[key];
    this.note(autopilot, existing ? 'Settings changed.' : 'Created as a draft.');
    if (autopilot.roadmapFile) await this.syncRoadmap(autopilot).catch(error => this.note(autopilot, `Roadmap file: ${error instanceof Error ? error.message : String(error)}`, 'warn'));
    await this.save(); return autopilot;
  }
  /** Items from checklist text, keeping the progress of items that already exist. */
  private inlineItems(markdown: string, previous: AutopilotItem[]): AutopilotItem[] {
    const lines = parseRoadmap(markdown.includes('[') ? markdown : markdown.split(/\r?\n/).filter(line => line.trim()).map(line => `- [ ] ${line.replace(/^\s*[-*+]\s*/, '')}`).join('\n'));
    const byKey = new Map(previous.map(item => [roadmapKey(item.text), item]));
    const items = lines.slice(0, MAX_ITEMS).map(line => {
      const old = byKey.get(line.key);
      if (old) return { ...old, text: line.text, kind: line.kind, ...(line.until ? { until: line.until } : {}), state: line.mark === 'done' && old.state !== 'done' ? 'done' as const : line.mark === 'dropped' && !FINISHED.includes(old.state) ? 'skipped' as const : old.state };
      return this.item(line.text, line.kind, line.mark === 'done' ? 'done' : line.mark === 'dropped' ? 'skipped' : 'todo', 'roadmap', line.until);
    });
    // Jarvis-added items that are not in the text stay, in order, after the item they followed.
    return [...items, ...previous.filter(item => item.source !== 'roadmap' && !items.some(other => other.id === item.id))];
  }
  private item(text: string, kind: 'task' | 'gate', state: ItemState, source: AutopilotItem['source'], until?: string, detail?: string): AutopilotItem {
    return { id: randomBytes(5).toString('hex'), text: clip(text, 300), kind, state, source, passes: 0, retries: 0, extended: 0, ...(until ? { until } : {}), ...(detail ? { detail: clip(detail, 2500) } : {}) };
  }
  /** The roadmap file is the source of truth: new lines become items, your ticks and drops are respected, order follows the file. */
  private async syncRoadmap(autopilot: Autopilot): Promise<void> {
    if (!autopilot.roadmapFile) return;
    const text = await this.read(this.roadmapPath(autopilot));
    const stamp = createHash('sha256').update(`${autopilot.roadmapSection ?? ''}\n${text}`).digest('hex');
    if (stamp === autopilot.roadmapStamp) return;
    if (autopilot.roadmapSection && !hasSection(text, autopilot.roadmapSection)) throw new Error(`No heading matching "${autopilot.roadmapSection}" in ${autopilot.roadmapFile}.`);
    const all = parseRoadmap(text, { section: autopilot.roadmapSection });
    autopilot.criteria = all.filter(line => line.criterion).slice(0, 30).map(line => ({ text: line.text, mark: line.mark }));
    const lines = all.filter(line => !line.criterion).slice(0, MAX_ITEMS);
    const byKey = new Map(autopilot.items.map(item => [roadmapKey(item.text), item]));
    const next: AutopilotItem[] = [];
    for (const line of lines) {
      const old = byKey.get(line.key);
      if (!old) { next.push(this.item(line.text, line.kind, line.mark === 'done' ? 'done' : line.mark === 'dropped' ? 'skipped' : 'todo', 'roadmap', line.until, line.detail)); continue; }
      byKey.delete(line.key);
      if (old.source === 'roadmap') { if (line.detail) old.detail = clip(line.detail, 2500); else delete old.detail; }
      old.kind = line.kind; if (line.until) old.until = line.until; else delete old.until;
      if (line.mark === 'done' && old.state === 'todo') { old.state = 'done'; old.note = 'Checked off in the roadmap file.'; }
      if (line.mark === 'dropped' && old.state === 'todo') { old.state = 'skipped'; old.note = 'Dropped in the roadmap file.'; }
      if (line.mark === 'todo' && (old.state === 'done' || old.state === 'skipped') && old.source === 'roadmap' && autopilot.roadmapStamp) { old.state = 'todo'; old.passes = 0; old.retries = 0; delete old.note; }
      next.push(old);
    }
    // Lines removed from the file: roadmap items not started are dropped; finished or running ones stay as history. Items
    // Jarvis added that are not in the file (review and endpoint fixes) keep their place after the item they followed.
    const order = autopilot.items;
    for (const old of order.filter(item => byKey.has(roadmapKey(item.text)))) {
      if (old.source === 'roadmap' && old.state === 'todo') continue;
      const before = order.slice(0, order.indexOf(old)).reverse().find(item => next.includes(item));
      next.splice(before ? next.indexOf(before) + 1 : next.length, 0, old);
    }
    if (autopilot.roadmapStamp) this.note(autopilot, 'The roadmap file changed; Autopilot follows the new version.');
    autopilot.items = next; autopilot.roadmapStamp = stamp;
  }
  /** Writes an item's mark (and any additions) to the roadmap file, so the repository always shows progress. */
  private async markRoadmap(autopilot: Autopilot, change: { key?: string; mark?: RoadmapMark; add?: string[]; after?: string }) {
    if (!autopilot.roadmapFile) return;
    const path = this.roadmapPath(autopilot);
    let text = await this.read(path);
    const scope = { section: autopilot.roadmapSection };
    if (change.key && change.mark) text = setMark(text, change.key, change.mark, scope);
    if (change.add?.length) text = insertItems(text, change.add, change.after, scope);
    await this.write(path, text);
    autopilot.roadmapStamp = createHash('sha256').update(`${autopilot.roadmapSection ?? ''}\n${text}`).digest('hex');
  }

  /** What must be true before starting, and what you should know. Nothing here changes the repository. */
  async readiness(autopilot: Autopilot): Promise<ReadinessCheck[]> {
    const checks: ReadinessCheck[] = [];
    const add = (id: string, label: string, level: ReadinessCheck['level'], detail: string) => checks.push({ id, label, level, detail });
    add('owner', 'Your channel', this.host.pairing() && this.host.available() ? 'ok' : 'blocked',
      !this.host.pairing() ? 'Pair Telegram in Connections: questions and reports go there.' : this.host.available() ? 'Questions and reports go to your paired Telegram (and email if chosen).'
        : 'This window does not hold the Telegram connection, so Autopilot cannot run here. Open Connections and choose "Connect this chat" (Autopilot runs in the window connected to Telegram).');
    let path: string | undefined;
    try { path = this.host.resolve(autopilot.repository).path; add('repository', 'Repository', path === autopilot.repositoryPath ? 'ok' : 'blocked', path === autopilot.repositoryPath ? autopilot.repositoryPath : 'The approved folder moved. Recreate the Autopilot.'); }
    catch { add('repository', 'Repository', 'blocked', 'This repository is no longer approved. Allow it again in Connections.'); }
    if (autopilot.roadmapFile && path) {
      try { await this.syncRoadmap(autopilot); } catch (error) { add('roadmap', 'Roadmap', 'blocked', `Cannot read ${autopilot.roadmapFile}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (!checks.some(check => check.id === 'roadmap')) {
      const todo = autopilot.items.filter(item => item.state === 'todo');
      const where = autopilot.roadmapFile ? `${autopilot.roadmapFile}${autopilot.roadmapSection ? `, section "${autopilot.roadmapSection}"` : ''}: ` : '';
      const criteria = autopilot.criteria?.filter(item => item.mark === 'todo').length ?? 0;
      add('roadmap', 'Roadmap', todo.length || autopilot.items.some(item => item.state === 'failed') ? 'ok' : 'blocked',
        where + (todo.length ? `${todo.length} item${todo.length === 1 ? '' : 's'} to do${criteria ? ` and ${criteria} open acceptance criteria` : ''}${todo.some(item => item.kind === 'gate') ? `, including ${todo.filter(item => item.kind === 'gate').length} gate(s) where Jarvis waits for you` : ''}.` : 'Nothing left to do on the roadmap.'));
    }
    if (path) {
      // Commits go where the branch is checked out: another worktree when the branch lives there, else the main checkout.
      const elsewhere = autopilot.commit && autopilot.branch ? await this.branchWorktree(autopilot) : undefined;
      const where = elsewhere ?? path;
      let dirty: string | undefined; let branch: string | undefined;
      try { dirty = (await this.git(['status', '--porcelain'], where)).trim(); branch = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'], where)).trim(); }
      catch { if (autopilot.commit) add('git', 'Git', 'blocked', 'Per-item commits need a Git repository.'); }
      if (dirty !== undefined) {
        const own = autopilot.roadmapFile ? dirty.split('\n').filter(line => line.trim() && !line.slice(3).trim().endsWith(autopilot.roadmapFile!)) : dirty.split('\n').filter(Boolean);
        const place = elsewhere ? `the worktree ${relative(path, elsewhere) || elsewhere}` : 'the working tree';
        // Commits stage only what changed during the item, so earlier changes never ride along; they only stay out of it.
        if (own.length) add('git', 'Working tree', 'warning', autopilot.commit
          ? `${own.length} uncommitted change(s) in ${place}. Autopilot leaves them out of its commits, so an item that edits one of those files leaves that file for you to commit.`
          : `${own.length} uncommitted change(s) will mix with Autopilot's work.`);
        else add('git', 'Working tree', 'ok', autopilot.commit ? `Clean. Each finished item becomes a commit on ${autopilot.branch ?? branch}${elsewhere ? ` in ${place}; the main checkout is left alone` : ''}.` : 'Clean. Changes stay uncommitted for your review.');
        const target = autopilot.branch ?? branch;
        if (autopilot.commit && target && PROTECTED_BRANCHES.test(target)) add('branch', 'Branch', 'blocked', `Autopilot does not commit to ${target}. Set a feature branch.`);
        if (autopilot.commit && !autopilot.branch && target === 'HEAD') add('branch', 'Branch', 'blocked', 'The checkout is on a detached HEAD. Set a branch, so commits land on it.');
      }
    }
    const allowed = this.host.autoAllowed();
    add('mode', 'Edits and commands', autopilot.mode === 'full' && allowed ? 'ok' : 'warning',
      autopilot.mode === 'full' && allowed ? 'Claude and Codex edit and run commands inside the repository without asking you; Jarvis answers their requests and refuses pushing, merging, history rewrites, publishing, deploying, sudo, destructive deletes and paths outside the repository. Gemini cannot be held to that list, so it asks your phone before commands.' + (autopilot.pushBranches ? ' You allowed pushing feature branches (never by force or to a protected branch) and local rebases and merges.' : '')
        : autopilot.mode === 'auto' && allowed ? 'Agents edit without asking but ask your phone before shell commands (tests, builds), so Claude steps wait for you. Choose "Edit and run commands" for unattended runs.'
        : 'Agents ask your phone before each edit or command. For unattended runs allow Auto in settings and choose "Edit and run commands".');
    add('done', 'Endpoint check', autopilot.doneWhen ? 'ok' : 'warning', autopilot.doneWhen ? `Done when \`${autopilot.doneWhen}\` passes.` : 'No done-when check: "done" will mean every item finished, judged only by the checks the agents chose. Add a command that proves the endpoint (a test suite, a pipeline status).');
    if (autopilot.reviewer) add('review', 'Review', 'ok', `${autopilot.reviewer} reviews each item's changes.`);
    for (const line of quotaLines(this.quota, [autopilot.agent, ...autopilot.fallbacks], autopilot.limits.reserve, this.now()))
      add(`quota-${line.agent}`, `Quota: ${line.agent}`, line.out ? 'warning' : 'ok', line.text);
    if (this.host.extraChecks) { try { checks.push(...await this.host.extraChecks(autopilot)); } catch { /* advisory */ } }
    const other = this.list().find(item => item.id !== autopilot.id && item.repository === autopilot.repository && (item.state === 'running' || item.state === 'paused'));
    if (other) add('conflict', 'Same repository', 'blocked', `Autopilot ${other.name} is using this checkout. Stop it first.`);
    return checks;
  }

  // ---- Controlling ------------------------------------------------------------------------------------------------

  async start(name: string): Promise<{ autopilot: Autopilot; checks: ReadinessCheck[] }> {
    const autopilot = this.find(name);
    if (autopilot.state === 'running') throw new Error('Already running.');
    const checks = await this.readiness(autopilot);
    const blocked = checks.filter(check => check.level === 'blocked');
    if (blocked.length) { await this.save(); throw new Error(`Not ready: ${blocked.map(check => `${check.label}: ${check.detail}`).join(' ')}`); }
    const elsewhere = autopilot.commit && autopilot.branch ? await this.branchWorktree(autopilot) : undefined;
    if (elsewhere) {
      // Never switch the main checkout to a branch another worktree holds: commit there and leave the main checkout alone.
      if (autopilot.workdir !== elsewhere) this.note(autopilot, `${autopilot.branch} is checked out in ${relative(autopilot.repositoryPath, elsewhere) || elsewhere}; Autopilot commits there and leaves the main checkout alone.`);
      autopilot.workdir = elsewhere;
    } else delete autopilot.workdir;
    if (autopilot.commit && autopilot.branch && !elsewhere) {
      const current = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'], autopilot.repositoryPath)).trim();
      if (current !== autopilot.branch) {
        const exists = await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${autopilot.branch}`], autopilot.repositoryPath).then(() => true, () => false);
        await this.git(exists ? ['checkout', autopilot.branch] : ['checkout', '-b', autopilot.branch], autopilot.repositoryPath);
        this.note(autopilot, `${exists ? 'Switched to' : 'Created'} branch ${autopilot.branch}.`);
      }
    }
    const now = this.now();
    if (autopilot.state === 'done' || autopilot.state === 'stopped' || autopilot.state === 'draft') {
      autopilot.startedAt = now; autopilot.usedMs = 0; autopilot.endpointRounds = 0; delete autopilot.verdict; delete autopilot.finishedAt; delete autopilot.endpointEvidence;
      for (const item of autopilot.items) if (item.state === 'failed') { item.state = 'todo'; item.passes = 0; item.retries = 0; }
    }
    autopilot.deadlineAt = now + autopilot.limits.hours * HOUR;
    autopilot.state = 'running'; delete autopilot.hold; autopilot.lastDigestAt = now;
    this.note(autopilot, `Started. Working until the endpoint is reached or ${new Date(autopilot.deadlineAt).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, 'good');
    await this.save(); void this.tick().catch(() => {});
    return { autopilot, checks };
  }
  async pause(name: string) {
    const autopilot = this.find(name); if (autopilot.state !== 'running') throw new Error('Only a running Autopilot can be paused.');
    autopilot.state = 'paused'; this.note(autopilot, 'Paused by you. The current step finishes; nothing new starts.'); await this.save();
  }
  async resume(name: string) {
    const autopilot = this.find(name); if (autopilot.state !== 'paused') throw new Error('Only a paused Autopilot can be resumed.');
    autopilot.state = 'running'; delete autopilot.hold;
    if (autopilot.deadlineAt && autopilot.deadlineAt < this.now()) autopilot.deadlineAt = this.now() + autopilot.limits.hours * HOUR;
    this.note(autopilot, 'Resumed.'); await this.save(); void this.tick().catch(() => {});
  }
  /** Stops for good: open missions of this Autopilot are aborted; changes already made stay in the repository. */
  async stop(name: string) {
    const autopilot = this.find(name);
    if (autopilot.state !== 'running' && autopilot.state !== 'paused') throw new Error('This Autopilot is not running.');
    if (this.work?.id === autopilot.id) this.work.abort.abort();
    for (const item of autopilot.items) {
      if (item.mission && ['active', 'waiting'].includes(item.state)) {
        const mission = this.host.missions.list().find(entry => entry.id === item.mission);
        if (mission && !['done', 'failed', 'aborted'].includes(mission.state)) await this.host.missions.abort(mission.name).catch(() => {});
      }
      if (['active', 'waiting', 'review', 'finishing'].includes(item.state)) { item.state = item.kind === 'gate' ? 'todo' : 'failed'; item.note = 'Stopped by you.'; }
    }
    autopilot.decisions = []; autopilot.escalated = []; autopilot.state = 'stopped'; delete autopilot.hold; autopilot.finishedAt = this.now();
    this.note(autopilot, 'Stopped by you. Changes already made stay in the repository.', 'warn');
    await this.save(); await this.report(autopilot, 'stopped');
  }
  async remove(name: string) {
    const autopilot = this.find(name);
    if (autopilot.state === 'running' || autopilot.state === 'paused') throw new Error('Stop the Autopilot before removing it.');
    this.host.state.data.global.autopilots = this.all().filter(item => item.id !== autopilot.id);
    await this.host.outbox.drop(`autopilot ${autopilot.name}`); await this.save();
  }
  /** Skip a roadmap item, or give a set-aside item another try. */
  async itemAction(name: string, id: string, action: 'skip' | 'retry') {
    const autopilot = this.find(name); const item = autopilot.items.find(entry => entry.id === id);
    if (!item) throw new Error('That roadmap item no longer exists.');
    if (action === 'skip') {
      if (!['todo', 'failed', 'waiting'].includes(item.state) || (item.state === 'waiting' && item.kind !== 'gate')) throw new Error('Only items that are not running can be skipped.');
      item.state = 'skipped'; item.note = 'Skipped by you.'; autopilot.decisions = autopilot.decisions.filter(decision => decision.item !== item.id);
      await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: 'dropped' }).catch(() => {});
    } else {
      if (item.state !== 'failed' && item.state !== 'skipped') throw new Error('Only set-aside or skipped items can be retried.');
      item.state = 'todo'; item.passes = 0; item.retries = 0; item.extended = 0; delete item.note;
      await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: 'todo' }).catch(() => {});
    }
    this.note(autopilot, `${action === 'skip' ? 'Skipped' : 'Queued again'} by you: ${item.text}`); await this.save();
  }

  /** Answers one of the Autopilot's own decisions (gates, roadmap changes, reviews, the endpoint). */
  async decide(name: string, decisionId: string | undefined, option: AutopilotOption, by: 'you' | 'timeout' = 'you'): Promise<string> {
    const autopilot = this.find(name);
    const decision = decisionId ? autopilot.decisions.find(item => item.id === decisionId) : autopilot.decisions[0];
    if (!decision) throw new Error('That decision is no longer waiting. Use /decisions.');
    if (!decision.options.includes(option)) throw new Error(`Choose one of: ${decision.options.join(', ')}.`);
    autopilot.decisions = autopilot.decisions.filter(item => item.id !== decision.id);
    this.holdForStops(autopilot);
    const item = decision.item ? autopilot.items.find(entry => entry.id === decision.item) : undefined;
    const who = by === 'you' ? 'You chose' : 'No answer in time; Jarvis chose';
    let reply = `${autopilot.name}: ${AUTOPILOT_OPTION_LABEL[option].toLowerCase()}.`;
    switch (decision.kind) {
      case 'gate':
        if (item) { item.state = option === 'done' ? 'done' : 'skipped'; item.endedAt = this.now(); item.note = option === 'done' ? 'Opened by you.' : 'Skipped by you.';
          await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: option === 'done' ? 'done' : 'dropped' }).catch(() => {}); }
        reply = `${autopilot.name}: ${option === 'done' ? 'gate passed' : 'gate skipped'}; continuing.`; break;
      case 'roadmap': if (option === 'apply' && item) await this.applyProposals(autopilot, item, decision.payload ?? {}); break;
      case 'review': if (option === 'fix' && item) this.addAfter(autopilot, item, `Address the review of "${clip(item.text, 120)}"`, 'review', decision.payload?.findings); break;
      case 'endpoint':
        if (option === 'fix') { autopilot.endpointRounds++; this.addEndpointFix(autopilot); }
        else await this.finish(autopilot, 'not reached');
        break;
      case 'hook': if (item) { item.state = option === 'retry' ? 'finishing' : 'done'; if (option === 'skip') item.endedAt = this.now(); } break;
      case 'deadline':
        if (option === 'extend') { autopilot.deadlineAt = this.now() + autopilot.limits.hours * HOUR; reply = `${autopilot.name}: extended by ${autopilot.limits.hours} hours.`; }
        else await this.finish(autopilot, autopilot.items.some(entry => entry.state === 'done') ? 'partial' : 'not reached');
        break;
      case 'order':
        if (item && option === 'retry') { item.state = 'todo'; item.passes = 0; item.retries = 0; item.extended = 0; delete item.note; delete item.blocked;
          await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: 'todo' }).catch(() => {}); reply = `${autopilot.name}: "${clip(item.text, 80)}" runs again.`; }
        if (item && option === 'skip') { item.state = 'skipped'; item.note = 'Skipped by you after it was set aside.';
          await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: 'dropped' }).catch(() => {}); reply = `${autopilot.name}: skipped "${clip(item.text, 80)}"; the next item starts.`; }
        break;
      case 'item': case 'quota': break;
    }
    this.note(autopilot, `${who} "${AUTOPILOT_OPTION_LABEL[option]}" for: ${clip(decision.text, 140)}`, by === 'you' ? 'info' : 'warn');
    await this.save(); void this.tick().catch(() => {});
    return reply;
  }
  private async ask(autopilot: Autopilot, decision: Omit<AutopilotDecision, 'id' | 'createdAt'>) {
    if (autopilot.decisions.some(item => item.kind === decision.kind && item.item === decision.item)) return;
    const full: AutopilotDecision = { ...decision, id: randomBytes(4).toString('hex'), createdAt: this.now() };
    autopilot.decisions.push(full);
    if (full.stop) autopilot.hold = `Waiting for you: ${clip(full.text, 120)}`;
    this.note(autopilot, `Waiting for you: ${clip(full.text, 160)}`, 'warn');
    await this.host.ask?.(autopilot, full).catch(() => {});
    this.copyToEmail(autopilot, `Autopilot ${autopilot.name} needs you`, `${full.text}\n\nAnswer with the buttons in Telegram, /decide ${full.id} <${full.options.join('|')}>, or in Jarvis's Autopilot view.`);
  }
  /** Telegram carries the buttons; a chosen email address gets a copy so a question is not missed. */
  private copyToEmail(autopilot: Autopilot, subject: string, text: string) {
    const emails = autopilot.destinations.filter(item => item.startsWith('email:'));
    if (!emails.length) return;
    this.host.outbox.enqueue({ source: `autopilot ${autopilot.name}`, owner: autopilot.owner, destinations: emails, subject, text });
    void this.host.outbox.flush().catch(() => {});
  }
  private notify(autopilot: Autopilot, text: string, subject = `Autopilot ${autopilot.name}`) {
    this.host.outbox.enqueue({ source: `autopilot ${autopilot.name}`, owner: autopilot.owner, destinations: autopilot.destinations, subject, text: `Autopilot ${autopilot.name}: ${text}` });
    void this.host.outbox.flush().catch(() => {});
  }

  // ---- Quota ------------------------------------------------------------------------------------------------------

  /** Every background turn reports the provider's plan windows here. */
  usage(agent: AgentId, usage: Usage | undefined, ok: boolean) {
    observe(this.quota, agent, usage, this.now()); if (ok) succeeded(this.quota, agent);
    void this.host.state.save();
  }
  /** Before each unit of mission work: a paused Autopilot starts nothing, and the provider must have quota left. */
  provider(mission: Mission): { agent: AgentId } | { until: number } | undefined {
    const autopilot = this.owns(mission); if (!autopilot) return undefined;
    if (autopilot.state !== 'running' || autopilot.hold) return { until: this.now() + 30_000 };
    // Back to the primary provider as soon as it has quota again; each step is briefed from the mission record, so nothing is lost.
    const pick = choose(this.quota, autopilot.agent, autopilot.fallbacks, autopilot.limits.reserve, this.now());
    if (pick.agent) return { agent: pick.agent };
    void this.outOfQuota(autopilot, pick.until);
    return { until: pick.until };
  }
  /** A usage limit refused a mission turn: record it, then continue on a fallback provider or wait for the reset. */
  limited(mission: Mission, resetsAt: number | undefined): { agent: AgentId } | { until: number } | undefined {
    const until = refused(this.quota, mission.agent, resetsAt, this.now());
    const autopilot = this.owns(mission);
    if (!autopilot) return { until };
    const pick = choose(this.quota, autopilot.agent, autopilot.fallbacks, autopilot.limits.reserve, this.now());
    if (pick.agent) {
      if (pick.agent !== mission.agent) this.note(autopilot, `${mission.agent} is out of quota; continuing with ${pick.agent}.`, 'warn');
      if (autopilot.rules.quota === 'notify' && pick.agent !== mission.agent) this.notify(autopilot, `${mission.agent} ran out of quota; continuing with ${pick.agent}.`);
      return { agent: pick.agent };
    }
    void this.outOfQuota(autopilot, pick.until);
    return { until: pick.until };
  }
  private async outOfQuota(autopilot: Autopilot, until: number) {
    autopilot.quotaUntil = until;
    if (autopilot.quotaNoticeUntil && autopilot.quotaNoticeUntil >= until - MINUTE) return;
    autopilot.quotaNoticeUntil = until;
    const when = new Date(until).toISOString().slice(11, 16);
    this.note(autopilot, `Every provider is out of quota; resuming around ${when} UTC.`, 'warn');
    if (autopilot.rules.quota === 'notify') this.notify(autopilot, `every provider is out of quota. Work resumes by itself around ${when} UTC.`);
    if (autopilot.rules.quota === 'stop') await this.ask(autopilot, { kind: 'quota', stop: true, options: ['continue'], fallback: 'continue', text: `Every provider is out of quota (resets around ${when} UTC). Continue when quota returns?` });
    await this.save();
  }

  // ---- The loop ---------------------------------------------------------------------------------------------------

  startLoop() { if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 15_000); this.timer.unref(); } }
  stopLoop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.work?.abort.abort(); }

  async tick(): Promise<void> {
    if (this.ticking || !this.host.available()) return;
    this.ticking = true;
    try {
      const running = this.list().filter(item => item.state === 'running' || item.state === 'paused');
      // Save (and repaint views) only when something actually changed, not on every tick.
      const before = JSON.stringify(running);
      for (const autopilot of running) {
        try { await this.syncRoadmap(autopilot); } catch (error) { this.note(autopilot, `Cannot read the roadmap file: ${error instanceof Error ? error.message : String(error)}`, 'bad'); }
        await this.reconcile(autopilot);
        await this.timeouts(autopilot);
        this.stall(autopilot);
        this.digest(autopilot);
      }
      if (JSON.stringify(running) !== before) await this.save();
      if (this.work || this.host.missions.busy || this.host.blocked?.()) return;
      for (const autopilot of running.filter(item => item.state === 'running').sort((a, b) => a.updatedAt - b.updatedAt)) {
        if (await this.advance(autopilot)) break;
      }
    } finally { this.ticking = false; }
  }
  /** Follows each item's mission: answers its decisions by the rules, and picks up finished work. */
  private async reconcile(autopilot: Autopilot) {
    const missions = this.host.missions.list();
    // A finished mission's time joins the Autopilot's work time once, before history pruning can drop the mission.
    for (const item of autopilot.items) {
      const mission = item.mission && item.folded !== item.mission ? missions.find(entry => entry.id === item.mission) : undefined;
      if (mission && ['done', 'failed', 'aborted'].includes(mission.state)) { autopilot.usedMs += mission.usedMs; item.folded = mission.id; }
    }
    autopilot.escalated = autopilot.escalated.filter(entry => missions.some(mission => mission.id === entry.mission && mission.decision?.id === entry.id));
    this.holdForStops(autopilot);
    for (const item of autopilot.items) {
      if (!item.mission || !['active', 'waiting'].includes(item.state) || item.kind === 'gate') continue;
      const mission = missions.find(entry => entry.id === item.mission);
      if (!mission) { item.state = 'failed'; item.note = 'Its mission was removed.'; this.note(autopilot, `Set aside (mission removed): ${item.text}`, 'bad'); continue; }
      if (mission.state === 'done') { await this.completed(autopilot, item, mission); continue; }
      if (mission.state === 'aborted' || mission.state === 'failed') {
        item.state = 'failed'; item.endedAt = this.now(); item.note ??= mission.state === 'failed' ? 'The repository approval changed.' : 'Set aside after repeated failures.';
        this.note(autopilot, `Set aside: ${item.text} (${item.note})`, 'bad');
        if (mission.state === 'failed') { autopilot.state = 'paused'; autopilot.hold = 'The repository approval changed.'; this.notify(autopilot, 'paused: the repository approval was revoked or moved.'); }
        continue;
      }
      if (mission.state === 'awaiting' && mission.decision) { await this.missionDecision(autopilot, item, mission); continue; }
      item.state = 'active';
    }
  }
  /** "Stop and ask" holds everything while any such question is open, whichever was answered first. */
  private holdForStops(autopilot: Autopilot) {
    const own = autopilot.decisions.find(item => item.stop);
    const escalated = autopilot.escalated.find(entry => entry.stop);
    if (own) autopilot.hold = `Waiting for you: ${clip(own.text, 120)}`;
    else if (escalated) { if (!autopilot.hold?.startsWith('Waiting for you')) autopilot.hold = 'Waiting for you: a decision on the current item'; }
    else if (autopilot.hold?.startsWith('Waiting for you')) delete autopilot.hold;
  }
  /**
   * Nothing runs and every remaining path waits for your answer: tell you at once instead of in the next digest. A short
   * grace period lets the next independent item start first, so a single question is not reported as a stall.
   */
  private stall(autopilot: Autopilot) {
    const now = this.now();
    const working = this.work?.id === autopilot.id || autopilot.items.some(item => ['active', 'review', 'finishing'].includes(item.state));
    const missions = this.host.missions.list();
    const waiting = [...autopilot.decisions.filter(decision => decision.kind !== 'gate').map(decision => decision.text),
      ...autopilot.escalated.map(entry => missions.find(mission => mission.id === entry.mission)?.decision?.text ?? '').filter(Boolean)];
    const quota = !!autopilot.quotaUntil && autopilot.quotaUntil > now;
    if (autopilot.state !== 'running' || working || quota || !waiting.length) { delete autopilot.stalled; return; }
    if (!autopilot.stalled) { autopilot.stalled = { since: now }; return; }
    if (autopilot.stalled.notified || now - autopilot.stalled.since < STALL_GRACE) return;
    autopilot.stalled.notified = true;
    this.note(autopilot, `Nothing is running: ${waiting.length} question(s) wait for you.`, 'warn');
    this.notify(autopilot, `nothing is running; all remaining work waits for your answer${waiting.length === 1 ? '' : 's'}:\n${waiting.slice(0, 5).map(text => `- ${clip(oneLine(text), 220)}`).join('\n')}${autopilot.answerWithinHours ? `\nWithout an answer Jarvis takes the default after ${autopilot.answerWithinHours} h where there is one.` : ''}`);
  }
  /** Mission time plus Autopilot's own work (reviews, commits, checks): what "minutes of work" means. */
  workMs(autopilot: Autopilot): number {
    const missions = this.host.missions.list();
    return autopilot.usedMs + autopilot.items.reduce((sum, item) => {
      const mission = item.mission && item.folded !== item.mission ? missions.find(entry => entry.id === item.mission) : undefined;
      return sum + (mission?.usedMs ?? 0);
    }, 0);
  }
  private ruleFor(mission: Mission): RuleKey {
    const decision = mission.decision!; const step = decision.step ? mission.steps.find(entry => entry.id === decision.step) : undefined;
    switch (decision.kind) {
      case 'plan': return 'plan';
      case 'checkpoint': return 'checkpoint';
      case 'interrupted': return 'restart';
      case 'budget': return 'budget';
      case 'step-failed': return step?.problem?.startsWith('The agent reported it was blocked') ? 'blocked' : 'failure';
      default: return 'failure';
    }
  }
  /** What "handle it" means for a mission decision. */
  private defaultAnswer(autopilot: Autopilot, item: AutopilotItem, mission: Mission): { option: DecisionOption; note?: string | undefined; text: string } {
    const decision = mission.decision!; const step = decision.step ? mission.steps.find(entry => entry.id === decision.step) : undefined;
    const retry = item.retries < autopilot.limits.retries;
    switch (decision.kind) {
      case 'plan': return { option: 'approve', text: `approved the plan for "${clip(item.text, 80)}" (${mission.steps.length} steps)` };
      case 'checkpoint': return { option: 'continue', text: `continued past the checkpoint after step ${step?.id}` };
      case 'interrupted': return (item.restarts ?? 0) <= autopilot.limits.retries ? { option: 'retry', text: `re-ran ${step ? `step ${step.id}` : 'planning'} after the restart` }
        : { option: 'abort', text: 'set the item aside: it was interrupted by restarts too often' };
      case 'budget': return item.extended < 1 ? { option: 'extend', text: 'extended the item\'s time budget once' } : { option: 'abort', text: 'set the item aside: it ran out of time twice' };
      case 'final-failed': return { option: 'skip', text: 'accepted the item as partially verified; the endpoint check will catch remaining problems' };
      case 'planning-failed': return retry ? { option: 'retry', text: 'retried planning' } : { option: 'abort', text: 'set the item aside: planning kept failing' };
      default: {
        if (!retry) return { option: 'abort', text: `set the item aside after ${item.retries + 1} failed attempt(s); it gets a second pass at the end` };
        const blocked = step?.problem?.startsWith('The agent reported it was blocked');
        return { option: 'retry', text: blocked ? `told the agent to choose a reasonable assumption and retried step ${step?.id}` : `retried step ${step?.id} with the failure output`,
          note: blocked ? `${step!.problem}\nThe owner is away. Do not wait for them: choose the most reasonable assumption consistent with the endpoint and standing instructions, state it in your reply, and complete the step.` : step?.problem };
      }
    }
  }
  private async missionDecision(autopilot: Autopilot, item: AutopilotItem, mission: Mission) {
    const decision = mission.decision!;
    const escalated = autopilot.escalated.find(entry => entry.id === decision.id);
    if (escalated) {
      item.state = 'waiting';
      const hours = autopilot.answerWithinHours;
      if (hours > 0 && this.now() - escalated.at >= hours * HOUR) {
        const answer = this.defaultAnswer(autopilot, item, mission);
        autopilot.escalated = autopilot.escalated.filter(entry => entry.id !== decision.id);
        this.note(autopilot, `No answer within ${hours} h; Jarvis ${answer.text}.`, 'warn');
        this.notify(autopilot, `no answer within ${hours} h, so Jarvis ${answer.text}.`);
        await this.answer(autopilot, item, mission, answer);
      } else if (this.now() - (escalated.remindedAt ?? escalated.at) >= this.remindEvery(autopilot)) {
        escalated.remindedAt = this.now();
        await this.host.escalate?.(mission, autopilot).catch(() => {});
        this.copyToEmail(autopilot, `Reminder: Autopilot ${autopilot.name} is waiting for you`, `Still waiting: ${decision.text}`);
      }
      return;
    }
    const step = decision.step ? mission.steps.find(entry => entry.id === decision.step) : undefined;
    if (step?.report) this.learn(autopilot, step.report);
    if (decision.kind === 'step-failed' && step?.problem?.startsWith(BLOCKED)) {
      const reason = step.problem.slice(BLOCKED.length);
      if (item.blocked?.decision !== decision.id) {
        const same = !!item.blocked && item.blocked.step === step.id && sameReason(item.blocked.reason, reason);
        item.blocked = { step: step.id, decision: decision.id, reason: clip(reason, 400), count: same ? item.blocked!.count + 1 : 1 };
      }
      // The same wall twice: another retry will not get past it. Set the item aside and say what needs fixing.
      if (item.blocked.count >= 2) {
        const text = `the agent was blocked ${item.blocked.count} times on step ${step.id} for the same reason, so Jarvis set "${clip(item.text, 120)}" aside instead of retrying: ${clip(reason, 400)}`;
        this.note(autopilot, `Set aside: ${text}`, 'bad'); this.notify(autopilot, `${text}\nFix the cause, then retry the item.`);
        await this.answer(autopilot, item, mission, { option: 'abort' });
        item.note = `Blocked ${item.blocked.count} times: ${clip(reason, 240)}`;
        return;
      }
    }
    const rule = this.ruleFor(mission); const action = autopilot.rules[rule];
    if (action === 'auto' || action === 'notify') {
      const answer = this.defaultAnswer(autopilot, item, mission);
      this.note(autopilot, `Jarvis ${answer.text}.`, answer.option === 'abort' ? 'bad' : 'info');
      if (action === 'notify') this.notify(autopilot, `Jarvis ${answer.text}.`);
      await this.answer(autopilot, item, mission, answer);
      return;
    }
    item.state = 'waiting';
    autopilot.escalated.push({ id: decision.id, mission: mission.id, at: this.now(), stop: action === 'stop' });
    if (action === 'stop') autopilot.hold = `Waiting for you: ${decision.kind} on "${clip(item.text, 80)}"`;
    const after = action === 'stop' ? 'everything else waits' : autopilot.whileWaiting === 'hold' ? 'later items wait' : 'other items continue';
    this.note(autopilot, `Asked you about ${decision.kind} on "${clip(item.text, 80)}" (${after}): ${clip(oneLine(decision.text), 200)}`, 'warn');
    await this.host.escalate?.(mission, autopilot).catch(() => {});
    this.copyToEmail(autopilot, `Autopilot ${autopilot.name} needs you`, `${decision.text}\n\nAnswer with the buttons in Telegram or in Jarvis's Autopilot view.`);
  }
  private remindEvery(autopilot: Autopilot) { return autopilot.answerWithinHours > 0 ? Math.max(HOUR, autopilot.answerWithinHours * HOUR / 2) : 4 * HOUR; }
  private async answer(autopilot: Autopilot, item: AutopilotItem, mission: Mission, answer: { option: DecisionOption; note?: string | undefined }) {
    if (answer.option === 'retry' && mission.decision?.kind !== 'interrupted') item.retries++;
    if (answer.option === 'retry' && mission.decision?.kind === 'interrupted') item.restarts = (item.restarts ?? 0) + 1;
    if (answer.option === 'extend') item.extended++;
    if (answer.option === 'abort') item.note = 'Set aside after repeated failures.';
    try { await this.host.missions.decide(mission.name, mission.decision!.id, answer.option, answer.note); item.state = answer.option === 'abort' ? 'failed' : 'active'; }
    catch (error) { this.note(autopilot, `Could not answer the mission: ${error instanceof Error ? error.message : String(error)}`, 'bad'); }
  }
  /** Reminders for Autopilot decisions, and the default answer when nobody replies within the configured time. */
  private async timeouts(autopilot: Autopilot) {
    for (const decision of [...autopilot.decisions]) {
      const hours = autopilot.answerWithinHours;
      if (hours > 0 && decision.fallback && this.now() - decision.createdAt >= hours * HOUR) {
        this.notify(autopilot, `no answer within ${hours} h on "${clip(decision.text, 120)}", so Jarvis chose "${AUTOPILOT_OPTION_LABEL[decision.fallback]}".`);
        await this.decide(autopilot.name, decision.id, decision.fallback, 'timeout').catch(() => {});
      } else if (this.now() - (decision.remindedAt ?? decision.createdAt) >= this.remindEvery(autopilot)) {
        decision.remindedAt = this.now();
        await this.host.ask?.(autopilot, decision).catch(() => {});
      }
    }
  }
  private digest(autopilot: Autopilot) {
    if (!autopilot.digestHours || autopilot.state !== 'running' && autopilot.state !== 'paused') return;
    const last = autopilot.lastDigestAt ?? autopilot.startedAt ?? this.now();
    if (this.now() - last < autopilot.digestHours * HOUR) return;
    autopilot.lastDigestAt = this.now();
    if (!autopilot.changes) return;
    autopilot.changes = 0;
    this.host.outbox.enqueue({ source: `autopilot ${autopilot.name}`, owner: autopilot.owner, destinations: autopilot.destinations, subject: `Autopilot ${autopilot.name}: progress`, text: this.summary(autopilot, 'digest') });
    void this.host.outbox.flush().catch(() => {});
  }

  /** One unit of Autopilot work. Returns true when it used the work slot (or started a mission). */
  private async advance(autopilot: Autopilot): Promise<boolean> {
    if (autopilot.hold) return false;
    const now = this.now();
    if (autopilot.deadlineAt && now > autopilot.deadlineAt && !autopilot.decisions.some(item => item.kind === 'deadline')) {
      await this.ask(autopilot, { kind: 'deadline', stop: true, options: ['extend', 'finish'], fallback: 'finish', text: `The ${autopilot.limits.hours}-hour limit is reached with ${autopilot.items.filter(item => item.state === 'todo').length} item(s) left. Extend, or finish and report?` });
      return false;
    }
    const finishing = autopilot.items.find(item => item.state === 'finishing');
    if (finishing) { await this.slot(autopilot, signal => this.finalize(autopilot, finishing, signal)); return true; }
    const review = autopilot.items.find(item => item.state === 'review');
    if (review) { await this.slot(autopilot, signal => this.review(autopilot, review, signal)); return true; }
    for (const gate of autopilot.items.filter(item => item.kind === 'gate' && item.state === 'waiting' && item.until && now - (item.polledAt ?? 0) >= GATE_POLL)) {
      gate.polledAt = now;
      const evidence = await this.slot(autopilot, signal => this.run(gate.until!, autopilot.repositoryPath, signal, 2 * MINUTE));
      if (evidence?.passed) {
        gate.state = 'done'; gate.endedAt = this.now(); gate.note = `Opened: \`${gate.until}\` passed.`;
        autopilot.decisions = autopilot.decisions.filter(item => item.item !== gate.id);
        this.note(autopilot, `Gate passed by itself: ${gate.text}`, 'good'); this.notify(autopilot, `gate passed ("${gate.text}"); continuing.`);
        await this.markRoadmap(autopilot, { key: roadmapKey(gate.text), mark: 'done' }).catch(() => {});
      }
      return true;
    }
    if (autopilot.items.some(item => item.state === 'active')) return false;
    if (autopilot.decisions.some(item => item.kind === 'item' || item.kind === 'order')) return false;
    const waiting = autopilot.items.filter(item => item.state === 'waiting');
    if (waiting.length && autopilot.whileWaiting === 'hold') return false;
    // Independent items may run past a waiting one, but never more than the open-mission limit of them waiting at once.
    if (waiting.filter(item => item.kind === 'task').length >= MAX_ACTIVE) return false;
    const next = autopilot.items.find(item => item.state === 'todo');
    if (next && autopilot.whileWaiting === 'hold') {
      // In order: an item set aside blocks the ones after it, which build on it. You decide; Jarvis does not guess.
      const behind = autopilot.items.slice(0, autopilot.items.indexOf(next)).find(item => item.kind === 'task' && item.state === 'failed');
      if (behind) {
        await this.ask(autopilot, { kind: 'order', stop: false, item: behind.id, options: ['retry', 'skip'],
          text: `"${clip(behind.text, 160)}" was set aside${behind.note ? ` (${clip(behind.note, 300)})` : ''}. The items after it build on it, so they wait. Fix the cause and retry it, or skip it and continue with the next item?` });
        return false;
      }
    }
    // Nothing passes a gate that is still waiting for you.
    const gate = autopilot.items.findIndex(item => item.kind === 'gate' && item.state === 'waiting');
    if (next && gate >= 0 && autopilot.items.indexOf(next) > gate) return false;
    if (next?.kind === 'gate') {
      // A gate is a barrier: it opens only after everything before it has finished.
      const index = autopilot.items.indexOf(next);
      if (autopilot.items.slice(0, index).some(item => !FINISHED.includes(item.state))) return false;
      next.state = 'waiting'; next.startedAt = now;
      this.note(autopilot, `Reached a gate: ${next.text}`, 'warn');
      await this.ask(autopilot, { kind: 'gate', stop: false, item: next.id, options: ['done', 'skip'],
        text: `Your turn: ${next.text}${next.until ? `\nJarvis checks \`${next.until}\` every 5 minutes and continues by itself when it passes.` : '\nTell Jarvis when it is done.'}` });
      return false;
    }
    if (next) {
      if (this.host.missions.openCount() >= MAX_ACTIVE) return false;
      const pick = choose(this.quota, autopilot.agent, autopilot.fallbacks, autopilot.limits.reserve, now);
      if (!pick.agent) { await this.outOfQuota(autopilot, pick.until); return false; }
      delete autopilot.quotaUntil;
      await this.begin(autopilot, next, pick.agent);
      return true;
    }
    if (waiting.length || autopilot.decisions.length) return false;
    // Everything has run once: set-aside items get a second pass, then the endpoint decides.
    const again = autopilot.items.filter(item => item.state === 'failed' && item.passes < 2 && item.kind === 'task');
    if (again.length) {
      for (const item of again) { item.state = 'todo'; item.retries = 0; item.extended = 0; item.note = 'Second pass.'; }
      this.note(autopilot, `Second pass for ${again.length} set-aside item(s).`); return false;
    }
    await this.slot(autopilot, signal => this.endpoint(autopilot, signal));
    return true;
  }
  private async slot<T>(autopilot: Autopilot, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const abort = new AbortController(); this.work = { id: autopilot.id, abort };
    const started = this.now();
    try { return await work(abort.signal); }
    catch (error) { if (!abort.signal.aborted) this.note(autopilot, error instanceof Error ? error.message : String(error), 'bad'); return undefined; }
    finally { this.work = undefined; autopilot.usedMs += this.now() - started; await this.save(); }
  }
  private objective(autopilot: Autopilot, item: AutopilotItem): string {
    const index = autopilot.items.indexOf(item); const work = autopilot.items.filter(entry => entry.kind === 'task');
    const near = autopilot.items.slice(Math.max(0, index - 8), index + 14);
    const mark = (entry: AutopilotItem) => entry === item ? '▶' : entry.kind === 'gate' && !FINISHED.includes(entry.state) ? '⛩' : entry.state === 'done' ? '✓' : entry.state === 'failed' ? '✗' : entry.state === 'skipped' ? '↷' : '○';
    const parts = [
      `Autopilot "${autopilot.name}", roadmap item ${work.indexOf(item) + 1} of ${work.length}: ${item.text}`,
      ...(item.detail ? [`Details for this item:\n${clip(item.detail, 1200)}`] : []),
      `Endpoint the whole run must reach: ${clip(autopilot.endpoint, 500)}`,
      ...(autopilot.acceptance.length ? ['Endpoint criteria:', ...autopilot.acceptance.slice(0, 6).map(entry => `- ${clip(entry, 160)}`)] : []),
      ...(autopilot.criteria?.some(entry => entry.mark === 'todo') ? [`Open acceptance criteria of this roadmap section${autopilot.roadmapSection ? ` (${autopilot.roadmapSection})` : ''}:`, ...autopilot.criteria.filter(entry => entry.mark === 'todo').slice(0, 8).map(entry => `- ${clip(entry.text, 200)}`)] : []),
      `Roadmap (✓ done, ▶ this item, ○ later, ⛩ gate for the owner, ✗ set aside):`, ...near.map(entry => `${mark(entry)} ${clip(entry.text, 110)}`),
      ...(autopilot.notes?.length ? ['What earlier items found (their NOTE+ lines; trust but check):', ...autopilot.notes.map(entry => `- ${clip(entry, 240)}`)] : []),
      ...(autopilot.playbook ? [`Standing instructions from the owner (follow them, including how to handle interruptions):\n${clip(autopilot.playbook, 1100)}`] : []),
    ];
    // The rules always reach the agent; the context above is what gets shortened when everything does not fit.
    const rules = [
      'The owner is away and does not answer questions during a step: choose the most reasonable assumption and state it, or end with "STEP RESULT: blocked - <reason>". Report blocked only for something you cannot work around (look for another way first, such as an isolated test stack).',
      `Work only on this item; later roadmap items come after it. ${autopilot.pushBranches ? 'Do not merge or deploy. Push only when this item or the standing instructions ask for it: this item\'s feature branch, never by force, never a protected branch.' : 'Do not push, merge or deploy.'} If this item shows the roadmap is missing work or has obsolete work, add lines "ROADMAP+ <new item>" or "ROADMAP- <existing item>" to your final reply.`,
      'Make the plan\'s final verification prove this item\'s outcome, not only that a step ran: for a pushed branch or merge request, check its pipeline result, not just that the branch exists.',
      'If you learn something later items need (how to run the test stack, where local fixtures or credential files live, a trap to avoid), add a line "NOTE+ <fact>" to your final reply. Never write secret values in it.',
    ].join('\n');
    return `${clip(parts.join('\n'), OBJECTIVE_LIMIT - rules.length - 1)}\n${rules}`;
  }
  private async begin(autopilot: Autopilot, item: AutopilotItem, agent: AgentId) {
    let name = `${autopilot.name}-${++autopilot.seq}`;
    const taken = new Set(this.host.missions.list().map(mission => mission.name));
    while (taken.has(name)) name = `${autopilot.name}-${++autopilot.seq}`;
    try { item.startSha = (await this.git(['rev-parse', 'HEAD'], autopilot.repositoryPath)).trim(); } catch { delete item.startSha; }
    try { item.snapshot = await snapshot((args, cwd) => this.git(args, cwd), autopilot.repositoryPath); } catch { delete item.snapshot; }
    delete item.changed; delete item.reviewNote; delete item.commit;
    const mode = autopilot.mode !== 'ask' && this.host.autoAllowed() ? autopilot.mode : 'ask';
    try {
      const mission = await this.host.missions.create({ name, repository: autopilot.repository, repositoryPath: autopilot.repositoryPath, objective: this.objective(autopilot, item),
        agent, mode, autopilot: autopilot.id, quiet: true, ...(autopilot.pushBranches ? { allow: { branches: true } } : {}), budget: { maxSteps: 8, maxMinutes: autopilot.limits.itemMinutes, stepMinutes: Math.min(60, autopilot.limits.itemMinutes) } });
      item.mission = mission.id; item.missionName = mission.name; item.state = 'active'; item.passes++; item.startedAt = this.now(); delete item.endedAt;
      this.note(autopilot, `Started "${clip(item.text, 120)}" with ${agent}${item.passes > 1 ? ` (pass ${item.passes})` : ''}.`);
    } catch (error) {
      item.state = 'failed'; item.note = error instanceof Error ? error.message : String(error); item.passes++;
      this.note(autopilot, `Could not start "${clip(item.text, 80)}": ${item.note}`, 'bad');
    }
  }
  /** A mission finished: record it, apply roadmap proposals, then review or finish the item. */
  private async completed(autopilot: Autopilot, item: AutopilotItem, mission: Mission) {
    item.verdict = mission.verdict ?? 'unverified'; item.endedAt = this.now();
    const reports = mission.steps.map(step => step.report ?? '').join('\n');
    const last = [...mission.steps].reverse().find(step => step.report)?.report ?? '';
    item.summary = clip(oneLine(last.replace(/STEP RESULT:.*$/gim, '').replace(/^\s*(?:ROADMAP\s*[+-]|NOTE\+).*$/gim, '')), 600);
    this.note(autopilot, `Finished "${clip(item.text, 100)}" (${item.verdict}).`, item.verdict === 'verified' ? 'good' : 'info');
    this.learn(autopilot, reports);
    const proposals = parseProposals(reports);
    if (proposals.add.length || proposals.drop.length) {
      const action = autopilot.rules.roadmap;
      const text = [`The agent proposes roadmap changes after "${clip(item.text, 100)}":`, ...proposals.add.map(entry => `+ ${entry}`), ...proposals.drop.map(entry => `- ${entry}`)].join('\n');
      if (action === 'auto' || action === 'notify') { await this.applyProposals(autopilot, item, proposals); if (action === 'notify') this.notify(autopilot, `updated the roadmap.\n${text}`); }
      else await this.ask(autopilot, { kind: 'roadmap', stop: action === 'stop', item: item.id, options: ['apply', 'ignore'], fallback: 'apply', text, payload: proposals });
    }
    item.state = autopilot.reviewer && !item.reviewed && item.source !== 'review' ? 'review' : 'finishing';
  }
  /** Keeps what agents report for later items ("NOTE+" lines), newest last, without repeats. */
  private learn(autopilot: Autopilot, text: string) {
    const notes = autopilot.notes ?? [];
    for (const note of parseNotes(text)) {
      const fact = clip(oneLine(note), 300);
      if (notes.some(entry => sameReason(entry, fact, 0.85) && entry.length >= fact.length)) continue;
      const index = notes.findIndex(entry => sameReason(entry, fact, 0.85)); if (index >= 0) notes.splice(index, 1);
      notes.push(fact);
    }
    if (notes.length) autopilot.notes = notes.slice(-MAX_NOTES);
  }
  private async applyProposals(autopilot: Autopilot, item: AutopilotItem, proposals: { add?: string[]; drop?: string[] }) {
    const room = Math.max(0, MAX_ITEMS - autopilot.items.length);
    const add = (proposals.add ?? []).filter(text => !autopilot.items.some(entry => roadmapKey(entry.text) === roadmapKey(text))).slice(0, room);
    let anchor = item;
    for (const text of add) { const parsed = parseItem(text); const added = this.item(parsed.text, parsed.kind, 'todo', 'jarvis', parsed.until); autopilot.items.splice(autopilot.items.indexOf(anchor) + 1, 0, added); anchor = added; }
    const dropped: AutopilotItem[] = [];
    for (const text of proposals.drop ?? []) {
      const target = autopilot.items.find(entry => entry.state === 'todo' && entry.kind === 'task' && roadmapKey(entry.text) === roadmapKey(text));
      if (target) { target.state = 'skipped'; target.note = 'Dropped by the agent\'s roadmap proposal.'; dropped.push(target); }
    }
    if (!add.length && !dropped.length) return;
    try {
      if (add.length) await this.markRoadmap(autopilot, { add, after: roadmapKey(item.text) });
      for (const target of dropped) await this.markRoadmap(autopilot, { key: roadmapKey(target.text), mark: 'dropped' });
    } catch (error) { this.note(autopilot, `Could not update the roadmap file: ${error instanceof Error ? error.message : String(error)}`, 'bad'); }
    this.note(autopilot, `Roadmap updated: ${add.length} added, ${dropped.length} dropped.`);
  }
  private addAfter(autopilot: Autopilot, item: AutopilotItem, text: string, source: AutopilotItem['source'], detail?: string) {
    if (autopilot.items.length >= MAX_ITEMS) { this.note(autopilot, 'The roadmap is full; no follow-up item was added.', 'warn'); return; }
    const added = this.item(text, 'task', 'todo', source, undefined, detail);
    autopilot.items.splice(autopilot.items.indexOf(item) + 1, 0, added);
    this.note(autopilot, `Added: ${text}`);
  }
  /** A second provider reviews the item's changes, read-only. "Changes" adds a fix item by the rules. */
  private async review(autopilot: Autopilot, item: AutopilotItem, signal: AbortSignal) {
    item.reviewed = true;
    const candidates = [autopilot.reviewer!, ...[autopilot.agent, ...autopilot.fallbacks].filter(agent => agent !== autopilot.reviewer)];
    const executor = this.host.missions.list().find(mission => mission.id === item.mission)?.agent ?? autopilot.agent;
    const pick = choose(this.quota, candidates[0]!, candidates.slice(1).filter(agent => agent !== executor), autopilot.limits.reserve, this.now());
    if (!pick.agent) { this.note(autopilot, `Review skipped for "${clip(item.text, 80)}": no reviewer has quota.`, 'warn'); item.state = 'finishing'; return; }
    let diff = '';
    try { diff = await this.changesText(autopilot, item); } catch { diff = '(Git diff unavailable: inspect the files the summary names.)'; }
    if (!diff.trim()) { item.state = 'finishing'; item.reviewNote = 'No changes were found in any worktree.'; this.note(autopilot, `No changes to review for "${clip(item.text, 80)}" in any worktree.`, 'warn'); return; }
    const prompt = [`Review the changes made for roadmap item "${item.text}" of Autopilot "${autopilot.name}". This is a read-only review: do not modify files, run builds or contact anyone.`,
      `Endpoint: ${clip(autopilot.endpoint, 400)}`, ...(autopilot.playbook ? [`Owner's standing instructions:\n${clip(autopilot.playbook, 800)}`] : []),
      `Executor's summary: ${item.summary ?? 'none'}`, `Changes (every worktree that changed during the item, each against where it stood when the item started):\n${diff}`,
      'Look for correctness bugs, missing tests for new behaviour, security problems and clear violations of the instructions. Ignore style preferences.',
      'Jarvis reads your reply: do not add sign-offs, handoff receipts or report templates from your personal instructions.',
      'End with exactly one line: "REVIEW: approve"; or "REVIEW: changes", preceded by a short numbered list of findings; or "REVIEW: cannot-review - <reason>" when the changes shown do not contain the work the summary describes, so approving would mean nothing.'].join('\n\n');
    let reply: string;
    try { reply = await this.host.run({ id: `${autopilot.id}-review-${item.id}`, session: `${autopilot.id}-review`, name: `${autopilot.name} review`, prompt, agent: pick.agent, mode: autopilot.mode === 'full' && this.host.autoAllowed() ? 'full' : 'ask', repository: autopilot.repository, repositoryPath: autopilot.repositoryPath }, signal); }
    catch (error) {
      if (signal.aborted) { item.reviewed = false; return; }
      this.note(autopilot, `Review skipped for "${clip(item.text, 80)}": ${error instanceof Error ? error.message : String(error)}`, 'warn'); item.state = 'finishing'; return;
    }
    // The last verdict line counts: a reviewer may quote the format earlier in its reply.
    const last = [...reply.matchAll(/REVIEW:\s*(approve|changes|cannot[- ]?review)\b[ \t:-]*(.*)$/gim)].at(-1);
    const verdict = last?.[1]?.toLowerCase().replace(/[^a-z]/g, '');
    item.state = 'finishing';
    if (verdict === 'cannotreview' || !verdict) {
      const why = verdict ? clip(oneLine(last![2] || 'no reason given'), 300) : 'it gave no REVIEW verdict';
      item.reviewNote = why;
      this.note(autopilot, `${pick.agent} could not review "${clip(item.text, 80)}": ${why}`, 'warn');
      this.notify(autopilot, `"${clip(item.text, 120)}" is not reviewed: ${pick.agent} could not review it (${why}). Check that item yourself before publishing.`);
      return;
    }
    if (verdict === 'approve') { this.note(autopilot, `${pick.agent} approved "${clip(item.text, 80)}".`, 'good'); return; }
    const findings = clip(reply.slice(0, last!.index).trim(), 2000);
    const action = autopilot.rules.review;
    this.note(autopilot, `${pick.agent} asked for changes on "${clip(item.text, 80)}".`, 'warn');
    if (action === 'auto' || action === 'notify') {
      this.addAfter(autopilot, item, `Address the review of "${clip(item.text, 120)}"`, 'review', findings);
      if (action === 'notify') this.notify(autopilot, `${pick.agent} asked for changes on "${item.text}"; a fix item follows.\n${clip(findings, 800)}`);
    } else await this.ask(autopilot, { kind: 'review', stop: action === 'stop', item: item.id, options: ['fix', 'ignore'], fallback: 'fix', text: `${pick.agent} asked for changes on "${item.text}":\n${clip(findings, 1200)}`, payload: { findings } });
  }
  private place(autopilot: Autopilot, path: string) { return path === autopilot.repositoryPath ? 'the main checkout' : `worktree ${relative(autopilot.repositoryPath, path) || path}`; }
  /** The worktrees that changed during the item (the main checkout against its start commit for items started before snapshots). */
  private async whereChanged(autopilot: Autopilot, item: AutopilotItem): Promise<WorktreeChange[]> {
    const after = await snapshot((args, cwd) => this.git(args, cwd), autopilot.repositoryPath);
    const found = item.snapshot ? changes(item.snapshot, after) : (() => {
      const root = after.find(entry => entry.path === autopilot.repositoryPath);
      if (!root) return [];
      const moved = !!item.startSha && item.startSha !== root.head;
      return moved || root.dirty.length ? [{ path: root.path, ...(root.branch ? { branch: root.branch } : {}), from: item.startSha ?? root.head, to: root.head, created: false, moved, added: root.dirty, before: [] }] : [];
    })();
    item.changed = found.map(change => ({ path: change.path, ...(change.branch ? { branch: change.branch } : {}), from: change.from, to: change.to }));
    return found;
  }
  /** What the reviewer sees: each changed worktree's diff against where it stood at the start, earlier changes left out. */
  private async changesText(autopilot: Autopilot, item: AutopilotItem): Promise<string> {
    const found = await this.whereChanged(autopilot, item);
    const git = (args: string[], cwd: string) => this.git(args, cwd);
    const shown = found.slice(0, 4); const room = Math.floor(24_000 / Math.max(1, shown.length));
    const parts: string[] = [];
    for (const change of shown) {
      const base = (await baseFor(git, change, item.snapshot ?? [])) || 'HEAD';
      const spec = excluding(change.before);
      const stat = (await git(['diff', '--stat', base, ...spec], change.path)).trim();
      const body = await git(['diff', base, ...spec], change.path);
      const before = new Set(change.before);
      const untracked = (await git(['ls-files', '--others', '--exclude-standard'], change.path)).split('\n').map(line => line.trim()).filter(line => line && !before.has(line));
      if (!stat && !body.trim() && !untracked.length) continue;
      parts.push([`## ${this.place(autopilot, change.path)} (${change.branch ?? 'detached HEAD'}${change.created ? ', created during the item' : ''}${base !== 'HEAD' ? `, since ${base.slice(0, 9)}` : ''})`,
        stat, clip(body, room), untracked.length ? `New files not shown above:\n${untracked.slice(0, 40).join('\n')}` : ''].filter(Boolean).join('\n\n'));
    }
    if (found.length > shown.length) parts.push(`(${found.length - shown.length} more worktree(s) changed: ${found.slice(shown.length).map(change => this.place(autopilot, change.path)).join(', ')})`);
    return parts.join('\n\n');
  }
  /**
   * Commits the item where its work is: the worktree on the Autopilot's branch, else the main checkout, else the one
   * worktree that changed. Only paths that changed during the item are staged; nothing is committed on a detached HEAD or
   * a protected branch. When the agent committed itself, that commit stands for the item.
   */
  private async commitItem(autopilot: Autopilot, item: AutopilotItem) {
    const found = await this.whereChanged(autopilot, item);
    const edits = found.filter(change => change.added.length);
    const target = autopilot.branch ? edits.find(change => change.branch === autopilot.branch)
      : edits.find(change => change.path === autopilot.repositoryPath) ?? (edits.length === 1 ? edits[0] : undefined);
    if (target && !target.branch) this.note(autopilot, `Not committed: ${this.place(autopilot, target.path)} is on a detached HEAD, so its changes stay uncommitted for you.`, 'warn');
    else if (target && PROTECTED_BRANCHES.test(target.branch!)) this.note(autopilot, `Not committed: ${this.place(autopilot, target.path)} is on ${target.branch}, which Autopilot never commits to.`, 'warn');
    else if (target) {
      await this.git(['add', '-A', ...excluding(target.before)], target.path);
      const staged = (await this.git(['diff', '--cached', '--name-only'], target.path)).trim();
      if (staged) {
        await this.git(['commit', '-q', '-m', `${clip(item.text, 70)}\n\nAutopilot ${autopilot.name}: roadmap item ${item.verdict ? `(${item.verdict})` : ''}`.trim()], target.path);
        item.commit = (await this.git(['rev-parse', '--short', 'HEAD'], target.path)).trim();
        this.note(autopilot, `Committed ${item.commit} on ${target.branch}${target.path === autopilot.repositoryPath ? '' : ` in ${this.place(autopilot, target.path)}`}: ${clip(item.text, 100)}`);
      }
      if (target.before.length) this.note(autopilot, `Left ${target.before.length} file(s) out of the commit: they had uncommitted changes before the item started.`);
    } else if (edits.length) this.note(autopilot, `Not committed: the changes in ${edits.map(change => this.place(autopilot, change.path)).join(', ')} are not on ${autopilot.branch ?? 'the main checkout'}; they stay for you.`, 'warn');
    const own = found.find(change => change.moved && change.branch);
    if (!item.commit && own) {
      item.commit = own.to.slice(0, 9);
      this.note(autopilot, `The agent committed the item itself on ${own.branch} in ${this.place(autopilot, own.path)} (${own.from ? `${own.from.slice(0, 9)}..` : ''}${own.to.slice(0, 9)}).`);
    }
  }
  /** Marks the roadmap, commits the item, runs your after-item command, then applies the "item finished" rule. */
  private async finalize(autopilot: Autopilot, item: AutopilotItem, signal: AbortSignal) {
    await this.markRoadmap(autopilot, { key: roadmapKey(item.text), mark: 'done' }).catch(error => this.note(autopilot, `Could not tick the roadmap file: ${error instanceof Error ? error.message : String(error)}`, 'warn'));
    if (autopilot.commit && !item.commit) {
      try { await this.commitItem(autopilot, item); }
      catch (error) {
        this.note(autopilot, `Commit failed: ${error instanceof Error ? error.message : String(error)}`, 'bad');
        autopilot.state = 'paused'; autopilot.hold = 'A commit failed.'; this.notify(autopilot, `paused: committing "${item.text}" failed. Check the repository, then resume.`); return;
      }
    }
    if (autopilot.afterItem) {
      const evidence = await this.run(autopilot.afterItem, autopilot.repositoryPath, signal, 10 * MINUTE);
      if (signal.aborted) return;
      if (!evidence.passed) {
        const text = `Your after-item command \`${autopilot.afterItem}\` ${evidence.timedOut ? 'timed out' : `exited ${evidence.exitCode}`} after "${item.text}".\n${clip(evidence.output.slice(-600), 600)}`;
        const action = autopilot.rules.failure;
        if (action === 'ask' || action === 'stop') { item.state = 'waiting'; await this.ask(autopilot, { kind: 'hook', stop: action === 'stop', item: item.id, options: ['retry', 'skip'], fallback: 'skip', text }); return; }
        this.note(autopilot, text, 'bad'); if (action === 'notify') this.notify(autopilot, text);
      }
    }
    item.state = 'done'; item.endedAt = this.now();
    const rule = autopilot.rules.item;
    if (rule === 'notify') this.notify(autopilot, `finished "${item.text}" (${item.verdict ?? 'done'}${item.commit ? `, ${item.commit}` : ''}). ${this.progress(autopilot)}`);
    if ((rule === 'ask' || rule === 'stop') && autopilot.items.some(entry => entry.state === 'todo'))
      await this.ask(autopilot, { kind: 'item', stop: rule === 'stop', item: item.id, options: ['continue'], fallback: 'continue', text: `Finished "${item.text}" (${item.verdict ?? 'done'}${item.commit ? `, commit ${item.commit}` : ''}). ${item.summary ? `Summary: ${clip(item.summary, 400)}\n` : ''}Continue to the next item?` });
  }
  private addEndpointFix(autopilot: Autopilot) {
    const output = autopilot.endpointEvidence?.output ?? '';
    const last = [...autopilot.items].reverse().find(item => FINISHED.includes(item.state)) ?? autopilot.items.at(-1)!;
    this.addAfter(autopilot, last, `Make the endpoint check pass (round ${autopilot.endpointRounds})`, 'endpoint', `\`${autopilot.doneWhen}\` currently fails. Output tail:\n${clip(output.slice(-1800), 1800)}`);
  }
  /** Every item has run: the endpoint check decides whether the run reached its goal. */
  private async endpoint(autopilot: Autopilot, signal: AbortSignal) {
    const open = autopilot.items.filter(item => item.state === 'failed');
    if (!autopilot.doneWhen) { await this.finish(autopilot, open.length ? 'partial' : 'reached'); return; }
    const evidence = await this.run(autopilot.doneWhen, autopilot.repositoryPath, signal, 20 * MINUTE);
    if (signal.aborted) return;
    autopilot.endpointEvidence = { passed: evidence.passed, output: evidence.output.slice(-3000), at: this.now() };
    if (evidence.passed) { this.note(autopilot, `Endpoint check \`${autopilot.doneWhen}\` passed.`, 'good'); await this.finish(autopilot, open.length ? 'partial' : 'reached'); return; }
    this.note(autopilot, `Endpoint check \`${autopilot.doneWhen}\` ${evidence.timedOut ? 'timed out' : `exited ${evidence.exitCode}`}.`, 'bad');
    const action = autopilot.rules.endpoint;
    const room = autopilot.endpointRounds < autopilot.limits.endpointRounds;
    if ((action === 'auto' || action === 'notify') && room) {
      autopilot.endpointRounds++; this.addEndpointFix(autopilot);
      if (action === 'notify') this.notify(autopilot, `the endpoint check failed; fix round ${autopilot.endpointRounds} of ${autopilot.limits.endpointRounds} follows.`);
      return;
    }
    if ((action === 'auto' || action === 'notify') && !room) { await this.finish(autopilot, 'not reached'); return; }
    await this.ask(autopilot, { kind: 'endpoint', stop: true, options: room ? ['fix', 'finish'] : ['finish'], fallback: room ? 'fix' : 'finish',
      text: `Every item ran, but \`${autopilot.doneWhen}\` ${evidence.timedOut ? 'timed out' : `exited ${evidence.exitCode}`}.\n${clip(evidence.output.slice(-700), 700)}\n${room ? 'Try another fix round, or finish and report?' : 'The fix-round limit is reached. Finish and report?'}` });
  }
  private async finish(autopilot: Autopilot, verdict: NonNullable<Autopilot['verdict']>) {
    autopilot.state = 'done'; autopilot.verdict = verdict; autopilot.finishedAt = this.now(); delete autopilot.hold; autopilot.decisions = [];
    this.note(autopilot, `Finished: endpoint ${verdict === 'reached' ? 'reached' : verdict === 'partial' ? 'partly reached' : 'not reached'}.`, verdict === 'reached' ? 'good' : 'warn');
    await this.save(); await this.report(autopilot, verdict);
  }
  progress(autopilot: Autopilot): string {
    const tasks = autopilot.items.filter(item => item.kind === 'task' || item.state !== 'skipped');
    return `${tasks.filter(item => item.state === 'done').length}/${tasks.length} roadmap items done.`;
  }
  /** The digest and final report: outcome first, then what needs you, then evidence. */
  summary(autopilot: Autopilot, kind: 'digest' | 'final' = 'final'): string {
    const items = autopilot.items;
    const head = kind === 'final'
      ? `Autopilot ${autopilot.name}: ${autopilot.state === 'stopped' ? 'stopped' : autopilot.verdict === 'reached' ? 'endpoint reached' : autopilot.verdict === 'partial' ? 'endpoint partly reached' : 'endpoint not reached'}`
      : `Autopilot ${autopilot.name}: ${autopilot.hold ? autopilot.hold : autopilot.state}`;
    const waiting = [...autopilot.decisions.map(item => item.text), ...autopilot.escalated.map(entry => this.host.missions.list().find(mission => mission.id === entry.mission)?.decision?.text ?? '').filter(Boolean)];
    return [head, `Endpoint: ${clip(autopilot.endpoint, 300)}`, `${this.progress(autopilot)} ${Math.round(this.workMs(autopilot) / MINUTE)} min of Jarvis work on ${autopilot.repository}.`,
      ...(waiting.length ? ['Waiting for you:', ...waiting.map(text => `- ${clip(oneLine(text), 200)}`)] : []),
      ...(autopilot.endpointEvidence ? [`Endpoint check \`${autopilot.doneWhen}\`: ${autopilot.endpointEvidence.passed ? 'passed' : 'failed'}`] : []),
      'Roadmap:', ...items.map(item => `${ICON[item.state]} ${clip(item.text, 120)}${item.verdict && item.state === 'done' ? ` (${item.verdict}${item.commit ? `, ${item.commit}` : ''})` : ''}${item.state === 'failed' && item.note ? ` (${clip(item.note, 100)})` : ''}`),
      ...(kind === 'digest' ? ['Recent:', ...autopilot.log.slice(-8).map(entry => `- ${new Date(entry.at).toISOString().slice(11, 16)} ${entry.text}`)] : []),
      'Autopilot never pushes or merges by itself. Review the commits before publishing.'].join('\n');
  }
  private async report(autopilot: Autopilot, label: string) {
    this.host.outbox.enqueue({ source: `autopilot ${autopilot.name}`, owner: autopilot.owner, destinations: autopilot.destinations, subject: `Autopilot ${autopilot.name}: ${label}`, text: this.summary(autopilot) });
    await this.save(); await this.host.outbox.flush().catch(() => {});
  }

  // ---- Defining together --------------------------------------------------------------------------------------------

  /** What Autopilot would treat as work and as criteria in a roadmap file or one of its sections. Read-only. */
  async preview(repositoryPath: string, file: string, section?: string): Promise<RoadmapPreview> {
    const path = resolve(repositoryPath, file);
    if (relative(repositoryPath, path).startsWith('..')) throw new Error('The roadmap file must be inside the repository.');
    const text = await this.read(path);
    const found = !section || hasSection(text, section);
    const lines = found ? parseRoadmap(text, { section }) : [];
    return { file, ...(section ? { section } : {}), found,
      work: lines.filter(line => !line.criterion).slice(0, MAX_ITEMS).map(line => ({ text: line.text, mark: line.mark, ...(line.partial ? { partial: true } : {}), ...(line.kind === 'gate' ? { gate: true } : {}) })),
      criteria: lines.filter(line => line.criterion).slice(0, 30).map(line => ({ text: line.text, mark: line.mark })),
      sections: roadmapSections(text, 40).map(({ title, todo, done, criteria }) => ({ title, todo, done, criteria })) };
  }
  /**
   * Suggests every field of a new Autopilot with an agent: endpoint, roadmap (an existing roadmap file and section when one
   * fits), done-when check, criteria, standing instructions, rules with reasons, agents, branch and limits. A read-only look
   * at the repository; nothing is saved until you choose to. current: the form as you left it, so a second suggestion
   * keeps your edits and answers.
   */
  async draft(input: { repository: string; repositoryPath: string; agent: AgentId; endpoint?: string; notes?: string; roadmapFile?: string; roadmapSection?: string; current?: string }): Promise<AutopilotDraft> {
    if (this.work || this.host.missions.busy || this.host.blocked?.()) throw new Error('Jarvis is busy with background work. Ask again when the current step finishes.');
    const want = [input.endpoint?.trim(), input.notes?.trim()].filter(Boolean).join('\n');
    if (!want) throw new Error('Describe what you want done first.');
    const candidates = input.roadmapFile ? [] : await findRoadmaps(input.repositoryPath).catch(() => []);
    let chosen = '';
    if (input.roadmapFile) {
      try { const preview = await this.preview(input.repositoryPath, input.roadmapFile, input.roadmapSection);
        chosen = [`The owner chose the roadmap file ${input.roadmapFile}${input.roadmapSection ? `, section "${input.roadmapSection}"` : ''}.`, `Sections with checklists: ${preview.sections.map(item => `"${item.title}" (${item.todo} to do, ${item.done} done)`).join('; ')}`,
          ...(input.roadmapSection ? [`Open work in that section: ${preview.work.filter(item => item.mark === 'todo').map(item => item.text).join(' | ')}`, `Its acceptance criteria: ${preview.criteria.filter(item => item.mark === 'todo').map(item => item.text).join(' | ')}`] : [])].join('\n');
      } catch { chosen = `The owner named ${input.roadmapFile}, but it could not be read.`; }
    }
    const rules = RULES.map(rule => `${rule.key}: ${rule.label}`).join('; ');
    const prompt = [`Help the owner define an unattended Jarvis Autopilot for this repository (${input.repository}). This is read-only: inspect files, agent instructions (AGENTS.md, CLAUDE.md), branch names and history, but do not modify anything, install packages or contact anyone.`,
      `What the owner wants done: ${clip(want, 3000)}`,
      ...(input.current ? [`The owner's current form (keep what they wrote unless it is wrong; fill what is empty; use their answers):\n${clip(input.current, 6000)}`] : []),
      ...(chosen ? [chosen] : candidates.length ? [`Roadmap files found: ${candidates.map(item => `${item.file} [${item.sections.map(section => `"${section.title}" ${section.todo} to do`).join(', ')}]`).join('; ')}. If one fits, use it with the one section (heading) to work on, and leave "roadmap" empty.`] : []),
      'Suggest every field: a short lowercase name; the endpoint in one or two sentences; either roadmapFile plus roadmapSection (preferred when an existing roadmap fits; its checklist is the work and its "Acceptance criteria" list joins the endpoint) or an ordered roadmap of 3 to 20 items small enough for one coding session each, with "Gate: ..." items where the owner must act outside the repository (merging on GitLab, an approval) and an optional check command; one deterministic shell command that exits 0 only when the endpoint is reached (look at package.json, Makefile and CI to find the real check); up to 6 endpoint criteria; standing instructions for the coding agent, including how to handle interruptions you anticipate (login or VPN prompts, flaky tests, missing credentials); a branch name following this repository\'s conventions; and the questions you would ask before starting.',
      `Also suggest how Jarvis should come back to the owner: a preset (hands-off, balanced or close) plus any rule you would change, using these rule keys and the actions auto, notify, ask or stop: ${rules}. Give one short reason per choice. Suggest a reviewer (claude, codex, gemini or none, never the same as the main agent ${input.agent}), fallbacks, hours to wait for an answer before taking the default (0 waits), digest hours, minutes per item and total hours.`,
      'Briefly explain, then end with one fenced json block in exactly this shape:',
      '```json\n{"name":"...","endpoint":"...","roadmapFile":"docs/roadmap.md","roadmapSection":"M3","roadmap":[],"doneWhen":"npm test","acceptance":["..."],"playbook":"...","branch":"FT-...","preset":"balanced","rules":{"blocked":"ask"},"reasons":["..."],"reviewer":"codex","fallbacks":["codex"],"answerWithinHours":8,"digestHours":6,"itemMinutes":90,"hours":72,"questions":["..."]}\n```'].join('\n');
    const abort = new AbortController(); this.work = { id: `draft-${input.repository}`, abort };
    let reply: string;
    try { reply = await this.host.run({ id: `autopilot-draft-${randomBytes(4).toString('hex')}`, session: `autopilot-draft-${input.repository}`, name: 'Autopilot draft', prompt, agent: input.agent, mode: this.host.autoAllowed() ? 'full' : 'ask', repository: input.repository, repositoryPath: input.repositoryPath }, AbortSignal.any([abort.signal, AbortSignal.timeout(20 * MINUTE)])); }
    finally { this.work = undefined; }
    const draft = parseDraft(reply);
    if (draft.reviewer === input.agent) delete draft.reviewer;
    if (draft.roadmapFile) { try { draft.preview = await this.preview(input.repositoryPath, draft.roadmapFile, draft.roadmapSection); } catch { delete draft.roadmapFile; delete draft.roadmapSection; } }
    return draft;
  }
}

/** Markdown roadmaps in the repository, with their sections: candidates for the drafting agent. Skips dependencies and builds. */
export async function findRoadmaps(root: string, limit = 8): Promise<{ file: string; sections: ReturnType<typeof roadmapSections> }[]> {
  const found: { file: string; sections: ReturnType<typeof roadmapSections> }[] = []; let seen = 0;
  const skip = /^(?:node_modules|\.git|dist|build|out|vendor|\.venv|venv|target|coverage|\.next|\.tmp)$/;
  const walk = async (folder: string, level: number): Promise<void> => {
    if (level > 4 || found.length >= limit || seen > 3000) return;
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      seen++;
      const path = resolve(folder, entry.name);
      if (entry.isDirectory() && !skip.test(entry.name) && !entry.name.startsWith('.')) await walk(path, level + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name) && /roadmap|milestone|backlog|plan|todo/i.test(entry.name)) {
        if ((await stat(path)).size > 600_000) continue;
        const sections = roadmapSections(await readFile(path, 'utf8'), 20);
        if (sections.length) found.push({ file: relative(root, path), sections });
      }
      if (found.length >= limit) return;
    }
  };
  await walk(root, 0);
  return found;
}
/** The drafting agent's JSON: the last fenced json block, else the last parseable object. Every field is checked. */
export function parseDraft(text: string): AutopilotDraft {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(match => match[1]!).reverse();
  const candidates = [...fenced, ...(text.lastIndexOf('{') >= 0 ? [text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)] : [])];
  const agents = ['claude', 'codex', 'gemini'] as const;
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(candidate) as Record<string, unknown>;
      if (!data || typeof data !== 'object') continue;
      const strings = (value: unknown, max: number, length: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()).slice(0, max).map(item => clip(item.trim(), length)) : [];
      const text_ = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? clip(value.trim(), max) : undefined;
      const number = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), min), max) : undefined;
      const roadmap = strings(data.roadmap, 40, 300);
      const roadmapFile = text_(data.roadmapFile, 200);
      const safeFile = roadmapFile && !isAbsolute(roadmapFile) && !roadmapFile.split(/[\\/]/).includes('..') ? roadmapFile : undefined;
      if (!roadmap.length && !safeFile) continue;
      const rules: Partial<Record<RuleKey, RuleAction>> = {};
      if (data.rules && typeof data.rules === 'object') for (const [key, value] of Object.entries(data.rules as Record<string, unknown>))
        if ((RULE_KEYS as readonly string[]).includes(key) && ['auto', 'notify', 'ask', 'stop'].includes(String(value))) rules[key as RuleKey] = value as RuleAction;
      const name = typeof data.name === 'string' ? data.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) : '';
      const branch = text_(data.branch, 100);
      const notes = clip(oneLine(text.slice(0, text.lastIndexOf('```json') >= 0 ? text.lastIndexOf('```json') : text.length)), 1200);
      const optional = {
        ...(NAME.test(name) ? { name } : {}), ...(text_(data.endpoint, 2000) ? { endpoint: text_(data.endpoint, 2000)! } : {}),
        ...(safeFile ? { roadmapFile: safeFile, ...(text_(data.roadmapSection, 120) ? { roadmapSection: text_(data.roadmapSection, 120)! } : {}) } : {}),
        ...(COMMAND(data.doneWhen) ? { doneWhen: data.doneWhen.trim() } : {}), ...(text_(data.playbook, 4000) ? { playbook: text_(data.playbook, 4000)! } : {}),
        ...(['hands-off', 'balanced', 'close'].includes(String(data.preset)) ? { preset: data.preset as Preset } : {}), ...(Object.keys(rules).length ? { rules } : {}),
        ...(strings(data.reasons, 12, 240).length ? { reasons: strings(data.reasons, 12, 240) } : {}),
        ...(data.reviewer === 'none' || agents.includes(data.reviewer as never) ? { reviewer: data.reviewer as AgentId | 'none' } : {}),
        ...(Array.isArray(data.fallbacks) ? { fallbacks: (data.fallbacks as unknown[]).filter((item): item is AgentId => agents.includes(item as never)).slice(0, 2) } : {}),
        ...(branch && BRANCH.test(branch) && !PROTECTED_BRANCHES.test(branch) ? { branch } : {}),
        ...(number(data.answerWithinHours, 0, 168) !== undefined ? { answerWithinHours: number(data.answerWithinHours, 0, 168)! } : {}),
        ...(number(data.digestHours, 0, 72) !== undefined ? { digestHours: number(data.digestHours, 0, 72)! } : {}),
        ...(number(data.itemMinutes, 10, 480) !== undefined ? { itemMinutes: number(data.itemMinutes, 10, 480)! } : {}),
        ...(number(data.hours, 1, 336) !== undefined ? { hours: number(data.hours, 1, 336)! } : {}),
        ...(notes ? { notes } : {}),
      };
      return { roadmap, acceptance: strings(data.acceptance, 6, 300), questions: strings(data.questions, 8, 300), ...optional };
    } catch { /* next */ }
  }
  throw new Error('The agent did not return a usable suggestion. Try again, or describe what you want in more detail.');
}
/** A complete spec from a suggestion, for "/autopilot draft" from the phone: saved as a draft for you to review before starting. */
/** unattended: only a local choice may let Jarvis approve commands; a phone-made draft gets edits-only Auto. */
export function specFromDraft(draft: AutopilotDraft, base: { repository: string; agent: AgentId; autoAllowed: boolean; name?: string; unattended?: boolean }): AutopilotSpec {
  const rules = { ...presetRules(draft.preset ?? 'balanced'), ...draft.rules };
  const reviewer = draft.reviewer && draft.reviewer !== 'none' && draft.reviewer !== base.agent ? draft.reviewer : undefined;
  return { name: base.name ?? draft.name ?? `autopilot-${randomBytes(2).toString('hex')}`, repository: base.repository, endpoint: draft.endpoint ?? 'Complete the roadmap.', acceptance: draft.acceptance,
    doneWhen: draft.doneWhen, roadmapFile: draft.roadmapFile, roadmapSection: draft.roadmapSection, roadmap: draft.roadmap.map(item => `- [ ] ${item}`).join('\n'),
    playbook: draft.playbook ?? '', agent: base.agent, fallbacks: (draft.fallbacks ?? []).filter(agent => agent !== base.agent), reviewer, mode: base.autoAllowed ? base.unattended ? 'full' : 'auto' : 'ask', rules,
    answerWithinHours: draft.answerWithinHours ?? DEFAULT_ANSWER_HOURS, whileWaiting: 'hold', digestHours: draft.digestHours ?? 6, destinations: ['telegram'], commit: !!draft.branch, branch: draft.branch,
    afterItem: undefined, limits: { ...DEFAULT_LIMITS, ...(draft.itemMinutes ? { itemMinutes: draft.itemMinutes } : {}), ...(draft.hours ? { hours: draft.hours } : {}) } };
}
export { DEFAULT_ANSWER_HOURS, presetOf, PRESETS, type Preset, type ReadinessCheck, type AutopilotDraft };
