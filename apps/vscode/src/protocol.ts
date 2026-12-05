import type { AwaySnapshot } from './away.js';
import { z } from 'zod';
import type { ChatPatch, ChatState } from './chat.js';
import type { AgentId, Usage, AgentCatalog, RunOptions } from './agents/types.js';
import type { CaptureFailure } from '@jarvis/audio';
import type { RefineMode } from './refine.js';

export type VoicePhase = 'idle' | 'preparing' | 'recording' | 'transcribing';
export interface AccountState { agent: AgentId; busy: boolean; action: 'login' | 'logout'; url?: string; error?: string }
export interface ViewState {
  composer?: { catalogs: Record<AgentId, AgentCatalog>; loading: boolean; execution: Record<AgentId, RunOptions>; enhance: { agent: AgentId | 'same'; model: string; provider: string } };
  workspace?: string;
  chat: ChatState;
  agents: Record<AgentId, { ready: boolean; problem?: string; connection?: string; usage?: Usage }>;
  /** hostAudio: replies play through the computer's speakers, so the view never needs a click to unlock audio. */
  voice: { phase: VoicePhase; startedAt?: number; hasKey: boolean; stopsOnSilence: boolean; language?: string; hostAudio?: boolean };
  autoSend: boolean;
  /** How requests are enhanced before sending, and which model does it ("Claude · sonnet"). */
  refine: { mode: RefineMode; by: string };
}
export type HostMessage =
  | { type: 'mcpList'; agent: import('./agents/types.js').AgentId; servers: import('./mcp-manager.js').McpServer[]; error?: string }
  | { type: 'mcpAuth'; state: import('./mcp-manager.js').McpAuthState }
  | { type: 'browserPreviewState'; open: boolean; url: string }
  | { type: 'checkpointReady'; id: string }
  | { type: 'checkpointList'; items: import('./checkpoints.js').CheckpointSummary[] }
  | { type: 'checkpointReview'; review: import('./checkpoints.js').CheckpointReview }
  | { type: 'account'; state: AccountState }
  | { type: 'view'; state: ViewState }
  | { type: 'attaching'; active: boolean }
  | ChatPatch
  | { type: 'transcript'; text: string; send: boolean }
  | { type: 'capture'; action: 'start' | 'stop' | 'cancel' }
  | { type: 'toast'; text: string; attachment?: boolean }
  /** done: the host finished playing. base64: audio for the view to play (remote workspaces). */
  | { type: 'speech'; id: string; base64?: string; error?: string; done?: boolean }
  /** The sentence about to play and its loudness every 1/30 s, for captions and the voice visualization. */
  | { type: 'speaking'; id: string; text: string; envelope: number[] }
  /** Microphone loudness while recording, 0 to 1. */
  | { type: 'level'; value: number }
  | { type: 'focus' }
  | { type: 'history'; items: { id: string; title: string; agent: AgentId; updatedAt: number; source: string; messages: number }[] }
  | DesktopHostMessage;

/** Catch-up results for the workspace's Catch-up panel. busy: collection started, so the panel can show progress at once. */
export type CatchupHostMessage =
  | { type: 'catchup'; snapshot: import('./catchup/types.js').CatchupSnapshot; acknowledged?: string[]; kept?: string[] }
  | { type: 'catchupBusy'; text: string }
  | { type: 'catchupPacket'; packet: import('./catchup/service.js').Packet }
  | { type: 'catchupFailed'; text: string }
  /** A chat finished while the review was open: offer a refresh, never reorder the cards being read. */
  | { type: 'catchupStale' }
  /** Show the panel: Catch-up was asked for from inside a chat (a task receipt's Catch-up button). */
  | { type: 'catchupPanel'; open: boolean };
/**
 * Requests from the Catch-up sheet. The workspace (not a chat) owns Catch-up, because it spans projects. Every id is
 * checked again against the ledger and the snapshot it names.
 */
