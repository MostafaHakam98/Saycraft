/**
 * What an Autopilot does when something happens, as you configure it before starting. Browser-safe: the Autopilot view,
 * the engine, Telegram and the tests share these definitions.
 *
 *   auto    Jarvis takes the default below, carries on, and mentions it in the next digest.
 *   notify  The same, and you get a message right away.
 *   ask     Jarvis asks you on your channel; that item waits. Later items wait too when the roadmap runs in order (the
 *           default); independent items continue.
 *   stop    Jarvis asks you and the whole Autopilot waits for your answer.
 */
export const RULE_KEYS = ['plan', 'checkpoint', 'failure', 'blocked', 'restart', 'budget', 'roadmap', 'review', 'endpoint', 'quota', 'item'] as const;
export type RuleKey = typeof RULE_KEYS[number];
export type RuleAction = 'auto' | 'notify' | 'ask' | 'stop';
export const RULE_ACTIONS: { value: RuleAction; label: string; hint: string }[] = [
  { value: 'auto', label: 'Handle it', hint: 'Take the default and carry on; it appears in the digest.' },
  { value: 'notify', label: 'Handle and tell me', hint: 'Take the default, carry on, and message me now.' },
  { value: 'ask', label: 'Ask me', hint: 'Wait for my answer on this item; later items wait too unless the roadmap items are independent.' },
  { value: 'stop', label: 'Stop and ask', hint: 'Pause the whole Autopilot until I answer.' },
];
export interface RuleInfo { key: RuleKey; label: string; auto: string; actions: RuleAction[] }
const ALL: RuleAction[] = ['auto', 'notify', 'ask', 'stop'];
export const RULES: RuleInfo[] = [
  { key: 'plan', label: 'A roadmap item has a plan', auto: 'Approve it and start.', actions: ALL },
  { key: 'checkpoint', label: 'A risky step finished (checkpoint)', auto: 'Continue to the next step.', actions: ALL },
  { key: 'failure', label: 'A step keeps failing its check', auto: 'Retry with the failure output, then set the item aside and move on. Set-aside items get a second pass at the end.', actions: ALL },
  { key: 'blocked', label: 'The agent needs information or access', auto: 'Retry once, telling it to choose the most reasonable assumption and record it; then set the item aside. Whatever the rule, the same block twice in a row sets the item aside, because another retry will not get past it.', actions: ALL },
  { key: 'restart', label: 'Jarvis restarted during a step', auto: 'Run the interrupted step again.', actions: ALL },
  { key: 'budget', label: 'An item runs past its time budget', auto: 'Extend once, then set the item aside.', actions: ALL },
  { key: 'roadmap', label: 'The agent proposes roadmap changes', auto: 'Apply them (at most five per item) and keep going.', actions: ALL },
  { key: 'review', label: 'The reviewer asks for changes', auto: 'Add a fix item right after it (one review round).', actions: ALL },
  { key: 'endpoint', label: 'The endpoint check fails at the end', auto: 'Add a fix item, up to the round limit; then finish and report.', actions: ALL },
  { key: 'quota', label: 'A provider runs out of quota', auto: 'Switch to a fallback provider, or wait for the reset.', actions: ['auto', 'notify', 'stop'] },
  { key: 'item', label: 'A roadmap item finishes', auto: 'Go on to the next item.', actions: ALL },
];
export type Preset = 'hands-off' | 'balanced' | 'close';
export const PRESETS: { value: Preset; label: string; hint: string; rules: Record<RuleKey, RuleAction> }[] = [
  { value: 'hands-off', label: 'Hands-off', hint: 'Jarvis decides everything and reports in digests. It only waits at gates you put in the roadmap.',
    rules: { plan: 'auto', checkpoint: 'auto', failure: 'auto', blocked: 'auto', restart: 'auto', budget: 'auto', roadmap: 'auto', review: 'auto', endpoint: 'auto', quota: 'auto', item: 'auto' } },
  { value: 'balanced', label: 'Balanced', hint: 'Jarvis handles routine problems, tells you about failures, and asks when it needs information or the endpoint is not reached.',
    rules: { plan: 'auto', checkpoint: 'auto', failure: 'notify', blocked: 'ask', restart: 'auto', budget: 'auto', roadmap: 'notify', review: 'auto', endpoint: 'ask', quota: 'notify', item: 'auto' } },
  { value: 'close', label: 'Close watch', hint: 'You approve each plan, checkpoint, roadmap change and finished item.',
    rules: { plan: 'ask', checkpoint: 'ask', failure: 'ask', blocked: 'ask', restart: 'ask', budget: 'ask', roadmap: 'ask', review: 'ask', endpoint: 'ask', quota: 'notify', item: 'ask' } },
];
export const presetRules = (preset: Preset): Record<RuleKey, RuleAction> => ({ ...PRESETS.find(item => item.value === preset)!.rules });
/** The preset these rules match, or custom. */
export function presetOf(rules: Record<RuleKey, RuleAction>): Preset | 'custom' {
  return PRESETS.find(item => RULE_KEYS.every(key => item.rules[key] === rules[key]))?.value ?? 'custom';
}