const catchupId = z.string().uuid();
export const CatchupRequestSchema = z.object({
  type: z.literal('catchup'),
  action: z.enum(['open', 'refresh', 'follow', 'followCurrent', 'followPick', 'unfollow', 'move', 'edit', 'acknowledge', 'baseline', 'finish',
    'park', 'unpark', 'pin', 'unpin', 'packet', 'resume', 'done', 'undone', 'orderActions', 'place', 'clear']),
  snapshot: z.union([catchupId, z.literal('onboarding')]).optional(), project: catchupId.optional(), projects: z.array(catchupId).max(100).optional(),
  paths: z.array(z.string().min(1).max(4000)).max(40).optional(),
  purpose: z.string().max(600).optional(), name: z.string().max(120).optional(), direction: z.enum(['up', 'down']).optional(),
  until: z.enum(['tomorrow', 'week', 'change', 'manual']).optional(),
  /** resume: where the reviewed packet goes. new: a new chat here. last: the project's last Jarvis chat. folder: open the project. */
  target: z.enum(['new', 'last', 'folder']).optional(), text: z.string().max(8000).optional(),
  /** done/undone/orderActions: receipt action keys. place: drop before this project (last when absent). packet: an older receipt to resume from. */
  keys: z.array(z.string().regex(/^[a-f0-9]{32}:(?:next|open)$/)).max(200).optional(), before: catchupId.optional(), receipt: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});
export type CatchupRequest = z.infer<typeof CatchupRequestSchema>;

/** A setting as the desktop app's settings sheet shows it. VS Code has its own settings editor. */
export interface SettingField {
  key: string; title: string; description: string; type: 'string' | 'number' | 'boolean';
  value: string | number | boolean; options?: { value: string; label: string; description?: string }[]; min?: number; max?: number;
}
/**
 * The phone remote (Telegram) as the desktop settings sheet shows it. token: where the bot token comes from.
 * code: the pairing code to send as "/start <code>", while one is valid. status: one line on what the remote is doing.
 * on: the remote is switched on. connected: it is on and Telegram answered its last request.
 */
export interface RemoteSheet { token: 'saved' | 'environment' | 'none'; on: boolean; connected: boolean; paired?: string; code?: string; codeExpiresAt?: number; status: string;
  pairUrl?: string; sessionId?: string | undefined; repositories?: { name: string; path: string }[]; canAllowFolder?: boolean; currentRepository?: string }
export type RoutineMode = 'ask' | 'auto' | 'plan';
/** One destination's delivery of a run's report: queued, sent (with the provider's receipt), failed or uncertain. */
export interface DeliveryItem { id: string; destination: string; state: 'queued' | 'sent' | 'failed' | 'uncertain' | 'discarded'; attempts: number; receipt?: string; error?: string; nextAt?: number }
export interface RoutineRun {
  id: string; trigger: 'schedule' | 'manual' | 'catch-up'; status: 'running' | 'done' | 'failed' | 'stopped' | 'interrupted' | 'missed' | 'unchanged';
  startedAt: number; durationMs?: number; summary?: string; missed?: number; reason?: string; deliveries: DeliveryItem[];
}
/**
 * A saved job as the Routines dialog shows it. every: the schedule as typed, such as 1h, daily 08:00 Africa/Cairo or
 * weekdays 09:00 UTC. upcoming: the next run times (the preview). runs: newest first.
 */
export interface RoutineItem {
  name: string; repository: string; prompt: string; every: string; agent: AgentId; mode: RoutineMode; enabled: boolean;
  status: 'not run' | 'running' | 'done' | 'failed' | 'stopped' | 'interrupted'; nextAt: number; lastAt?: number; reportPending: boolean;
  upcoming?: number[]; notify?: 'always' | 'changes' | 'failures'; catchUp?: 'once' | 'skip'; destinations?: string[]; timeoutMinutes?: number; runs?: RoutineRun[];
}
export type DecisionOptionValue = 'approve' | 'replan' | 'continue' | 'retry' | 'skip' | 'abort' | 'extend' | 'discard';
/** Something waiting for the owner: a mission decision or a failed/uncertain report delivery. */
export interface DecisionItem { id: string; mission?: string; delivery?: string; kind: string; text: string; options: { value: DecisionOptionValue; label: string }[]; createdAt: number }
export interface MissionStepItem { id: number; title: string; state: 'pending' | 'running' | 'claimed' | 'verified' | 'failed' | 'skipped' | 'interrupted'; verify?: string; checkpoint: boolean; evidence?: { command: string; passed: boolean; exitCode: number | null } }
export interface MissionItem {
  name: string; repository: string; objective: string; acceptance: string[]; agent: AgentId; mode: 'ask' | 'auto' | 'full';
  state: 'planning' | 'awaiting' | 'ready' | 'running' | 'done' | 'failed' | 'aborted'; verdict?: string;
  steps: MissionStepItem[]; finalVerify?: string; usedMinutes: number; maxMinutes: number; decision?: DecisionItem; updatedAt: number;
}
/** Routines are owned by the paired Telegram account and report there, so the dialog explains when they cannot run. */
export interface RoutinesSnapshot {
  paired: boolean; connected: boolean; repositories: string[]; currentRepository?: string;
  defaults: { agent: AgentId; mode: RoutineMode }; autoAllowed: boolean; routines: RoutineItem[];
  /** The owner's default timezone for new calendar jobs, and quiet hours ("22:00-07:00") when set. */
  timezone?: string; quiet?: string;
  email?: { configured: boolean; addresses: { address: string; verified: boolean }[] };
  missions?: MissionItem[]; decisions?: DecisionItem[];
}
/** The Routines dialog's requests; the host checks every field again. every: an interval or calendar schedule. */
export const RoutineRequestSchema = z.object({
  type: z.literal('routines'),
  action: z.enum(['status', 'create', 'edit', 'run', 'pause', 'resume', 'stop', 'remove']),
  name: z.string().min(1).max(40).optional(), every: z.string().min(2).max(80).optional(), repository: z.string().min(1).max(50).optional(),
  prompt: z.string().min(1).max(6000).optional(), agent: z.enum(['claude', 'codex', 'gemini']).optional(), mode: z.enum(['ask', 'auto', 'plan']).optional(),
  notify: z.enum(['always', 'changes', 'failures']).optional(), catchUp: z.enum(['once', 'skip']).optional(),
  destinations: z.array(z.string().min(1).max(260)).min(1).max(6).optional(), timeoutMinutes: z.number().int().min(1).max(240).optional(),
});
export type RoutineRequest = z.infer<typeof RoutineRequestSchema>;
/** Mission control and the decision queue from the dialog. A delivery decision names the delivery instead of a mission. */
export const MissionRequestSchema = z.object({
  type: z.literal('missions'),
  action: z.enum(['create', 'decide', 'abort', 'remove', 'agent']),
  name: z.string().min(1).max(40).optional(), repository: z.string().min(1).max(50).optional(), objective: z.string().min(1).max(4000).optional(),
  acceptance: z.array(z.string().min(1).max(500)).max(10).optional(), agent: z.enum(['claude', 'codex', 'gemini']).optional(), mode: z.enum(['ask', 'auto']).optional(),
  decision: z.string().max(20).optional(), delivery: z.string().max(20).optional(), note: z.string().max(2000).optional(),
  option: z.enum(['approve', 'replan', 'continue', 'retry', 'skip', 'abort', 'extend', 'discard']).optional(),
});
export type MissionRequest = z.infer<typeof MissionRequestSchema>;
/** Autopilot as its view shows it. The host builds this from its durable state; the view never edits it directly. */
export type AutopilotRuleKey = import('../../desktop/src/remote/autopilot-policy.js').RuleKey;
export type AutopilotRuleAction = import('../../desktop/src/remote/autopilot-policy.js').RuleAction;
export interface AutopilotItemView {
  id: string; text: string; kind: 'task' | 'gate'; state: import('../../desktop/src/remote/autopilot-policy.js').ItemState; source: 'roadmap' | 'jarvis' | 'review' | 'endpoint';
  until?: string; note?: string; verdict?: string; commit?: string; reviewNote?: string; summary?: string; detail?: string; startedAt?: number; endedAt?: number;
  mission?: { name: string; state: string; agent: AgentId; steps: { title: string; state: string }[]; waiting?: string };
}
export interface AutopilotDecisionView { id: string; kind: string; text: string; options: { value: string; label: string }[]; createdAt: number; mission?: string; stop?: boolean }
export interface AutopilotView {
  name: string; repository: string; endpoint: string; acceptance: string[]; doneWhen?: string; roadmapFile?: string; roadmapSection?: string; roadmap: string; playbook: string;
  /** The roadmap section's acceptance criteria, read from the file. */
  criteria?: { text: string; mark: 'todo' | 'done' | 'dropped' }[];
  agent: AgentId; fallbacks: AgentId[]; reviewer?: AgentId; mode: 'ask' | 'auto' | 'full';
  rules: Record<AutopilotRuleKey, AutopilotRuleAction>; preset: string; answerWithinHours: number; whileWaiting: 'continue' | 'hold'; digestHours: number; destinations: string[];
  commit: boolean; branch?: string; afterItem?: string; pushBranches?: boolean; limits: import('../../desktop/src/remote/autopilot-policy.js').Limits;
  state: import('../../desktop/src/remote/autopilot-policy.js').AutopilotState; hold?: string; verdict?: string;
  items: AutopilotItemView[]; decisions: AutopilotDecisionView[]; quota: { agent: AgentId; text: string; out: boolean }[];
  log: { at: number; text: string; level: 'info' | 'good' | 'warn' | 'bad' }[];
  progress: { done: number; total: number; failed: number; waiting: number };
  createdAt: number; startedAt?: number; finishedAt?: number; deadlineAt?: number; usedMinutes: number; quotaUntil?: number; nextDigestAt?: number;
}
export interface AutopilotSnapshot {
  paired: boolean; connected: boolean; autoAllowed: boolean; repositories: string[]; currentRepository?: string;
  destinations: { value: string; label: string }[]; autopilots: AutopilotView[];
  /** The last phone check: a Telegram question sent from the pane, and when you answered it. */
  phone?: { askedAt?: number; answeredAt?: number };
  /** This host holds a sleep inhibitor while an Autopilot runs (VS Code on Linux, the desktop app). */
  keepsAwake?: boolean;
  /** Background work holds the single work slot (drafting waits for it). */
  busy: boolean;
}
/** done: the request this message answers; live updates leave it out. */
export type AutopilotHostMessage = { type: 'autopilot'; snapshot: AutopilotSnapshot; problem?: string; notice?: string; done?: AutopilotRequest['action'];
  checks?: { name: string; items: import('../../desktop/src/remote/autopilot-policy.js').ReadinessCheck[] }; draft?: import('../../desktop/src/remote/autopilot-policy.js').AutopilotDraft;
  preview?: import('../../desktop/src/remote/autopilot-policy.js').RoadmapPreview };