export type AutopilotOption = 'done' | 'skip' | 'apply' | 'ignore' | 'fix' | 'finish' | 'retry' | 'continue' | 'extend';
export const AUTOPILOT_OPTION_LABEL: Record<AutopilotOption, string> = {
  done: 'Done, continue', skip: 'Skip it', apply: 'Apply changes', ignore: 'Ignore', fix: 'Fix it', finish: 'Finish and report',
  retry: 'Retry', continue: 'Continue', extend: 'Extend time',
};
export type AutopilotState = 'draft' | 'running' | 'paused' | 'stopped' | 'done';
export type ItemState = 'todo' | 'active' | 'waiting' | 'review' | 'finishing' | 'done' | 'failed' | 'skipped';
export interface Limits { itemMinutes: number; hours: number; retries: number; endpointRounds: number; reserve: number }
export const DEFAULT_LIMITS: Limits = { itemMinutes: 90, hours: 72, retries: 2, endpointRounds: 2, reserve: 10 };
/** New Autopilots take the default answer after this many hours, so a question asked at night does not stop the run until morning. */
export const DEFAULT_ANSWER_HOURS = 4;
export interface ReadinessCheck { id: string; label: string; level: 'ok' | 'warning' | 'blocked'; detail: string }
/** What Autopilot will treat as work and as criteria in a roadmap file (or one section of it). */
export interface RoadmapPreview {
  file: string; section?: string; found: boolean;
  work: { text: string; mark: 'todo' | 'done' | 'dropped'; partial?: boolean; gate?: boolean }[];
  criteria: { text: string; mark: 'todo' | 'done' | 'dropped' }[];
  sections: { title: string; todo: number; done: number; criteria: number }[];
}
/**
 * What the drafting agent suggests when you define an Autopilot together: every field of steps 1 to 4, each one yours to
 * edit. Nothing is saved until you choose to. reasons: why it chose the rules and limits it did.
 */
export interface AutopilotDraft {
  roadmap: string[]; doneWhen?: string; acceptance: string[]; playbook?: string; questions: string[]; notes?: string;
  name?: string; endpoint?: string; roadmapFile?: string; roadmapSection?: string;
  preset?: Preset; rules?: Partial<Record<RuleKey, RuleAction>>; reasons?: string[];
  reviewer?: import('../../../vscode/src/agents/types.js').AgentId | 'none'; fallbacks?: import('../../../vscode/src/agents/types.js').AgentId[];
  branch?: string; answerWithinHours?: number; digestHours?: number; itemMinutes?: number; hours?: number;
  preview?: RoadmapPreview;
}
/** Branches an Autopilot never commits to; use a feature branch. */
export const PROTECTED_BRANCHES = /^(?:main|master|devel|develop|development|staging|production|release)$/;