const agentId = z.enum(['claude', 'codex', 'gemini']);
const ruleAction = z.enum(['auto', 'notify', 'ask', 'stop']);
const command = z.string().max(300).refine(value => !/[\0\r\n]/.test(value), 'One line only');
export const AutopilotSpecSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,27}$/), repository: z.string().min(1).max(50), endpoint: z.string().min(1).max(2000),
  acceptance: z.array(z.string().min(1).max(300)).max(10), doneWhen: command.optional(), roadmapFile: z.string().max(200).optional(), roadmapSection: z.string().max(120).optional(), roadmap: z.string().max(20_000).optional(),
  playbook: z.string().max(4000), agent: agentId, fallbacks: z.array(agentId).max(2), reviewer: agentId.optional(), mode: z.enum(['ask', 'auto', 'full']),
  rules: z.object({ plan: ruleAction, checkpoint: ruleAction, failure: ruleAction, blocked: ruleAction, restart: ruleAction, budget: ruleAction, roadmap: ruleAction, review: ruleAction, endpoint: ruleAction, quota: ruleAction, item: ruleAction }),
  answerWithinHours: z.number().int().min(0).max(168), whileWaiting: z.enum(['continue', 'hold']), digestHours: z.number().int().min(0).max(72),
  destinations: z.array(z.string().min(1).max(260)).min(1).max(6), commit: z.boolean(), branch: z.string().max(100).optional(), afterItem: command.optional(), pushBranches: z.boolean().optional(),
  limits: z.object({ itemMinutes: z.number().int().min(10).max(480), hours: z.number().int().min(1).max(336), retries: z.number().int().min(0).max(5), endpointRounds: z.number().int().min(0).max(5), reserve: z.number().int().min(0).max(50) }),
});
/** The Autopilot view's requests. check: readiness without starting. draft: define the workflow together with an agent. */
export const AutopilotRequestSchema = z.object({
  type: z.literal('autopilot'),
  action: z.enum(['status', 'save', 'check', 'start', 'pause', 'resume', 'stop', 'remove', 'decide', 'item', 'draft', 'preview', 'ping', 'allowAuto']),
  name: z.string().min(1).max(28).optional(), spec: AutopilotSpecSchema.optional(),
  decision: z.string().max(20).optional(), option: z.enum(['approve', 'replan', 'continue', 'retry', 'skip', 'abort', 'extend', 'done', 'apply', 'ignore', 'fix', 'finish']).optional(),
  item: z.string().max(20).optional(), itemAction: z.enum(['skip', 'retry']).optional(),
  draft: z.object({ repository: z.string().min(1).max(50), agent: agentId, endpoint: z.string().max(2000).optional(), notes: z.string().max(3000).optional(),
    roadmapFile: z.string().max(200).optional(), roadmapSection: z.string().max(120).optional(), current: z.string().max(6000).optional() }).optional(),
  preview: z.object({ repository: z.string().min(1).max(50), roadmapFile: z.string().min(1).max(200), roadmapSection: z.string().max(120).optional() }).optional(),
});
export type AutopilotRequest = z.infer<typeof AutopilotRequestSchema>;
/** Only the desktop app sends these: VS Code provides a quick pick and a settings editor itself. */
export type DesktopHostMessage =
  | { type: 'awayForm'; away: AwaySnapshot }
  | { type: 'awayStatus'; away: AwaySnapshot }
  | { type: 'routinesForm'; routines: RoutinesSnapshot }
  | { type: 'routinesStatus'; routines: RoutinesSnapshot }
  | { type: 'connectionsForm'; remote: RemoteSheet }
  | { type: 'picker'; id: string; title: string; placeholder: string; items: { label: string; description?: string }[]; loading: boolean }
  | { type: 'settingsForm'; fields: SettingField[]; voiceKey: boolean; remote?: RemoteSheet }
  /** The phone remote changed: an open settings sheet updates its Telegram row. */
  | { type: 'remoteSheet'; remote: RemoteSheet };

export const AnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('permission'), decision: z.enum(['allow', 'always', 'deny']) }),
  z.object({ kind: z.literal('plan'), approve: z.boolean() }),
  z.object({ kind: z.literal('questions'), answers: z.array(z.string().max(4000)).max(10) }),
  z.object({ kind: z.literal('refine'), send: z.enum(['refined', 'original', 'cancel']), text: z.string().max(100_000).optional() }),
]);
const CaptureFailureSchema = z.enum(['capture', 'denied', 'unavailable', 'device', 'empty', 'limit', 'systemUnavailable', 'systemAccess']) satisfies z.ZodType<CaptureFailure>;
export const McpRequestSchema = z.object({
  agent: z.enum(['claude','codex','gemini']), action: z.enum(['list','add','remove','enable','disable','login','callback','cancel','reload','config']),
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).optional(), transport: z.enum(['http','stdio']).optional(),
  target: z.string().min(1).max(4000).optional(), args: z.array(z.string().max(2000).refine(value => !/[\0\r\n]/.test(value))).max(30).optional(),
  confirmed: z.literal(true).optional(), callback: z.string().min(1).max(16000).optional(),
});
export type McpRequest = z.infer<typeof McpRequestSchema>;
export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mcp'), request: McpRequestSchema }),
  z.object({ type: z.literal('browserPreview'), action: z.enum(['open', 'close']), url: z.string().max(4000).optional() }),
  z.object({ type: z.literal('checkpoints'), id: z.string().uuid().optional() }),
  z.object({ type: z.literal('restoreCheckpoint'), id: z.string().uuid(), paths: z.array(z.string().min(1).max(4000)).min(1).max(2000), confirmed: z.literal(true) }),
  z.object({ type: z.literal('account'), agent: z.enum(['claude', 'codex', 'gemini']), action: z.enum(['login', 'logout', 'cancel']) }),
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('send'), text: z.string().max(100_000), voice: z.boolean().optional(), skill: z.string().max(4000).optional() }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('removeQueued'), id: z.string().max(40) }),
  z.object({ type: z.literal('forceQueued'), id: z.string().max(40) }),
  /** Open a queued request for editing; the queue waits for it until it is saved or the edit is cancelled. */
  z.object({ type: z.literal('editQueued'), id: z.string().max(40) }),
  z.object({ type: z.literal('saveQueued'), id: z.string().max(40), text: z.string().max(100_000) }),
  z.object({ type: z.literal('cancelQueued'), id: z.string().max(40) }),
  /** Edit a sent prompt: the chat goes back to just before it and sends the new text in its place. */
  z.object({ type: z.literal('editSent'), id: z.string().max(40), text: z.string().max(100_000) }),
  z.object({ type: z.literal('resumeQueue') }),
  z.object({ type: z.literal('allowRetry'), id: z.string().max(40), confirmed: z.literal(true), reviewKey: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ type: z.literal('answer'), id: z.string().max(40), answer: AnswerSchema }),
  z.object({ type: z.literal('agent'), agent: z.enum(['claude', 'codex', 'gemini']) }),
  z.object({ type: z.literal('mode'), mode: z.enum(['ask', 'auto', 'full', 'plan']) }),
  z.object({ type: z.literal('refine'), mode: z.enum(['off', 'auto', 'review']) }),
  z.object({ type: z.literal('refreshCatalog') }),
  z.object({ type: z.literal('subagents'), mode: z.enum(['auto', 'off']) }),
  z.object({ type: z.literal('executionOptions'), activate: z.boolean().optional(), agent: z.enum(['claude', 'codex', 'gemini']), model: z.string().max(200), provider: z.string().max(200), effort: z.enum(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) }),
  z.object({ type: z.literal('enhancerOptions'), agent: z.enum(['claude', 'codex', 'gemini', 'same']), model: z.string().max(200), provider: z.string().max(200) }),
  z.object({ type: z.literal('pickConversation') }),
  z.object({ type: z.literal('newConversation') }),
  // queued: add to (or remove from) the queued request being edited instead of the composer.
  z.object({ type: z.literal('attach'), kind: z.enum(['selection', 'file', 'browse']), queued: z.string().max(40).optional() }),
  z.object({ type: z.literal('file'), name: z.string().min(1).max(200), base64: z.string().max(7_000_000), queued: z.string().max(40).optional() }),
  z.object({ type: z.literal('history') }),
  z.object({ type: z.literal('loadEarlier') }),
  z.object({ type: z.literal('openHistory'), id: z.string().max(80) }),
  z.object({ type: z.literal('importHistory') }),
  z.object({ type: z.literal('importNative'), agent: z.enum(['claude', 'codex', 'gemini']) }),
  z.object({ type: z.literal('exportHistory'), id: z.string().max(80) }),
  z.object({ type: z.literal('image'), name: z.string().min(1).max(200), mimeType: z.string().max(80), base64: z.string().max(7_000_000), queued: z.string().max(40).optional() }),
  z.object({ type: z.literal('refreshConnection') }),
  z.object({ type: z.literal('speak'), id: z.string().max(40), text: z.string().max(8000), language: z.string().max(20) }),
  z.object({ type: z.literal('warmVoice') }),
  z.object({ type: z.literal('cancelSpeech') }),
  z.object({ type: z.literal('detach'), id: z.string().max(40), queued: z.string().max(40).optional() }),
  z.object({ type: z.literal('mic') }),
  z.object({ type: z.literal('cancelVoice') }),
  z.object({ type: z.literal('audio'), base64: z.string().max(17_000_000), mimeType: z.string().max(80) }),
  z.object({ type: z.literal('captureFailed'), reason: CaptureFailureSchema }),
  z.object({ type: z.literal('autoSend'), value: z.boolean() }),
  z.object({ type: z.literal('copy'), text: z.string().max(500_000) }),
  z.object({ type: z.literal('openExternal'), url: z.string().max(4000).regex(/^https?:\/\//) }),
  /** A local path an agent linked to; the host resolves it against the workspace. */
  z.object({ type: z.literal('openFile'), path: z.string().min(1).max(4000) }),
  z.object({ type: z.literal('settings') }),
  z.object({ type: z.literal('voiceKey') }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/** The workspace routes opaque pane messages; each pane validates its own existing protocol. */
export const WorkspaceClientSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('away'), action: z.enum(['status', 'start', 'stop', 'summary']), reviewed: z.boolean().optional() }),
  z.object({ type: z.literal('routines'), action: z.literal('status') }),
  AutopilotRequestSchema,
  CatchupRequestSchema,
  z.object({ type: z.literal('connections') }),
  z.object({ type: z.literal('workspaceReady') }),
  z.object({ type: z.literal('createChat') }),
  z.object({ type: z.literal('activateChat'), id: z.string().max(40) }),
  z.object({ type: z.literal('closeChat'), id: z.string().max(40) }),
  z.object({ type: z.literal('chatLayout'), split: z.boolean() }),
  z.object({ type: z.literal('pane'), id: z.string().max(40), message: z.unknown() }),
]);
export interface OpenChat { id: string; title: string; busy: boolean; waiting: boolean }
export type WorkspaceHostMessage =
  | { type: 'awayStatus'; away: AwaySnapshot }
  | { type: 'routinesStatus'; routines: RoutinesSnapshot }
  | { type: 'workspace'; chats: OpenChat[]; active: string; split: boolean }
  | { type: 'pane'; id: string; message: HostMessage }
  | { type: 'workspaceToast'; text: string }
  | CatchupHostMessage
  | AutopilotHostMessage
  /** Desktop only: the phone remote's state, for the indicator in the workspace bar and any open settings sheet. */
  | { type: 'remoteStatus'; remote: RemoteSheet };

/** Messages the desktop app handles itself, before the panel sees anything. */
export const DesktopClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('away'), action: z.enum(['status', 'start', 'stop', 'summary']), reviewed: z.boolean().optional() }),
  z.object({ type: z.literal('openFolder') }),
  z.object({ type: z.literal('picked'), id: z.string().max(40), index: z.number().int().min(0).max(1000).nullable() }),
  z.object({ type: z.literal('setting'), key: z.string().max(60), value: z.union([z.string().max(2000), z.number(), z.boolean()]) }),
  z.object({ type: z.literal('saveVoiceKey'), key: z.string().max(500) }),
  /** An empty key removes the saved Telegram bot token. */
  z.object({ type: z.literal('saveRemoteToken'), key: z.string().max(200) }),
  z.object({ type: z.literal('remotePair') }),
  z.object({ type: z.literal('remoteDisconnect') }),
  z.object({ type: z.literal('remoteConnect') }),
  z.object({ type: z.literal('remoteUnpair') }),
  z.object({ type: z.literal('remoteAllowFolder') }),
  z.object({ type: z.literal('remoteRevokeFolder'), name: z.string().min(1).max(50) }),
  RoutineRequestSchema,
  MissionRequestSchema,
  AutopilotRequestSchema,
]);
export type DesktopClientMessage = z.infer<typeof DesktopClientMessageSchema>;
