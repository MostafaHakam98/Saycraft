import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageLimitReached, type AgentId } from '../../../vscode/src/agents/types.js';
import { JsonFile } from '../store.js';
import type { DesktopState } from '../platform.js';
import { Missions, type Mission, type MissionSpec } from './missions.js';
import { Outbox } from './outbox.js';
import type { Pairing } from './bridge.js';
import { Autopilots, findRoadmaps, parseDraft, specFromDraft, type Autopilot, type AutopilotDecision, type AutopilotSpec } from './autopilot.js';
import { presetRules, DEFAULT_LIMITS, type Preset } from './autopilot-policy.js';

const plan = (steps = [{ title: 'Do it', instructions: 'Implement the item.', verify: 'npm test' }]) => `Plan.\n\`\`\`json\n${JSON.stringify({ steps })}\n\`\`\``;
type Responder = (spec: MissionSpec) => string | Promise<string>;

/** git: answers a call for one checkout first (return undefined to fall through to the single-checkout fake). */
type GitHook = (args: string[], cwd: string) => string | undefined | Promise<string | undefined>;
async function fixture(context: { after(action: () => Promise<void>): void }, options: { files?: Record<string, string>; dirty?: boolean; branch?: string; git?: GitHook } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-autopilot-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const state = new JsonFile<DesktopState>(join(directory, 'state.json'), { global: {}, folders: {} });
  let now = 1_800_000_000_000;
  const pairing: Pairing = { userId: '7', chatId: '7', pairedAt: 0 };
  const files = new Map(Object.entries(options.files ?? {}).map(([path, text]) => [`/repos/hive/${path}`, text]));
  const specs: MissionSpec[] = []; const reports: { subject: string; text: string; destination: string }[] = [];
  const asked: AutopilotDecision[] = []; const escalated: string[] = []; const commands: string[] = []; const git: string[][] = [];
  const results: Record<string, boolean[]> = {};
  let dirty = options.dirty ?? false; let head = 'abc1234';
  /** Scripted agent: plan, then each step is done; reviews approve; specific overrides first. */
  const overrides: Responder[] = [];
  const respond: Responder = spec => {
    for (const [index, override] of overrides.entries()) { const reply = override(spec); if (reply !== '') { overrides.splice(index, 1); return reply; } }
    if (spec.id.endsWith('-plan')) return plan();
    if (/-review-/.test(spec.id)) return 'Looks fine.\nREVIEW: approve';
    if (/-step-/.test(spec.id)) { dirty = true; return 'Implemented.\nSTEP RESULT: done'; }
    return 'ok';
  };
  const outbox = new Outbox({ state, now: () => now, send: async delivery => { reports.push({ subject: delivery.subject, text: delivery.text, destination: delivery.destination }); return undefined; } });
  let autopilots!: Autopilots;
  const missions = new Missions({ state, outbox, now: () => now, pairing: () => pairing, available: () => true, resolve: name => ({ path: `/repos/${name}` }),
    run: async spec => { specs.push(spec); now += 60_000; return respond(spec); },
    verify: async command => { commands.push(command); const passed = results[command]?.shift() ?? true; return { exitCode: passed ? 0 : 1, passed, output: passed ? 'ok' : `FAIL in ${command}`, durationMs: 3 }; },
    provider: mission => autopilots.provider(mission), limited: (mission, resetsAt) => autopilots.limited(mission, resetsAt),
    blocked: () => autopilots.busy });
  autopilots = new Autopilots({ state, outbox, missions, now: () => now, pairing: () => pairing, available: () => true, autoAllowed: () => true,
    resolve: name => ({ path: `/repos/${name}` }),
    run: async spec => { specs.push(spec); now += 60_000; return respond(spec); },
    command: async command => { commands.push(command); const passed = results[command]?.shift() ?? true; return { exitCode: passed ? 0 : 1, passed, output: passed ? 'ok' : `FAIL in ${command}`, durationMs: 3 }; },
    git: async (args, cwd) => {
      git.push(args);
      if (options.git) { const reply = await options.git(args, cwd); if (reply !== undefined) return reply; }
      if (args[0] === 'status') return dirty ? ' M src/settings.ts\n' : '';
      if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) return `${options.branch ?? 'feature/hive'}\n`;
      if (args[0] === 'rev-parse' && args.includes('--verify')) throw new Error('missing');
      if (args[0] === 'rev-parse') return `${head}\n`;
      if (args[0] === 'commit') { dirty = false; head = `c${git.filter(call => call[0] === 'commit').length}`; return ''; }
      if (args[0] === 'diff') return args.includes('--stat') ? ' src/settings.ts | 4 +++-' : '+ const settings = load();';
      return '';
    },
    read: async path => { const text = files.get(path); if (text === undefined) throw new Error('ENOENT'); return text; },
    write: async (path, text) => { files.set(path, text); },
    ask: async (_autopilot, decision) => { asked.push(decision); },
    escalate: async (mission: Mission) => { escalated.push(`${mission.name}:${mission.decision!.kind}`); } });
  const spec = (extra: Partial<AutopilotSpec> & { preset?: Preset } = {}): AutopilotSpec => ({ name: 'hive-fe', repository: 'hive', endpoint: 'The HIVE frontend roadmap is complete and the app builds.',
    acceptance: ['npm test passes'], doneWhen: 'npm run build', playbook: 'Use the existing design system. If a dialog asks for credentials, skip that check and note it.',
    roadmap: '- [ ] Settings page\n- [ ] Dashboard widgets', agent: 'claude', fallbacks: ['codex'], reviewer: undefined, mode: 'auto',
    rules: presetRules(extra.preset ?? 'hands-off'), answerWithinHours: 0, whileWaiting: 'continue', digestHours: 0, destinations: ['telegram'],
    commit: true, branch: undefined, afterItem: undefined, limits: { ...DEFAULT_LIMITS }, ...extra });
  /** Alternates the mission engine and Autopilot, as their timers would. */
  const cycle = async (times = 1) => { for (let index = 0; index < times; index++) { await missions.tick(); await autopilots.tick(); now += 30_000; } };
  /** Runs both engines until the condition holds (at most 60 rounds), so tests state outcomes instead of counting ticks. */
  const until = async (condition: () => boolean, label = 'condition') => {
    for (let index = 0; index < 60 && !condition(); index++) await cycle(1);
    assert.ok(condition(), `${label} was not reached. Log: ${autopilots.list().map(item => item.log.map(entry => entry.text).join(' | ')).join(' || ')}`);
  };
  return { autopilots, missions, specs, reports, asked, escalated, commands, git, files, spec, cycle, until, state,
    override(...items: Responder[]) { overrides.push(...items); }, results(value: Record<string, boolean[]>) { Object.assign(results, value); },
    advance(ms: number) { now += ms; }, get now() { return now; }, setDirty(value: boolean) { dirty = value; } };
}
const items = (autopilot: Autopilot) => autopilot.items.map(item => `${item.text}:${item.state}`);

test('hands-off: Autopilot plans, runs, verifies, commits and reaches the endpoint with no questions', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec(), '/repos/hive');
  const { checks } = await f.autopilots.start('hive-fe');
  assert.ok(checks.every(check => check.level !== 'blocked'));
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.state, 'done'); assert.equal(autopilot.verdict, 'reached');
  assert.deepEqual(items(autopilot), ['Settings page:done', 'Dashboard widgets:done']);
  assert.deepEqual(autopilot.items.map(item => item.commit), ['c1', 'c2'], 'one commit per finished item');
  assert.equal(f.asked.length + f.escalated.length, 0, 'no questions in hands-off mode');
  const step = f.specs.find(spec => spec.id.includes('-step-'))!;
  assert.match(step.prompt, /Autopilot "hive-fe", roadmap item 1 of 2: Settings page/);
  assert.match(step.prompt, /▶ Settings page\n○ Dashboard widgets/, 'every step sees the roadmap');
  assert.match(step.prompt, /If a dialog asks for credentials, skip that check/, 'the playbook travels with each step');
  assert.ok(f.commands.includes('npm run build'), 'the endpoint check ran');
  assert.match(f.reports.at(-1)!.text, /endpoint reached[\s\S]*✓ Settings page \(verified, c1\)/);
  assert.ok(!f.missions.list().some(mission => f.reports.some(report => report.subject.startsWith(`Jarvis mission ${mission.name}`))), 'item missions do not send their own reports');
});

test('a gate waits for you, opens by itself when its check passes, and nothing passes it before', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ roadmap: '- [ ] Settings page\n- [ ] Gate: Merge the MR on GitLab (until `git branch -r --merged`)\n- [ ] Dashboard widgets' }), '/repos/hive');
  await f.autopilots.start('hive-fe');
  f.results({ 'git branch -r --merged': [false, true] });
  await f.until(() => f.autopilots.find('hive-fe').items[1]!.state === 'waiting' && f.commands.includes('git branch -r --merged'), 'gate waiting and polled');
  let autopilot = f.autopilots.find('hive-fe');
  assert.deepEqual(items(autopilot), ['Settings page:done', 'Merge the MR on GitLab:waiting', 'Dashboard widgets:todo']);
  assert.equal(f.asked.at(-1)!.kind, 'gate'); assert.match(f.asked.at(-1)!.text, /checks `git branch -r --merged` every 5 minutes/);
  await f.cycle(3);
  assert.equal(f.autopilots.find('hive-fe').items[2]!.state, 'todo', 'the next item waits behind the gate');
  f.advance(6 * 60_000); await f.cycle(1);
  autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.items[1]!.state, 'done'); assert.match(autopilot.items[1]!.note!, /passed/);
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
});

test('rules: "ask" escalates one item while others continue, and a timeout takes the default', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ preset: 'balanced', answerWithinHours: 2 }), '/repos/hive');
  await f.autopilots.start('hive-fe');
  f.override(spec => spec.id.includes('-step-') && spec.name.startsWith('hive-fe-1') ? 'I need the API key for the settings service.\nSTEP RESULT: blocked - missing API key' : '');
  await f.until(() => f.escalated.length > 0, 'escalation');
  let autopilot = f.autopilots.find('hive-fe');
  assert.deepEqual(f.escalated, ['hive-fe-1:step-failed'], 'blocked is "ask" in Balanced');
  assert.equal(autopilot.items[0]!.state, 'waiting');
  await f.until(() => f.autopilots.find('hive-fe').items[1]!.state === 'done', 'second item done');
  autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.items[0]!.state, 'waiting', 'the next item ran while the first waited');
  f.advance(2 * 60 * 60_000); await f.cycle(1);
  autopilot = f.autopilots.find('hive-fe');
  assert.ok(autopilot.log.some(entry => /No answer within 2 h; Jarvis told the agent to choose a reasonable assumption/.test(entry.text)));
  const retried = f.missions.list().find(mission => mission.name === 'hive-fe-1')!;
  assert.match(retried.steps[0]!.problem ?? '', /choose the most reasonable assumption/);
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
});

test('rules: "stop" pauses the whole Autopilot until you answer the mission decision', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ rules: { ...presetRules('hands-off'), plan: 'stop' } }), '/repos/hive');
  await f.autopilots.start('hive-fe');
  await f.until(() => !!f.autopilots.find('hive-fe').hold, 'hold');
  await f.cycle(3);
  let autopilot = f.autopilots.find('hive-fe');
  assert.match(autopilot.hold!, /Waiting for you: plan/); assert.equal(f.escalated.length, 1);
  assert.equal(f.missions.list().length, 1, 'nothing else starts');
  const mission = f.missions.list()[0]!;
  await f.missions.decide(mission.name, mission.decision!.id, 'approve');
  await f.until(() => f.autopilots.find('hive-fe').items[0]!.state === 'done', 'first item done');
  autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.hold, undefined); assert.equal(autopilot.items[0]!.state, 'done');
});

test('a stop hold stays while any stop question is open, and ticks do not rewrite unchanged state', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ rules: { ...presetRules('hands-off'), plan: 'stop', roadmap: 'stop' } }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') ? 'Done.\nROADMAP+ Extra item\nSTEP RESULT: done' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => !!f.autopilots.find('hive-fe').hold, 'hold for the plan');
  const mission = f.missions.list()[0]!;
  await f.missions.decide(mission.name, mission.decision!.id, 'approve');
  await f.until(() => f.autopilots.decisions().some(item => item.decision.kind === 'roadmap'), 'roadmap question');
  assert.match(f.autopilots.find('hive-fe').hold!, /Waiting for you: The agent proposes roadmap changes/);
  // Nothing changes while everything waits: the state file is not rewritten on every tick.
  const saves: number[] = []; const original = f.state.save.bind(f.state); f.state.save = async () => { saves.push(1); return original(); };
  await f.cycle(4);
  assert.equal(saves.length, 0, 'idle ticks do not save');
  const roadmap = f.autopilots.decisions()[0]!.decision;
  await f.autopilots.decide('hive-fe', roadmap.id, 'apply');
  assert.equal(f.autopilots.find('hive-fe').hold, undefined);
  await f.until(() => f.autopilots.find('hive-fe').items.some(item => item.text === 'Extra item'), 'the proposal applied');
});

test('a roadmap file is the source of truth: ticks, agent proposals and your own edits', async context => {
  const roadmap = '# Roadmap\n- [ ] Settings page\n- [ ] Dashboard widgets\n';
  const f = await fixture(context, { files: { 'docs/roadmap.md': roadmap } });
  await f.autopilots.define(f.spec({ roadmapFile: 'docs/roadmap.md', roadmap: undefined, rules: { ...presetRules('hands-off'), item: 'stop' } }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') ? 'Built settings.\nROADMAP+ Settings validation errors\nSTEP RESULT: done' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.autopilots.decisions().length > 0, 'item decision');
  const file = () => f.files.get('/repos/hive/docs/roadmap.md')!;
  assert.equal(file(), '# Roadmap\n- [x] Settings page\n- [ ] Settings validation errors\n- [ ] Dashboard widgets\n', 'ticked, and the proposal inserted after the item');
  assert.deepEqual(items(f.autopilots.find('hive-fe')), ['Settings page:done', 'Settings validation errors:todo', 'Dashboard widgets:todo']);
  // While Autopilot waits for your OK, you edit the roadmap: drop one item and add another.
  f.files.set('/repos/hive/docs/roadmap.md', file().replace('- [ ] Dashboard widgets', '- [-] Dashboard widgets\n- [ ] Dark mode'));
  const decision = f.autopilots.decisions()[0]!.decision; assert.equal(decision.kind, 'item');
  await f.autopilots.decide('hive-fe', decision.id, 'continue');
  await f.until(() => f.autopilots.find('hive-fe').items[1]!.state === 'active', 'next item started');
  assert.deepEqual(items(f.autopilots.find('hive-fe')).slice(1), ['Settings validation errors:active', 'Dashboard widgets:skipped', 'Dark mode:todo']);
});

test('a usage limit never fails a step: Autopilot switches to the fallback, then waits when everyone is out', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec(), '/repos/hive');
  await f.autopilots.start('hive-fe');
  f.override(spec => spec.agent === 'claude' && spec.id.includes('-step-') ? Promise.reject(new UsageLimitReached('Claude usage limit reached.', f.now + 3 * 60 * 60_000)) as never : '');
  await f.until(() => f.specs.some(spec => spec.agent === 'codex' && spec.id.includes('-step-')), 'fallback step');
  const mission = f.missions.list()[0]!;
  assert.equal(mission.agent, 'codex', 'continued with the fallback');
  assert.equal(mission.steps[0]!.attempts, 1, 'the refused attempt was not counted');
  assert.ok(f.specs.some(spec => spec.agent === 'codex' && spec.id.includes('-step-')));
  // Both out: nothing starts until the earliest reset.
  const book = f.state.data.global.autopilotQuota as Record<AgentId, { limitedUntil?: number }>;
  book.codex = { ...book.codex, limitedUntil: f.now + 60 * 60_000 } as never;
  const before = f.missions.list().length;
  await f.cycle(3);
  assert.equal(f.missions.list().length, before, 'no new item while every provider is out');
  assert.match(f.autopilots.find('hive-fe').log.map(entry => entry.text).join('\n'), /Every provider is out of quota/);
});

test('review and endpoint loops add fix items by the rules, then the run finishes', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ reviewer: 'codex', roadmap: '- [ ] Settings page' }), '/repos/hive');
  f.override(spec => /-review-/.test(spec.id) ? '1. The save button ignores errors.\nREVIEW: changes' : '');
  f.results({ 'npm run build': [false, true] });
  await f.autopilots.start('hive-fe');
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.deepEqual(items(autopilot), ['Settings page:done', 'Address the review of "Settings page":done', 'Make the endpoint check pass (round 1):done']);
  assert.match(autopilot.items[1]!.detail!, /save button ignores errors/);
  const fix = f.specs.find(spec => spec.id.includes('-step-') && spec.prompt.includes('Address the review'))!;
  assert.match(fix.prompt, /Details for this item:\n1\. The save button ignores errors/);
  assert.equal(autopilot.state, 'done'); assert.equal(autopilot.verdict, 'reached'); assert.equal(autopilot.endpointRounds, 1);
  const review = f.specs.find(spec => /-review-/.test(spec.id))!;
  assert.equal(review.agent, 'codex'); assert.equal(review.mode, 'ask'); assert.match(review.prompt, /read-only review[\s\S]*const settings = load/);
});

test('readiness blocks unsafe starts: protected branches, a busy checkout; earlier changes only warn', async context => {
  const f = await fixture(context, { dirty: true, branch: 'devel' });
  await f.autopilots.define(f.spec(), '/repos/hive');
  await assert.rejects(f.autopilots.start('hive-fe'), /Branch: Autopilot does not commit to devel/);
  const dirty = (await f.autopilots.readiness(f.autopilots.find('hive-fe'))).find(check => check.id === 'git')!;
  assert.equal(dirty.level, 'warning', 'commits leave earlier changes out, so a dirty tree no longer blocks');
  assert.match(dirty.detail, /leaves them out of its commits/);
  await assert.rejects(f.autopilots.define(f.spec({ name: 'other', branch: 'main' }), '/repos/hive'), /does not commit to main/);
  f.setDirty(false);
  await f.autopilots.define(f.spec({ branch: 'FT-hive-roadmap-HA' }), '/repos/hive');
  await f.autopilots.start('hive-fe');
  assert.deepEqual(f.git.find(call => call[0] === 'checkout'), ['checkout', '-b', 'FT-hive-roadmap-HA']);
  await f.autopilots.define(f.spec({ name: 'second' }), '/repos/hive');
  const checks = await f.autopilots.readiness(f.autopilots.find('second'));
  assert.equal(checks.find(check => check.id === 'conflict')!.level, 'blocked');
  await f.autopilots.stop('hive-fe');
  assert.equal(f.autopilots.find('hive-fe').state, 'stopped');
});

test('a drafted workflow is parsed from the agent\'s JSON', () => {
  const draft = parseDraft('I read the repo.\n```json\n{"roadmap":["Settings page","Gate: Merge on GitLab"],"doneWhen":"npm run build","acceptance":["Builds"],"playbook":"Small commits.","questions":["Which API?"]}\n```');
  assert.deepEqual(draft.roadmap, ['Settings page', 'Gate: Merge on GitLab']); assert.equal(draft.doneWhen, 'npm run build');
  assert.deepEqual(draft.questions, ['Which API?']); assert.equal(draft.notes, 'I read the repo.');
  assert.throws(() => parseDraft('no json here'), /usable suggestion/);
});

test('a roadmap section: only its checklist is work, its acceptance criteria brief every step, and ticks stay inside it', async context => {
  const file = '# Plan\n\n## M1 \u2014 Done already\n- [x] Old work\n\n## M2 \u2014 Settings\n- [ ] **Split to #9** handled elsewhere\n- [~] Settings page, partly built\n  Use the existing form kit.\n- [ ] Settings validation\n\n**Acceptance criteria**\n- [ ] Saving shows field errors\n\n## M3 \u2014 Later\n- [ ] Not now\n';
  const f = await fixture(context, { files: { 'docs/plan.md': file } });
  await f.autopilots.define(f.spec({ roadmapFile: 'docs/plan.md', roadmapSection: 'm2 settings', roadmap: undefined }), '/repos/hive');
  let autopilot = f.autopilots.find('hive-fe');
  assert.deepEqual(items(autopilot), ['Settings page, partly built:todo', 'Settings validation:todo'], 'work from M2 only; the delegated item is not work');
  assert.deepEqual(autopilot.criteria, [{ text: 'Saving shows field errors', mark: 'todo' }]);
  const preview = await f.autopilots.preview('/repos/hive', 'docs/plan.md', 'M3');
  assert.deepEqual(preview.work.map(item => item.text), ['Not now']);
  assert.equal((await f.autopilots.preview('/repos/hive', 'docs/plan.md', 'M9')).found, false);
  await f.autopilots.start('hive-fe');
  await f.until(() => f.specs.some(spec => spec.id.includes('-step-')), 'first step');
  const step = f.specs.find(spec => spec.id.includes('-step-'))!;
  assert.match(step.prompt, /Open acceptance criteria of this roadmap section \(m2 settings\):\n- Saving shows field errors/);
  assert.match(step.prompt, /Use the existing form kit/, 'the item\'s indented details reach the agent');
  await f.until(() => f.autopilots.find('hive-fe').items[0]!.state === 'done', 'first item done');
  assert.match(f.files.get('/repos/hive/docs/plan.md')!, /- \[x\] Settings page, partly built/);
  assert.match(f.files.get('/repos/hive/docs/plan.md')!, /## M3 \u2014 Later\n- \[ \] Not now/, 'other sections untouched');
  await f.autopilots.stop('hive-fe');
  autopilot = f.autopilots.find('hive-fe');
  await assert.rejects(f.autopilots.define(f.spec({ roadmapFile: 'docs/plan.md', roadmapSection: 'M9', roadmap: undefined, name: 'missing' }), '/repos/hive').then(async () => {
    const checks = await f.autopilots.readiness(f.autopilots.find('missing'));
    const roadmap = checks.find(check => check.id === 'roadmap')!;
    if (roadmap.level === 'blocked' && /No heading matching "M9"/.test(roadmap.detail)) throw new Error('blocked as expected');
  }), /blocked as expected/);
});

test('suggestions cover every field, are validated, and become a draft spec', async () => {
  const draft = parseDraft('Found the roadmap.\n```json\n' + JSON.stringify({ name: 'HIVE M5!', endpoint: 'M5 done.', roadmapFile: 'docs/architecture/frontend-roadmap.md', roadmapSection: 'M5', roadmap: [], doneWhen: 'make check',
    acceptance: ['e2e green'], playbook: 'One module per item.', branch: 'FT-frontend-m5-HA', preset: 'balanced', rules: { roadmap: 'ask', bogus: 'stop', plan: 'never' }, reasons: ['Ask before changing the design record.'],
    reviewer: 'codex', fallbacks: ['codex', 'gpt'], answerWithinHours: 999, digestHours: 6, itemMinutes: 5, hours: 72, questions: ['Which module first?'] }) + '\n```');
  assert.equal(draft.name, 'hive-m5'); assert.equal(draft.roadmapSection, 'M5'); assert.deepEqual(draft.rules, { roadmap: 'ask' }, 'unknown rules and actions are dropped');
  assert.deepEqual(draft.fallbacks, ['codex']); assert.equal(draft.answerWithinHours, 168); assert.equal(draft.itemMinutes, 10);
  assert.throws(() => parseDraft('```json\n{"roadmapFile":"../outside.md","roadmap":[]}\n```'), /usable suggestion/, 'a file outside the repository is refused');
  assert.equal(parseDraft('```json\n{"roadmap":["a"],"branch":"main"}\n```').branch, undefined, 'never a protected branch');
  const spec = specFromDraft(draft, { repository: 'hive', agent: 'claude', autoAllowed: true });
  assert.equal(spec.name, 'hive-m5'); assert.equal(spec.reviewer, 'codex'); assert.equal(spec.rules.roadmap, 'ask'); assert.equal(spec.rules.blocked, 'ask');
  assert.equal(spec.commit, true); assert.equal(spec.mode, 'auto'); assert.equal(spec.limits.itemMinutes, 10);
});

test('roadmap discovery finds checklists in Markdown roadmaps and skips dependencies', async context => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'jarvis-roadmaps-')); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/architecture'), { recursive: true }); await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
  await writeFile(join(root, 'docs/architecture/frontend-roadmap.md'), '# R\n## M1\n- [ ] Do it\n');
  await writeFile(join(root, 'node_modules/pkg/roadmap.md'), '# R\n## X\n- [ ] Not ours\n');
  await writeFile(join(root, 'docs/notes.md'), '- [ ] not a roadmap file name\n');
  const found = await findRoadmaps(root);
  assert.deepEqual(found.map(item => item.file), ['docs/architecture/frontend-roadmap.md']);
  assert.equal(found[0]!.sections.find(section => section.title === 'M1')!.todo, 1);
});

/** Two checkouts: the main one (on its own branch, with a change from before the run) and a worktree on the Autopilot's branch. */
function worktrees() {
  const tree: Record<string, { head: string; branch: string; dirty: string }> = {
    '/repos/hive': { head: 'm1', branch: 'FT-leaves-HA', dirty: ' D services/uploads/x.pdf\n' },
    '/repos/hive/.wt/forms': { head: 'f1', branch: 'FT-forms-HA', dirty: '' },
  };
  const calls: string[] = [];
  const hook: GitHook = (args, cwd) => {
    const at = tree[cwd]; calls.push(`${cwd === '/repos/hive' ? 'main' : 'forms'}: ${args.join(' ')}`);
    if (args[0] === 'worktree') return Object.entries(tree).map(([path, entry]) => `worktree ${path}\nHEAD ${entry.head}\nbranch refs/heads/${entry.branch}\n`).join('\n');
    if (!at) return undefined;
    if (args[0] === 'status') return at.dirty;
    if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) return `${at.branch}\n`;
    if (args[0] === 'rev-parse') return `${at.head}\n`;
    if (args[0] === 'diff' && args.includes('--cached')) return at.dirty ? 'src/forms.ts\n' : '';
    if (args[0] === 'diff') return cwd === '/repos/hive' ? '' : args.includes('--stat') ? ' src/forms.ts | 2 +-' : '+ export const forms = true;';
    if (args[0] === 'commit') { at.head = `${at.head}c`; at.dirty = ''; return ''; }
    return '';
  };
  return { tree, calls, hook };
}

test('work in a worktree is reviewed and committed there; the main checkout and its earlier change are left alone', async context => {
  const w = worktrees();
  const f = await fixture(context, { git: w.hook });
  await f.autopilots.define(f.spec({ roadmap: '- [ ] Forms finish', reviewer: 'codex', branch: 'FT-forms-HA' }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') ? (w.tree['/repos/hive/.wt/forms']!.dirty = ' M src/forms.ts\n', 'Finished Forms in its worktree.\nSTEP RESULT: done') : '');
  const { checks } = await f.autopilots.start('hive-fe');
  assert.match(checks.find(check => check.id === 'git')!.detail, /Clean[\s\S]*worktree \.wt\/forms; the main checkout is left alone/);
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.ok(!f.git.some(call => call[0] === 'checkout'), 'the main checkout is never switched to the worktree\'s branch');
  assert.ok(w.calls.includes('forms: commit -q -m Forms finish\n\nAutopilot hive-fe: roadmap item (verified)'), 'the commit is made in the worktree');
  assert.ok(!w.calls.some(call => call.startsWith('main: add') || call.startsWith('main: commit')), 'nothing is staged or committed in the main checkout');
  assert.equal(autopilot.items[0]!.commit, 'f1c');
  assert.equal(w.tree['/repos/hive']!.dirty, ' D services/uploads/x.pdf\n', 'the change from before the run is untouched');
  const review = f.specs.find(spec => /-review-/.test(spec.id))!;
  assert.match(review.prompt, /## worktree \.wt\/forms \(FT-forms-HA, since f1\)[\s\S]*export const forms = true/);
  assert.match(review.prompt, /REVIEW: cannot-review/);
  assert.ok(autopilot.log.some(entry => /FT-forms-HA is checked out in \.wt\/forms/.test(entry.text)));
});

test('a checkout the agent left on a detached HEAD is never committed to', async context => {
  let detached = false;
  const f = await fixture(context, { git: args => args[0] === 'rev-parse' && args.includes('--abbrev-ref') ? `${detached ? 'HEAD' : 'feature/hive'}\n` : undefined });
  await f.autopilots.define(f.spec({ roadmap: '- [ ] Settings page' }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') ? (detached = true, f.setDirty(true), 'Detached to compare.\nSTEP RESULT: done') : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.autopilots.find('hive-fe').items[0]!.state === 'done', 'item done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.ok(!f.git.some(call => call[0] === 'commit'), 'no commit on a detached HEAD');
  assert.equal(autopilot.items[0]!.commit, undefined);
  assert.ok(autopilot.log.some(entry => /Not committed: the main checkout is on a detached HEAD/.test(entry.text)));
  const checks = await f.autopilots.readiness(autopilot);
  assert.match(checks.find(check => check.id === 'branch')?.detail ?? '', /detached HEAD/, 'and a run cannot start that way');
});

test('in order: the same block twice sets the item aside, later items wait for your answer, and skipping continues', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ whileWaiting: 'hold' }), '/repos/hive');
  f.override(
    spec => spec.name.startsWith('hive-fe-1') && spec.id.includes('-step-') ? 'No password.\nSTEP RESULT: blocked - E2E_PASSWORD is not set in the environment' : '',
    spec => spec.name.startsWith('hive-fe-1') && spec.id.includes('-step-') ? 'Still none.\nSTEP RESULT: blocked - E2E_PASSWORD is not set; the owner must export it' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.asked.some(decision => decision.kind === 'order'), 'order question');
  let autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.items[0]!.state, 'failed'); assert.match(autopilot.items[0]!.note!, /Blocked 2 times: E2E_PASSWORD/);
  assert.ok(f.reports.some(report => /blocked 2 times on step 1 for the same reason[\s\S]*Fix the cause/.test(report.text)), 'you are told what needs fixing');
  assert.equal(f.specs.filter(spec => spec.name.startsWith('hive-fe-1') && spec.id.includes('-step-')).length, 2, 'no third attempt at the same wall');
  await f.cycle(4);
  autopilot = f.autopilots.find('hive-fe');
  assert.equal(autopilot.items[1]!.state, 'todo', 'the next item builds on the first, so it waits');
  const order = f.autopilots.decisions().find(item => item.decision.kind === 'order')!.decision;
  assert.deepEqual(order.options, ['retry', 'skip']); assert.equal(order.fallback, undefined, 'Jarvis does not guess past a broken base');
  await f.autopilots.decide('hive-fe', order.id, 'skip');
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  assert.deepEqual(items(f.autopilots.find('hive-fe')), ['Settings page:skipped', 'Dashboard widgets:done']);
});

test('when nothing can run and questions wait, you are told at once, not in the next digest', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ preset: 'balanced', whileWaiting: 'hold', digestHours: 12 }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') ? 'Need the key.\nSTEP RESULT: blocked - missing API key' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.escalated.length > 0, 'escalation');
  await f.cycle(1);
  assert.ok(!f.reports.some(report => /nothing is running/.test(report.text)), 'a short grace period first');
  f.advance(3 * 60_000); await f.cycle(2);
  const stalls = () => f.reports.filter(report => /nothing is running/.test(report.text));
  assert.equal(stalls().length, 1); assert.match(stalls()[0]!.text, /missing API key/);
  f.advance(30 * 60_000); await f.cycle(3);
  assert.equal(stalls().length, 1, 'told once per stall');
});

test('facts from NOTE+ lines brief later items, the rules survive a long brief, and work time includes missions', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ endpoint: 'E'.repeat(2000), playbook: 'P'.repeat(4000) }), '/repos/hive');
  f.override(spec => spec.id.includes('-step-') && spec.name.startsWith('hive-fe-1') ? 'Done.\nNOTE+ Run e2e on the isolated 4173 stack with .tmp/stack.env\nSTEP RESULT: done' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.deepEqual(autopilot.notes, ['Run e2e on the isolated 4173 stack with .tmp/stack.env']);
  assert.doesNotMatch(autopilot.items[0]!.summary ?? '', /NOTE\+/);
  const second = f.specs.find(spec => spec.id.includes('-plan') && spec.name.startsWith('hive-fe-2'))!;
  assert.match(second.prompt, /What earlier items found[\s\S]*isolated 4173 stack/);
  for (const spec of f.specs.filter(item => item.id.includes('-plan'))) {
    assert.match(spec.prompt, /Do not push, merge or deploy/, 'the rules are never cut off');
    assert.match(spec.prompt, /add a line "NOTE\+ <fact>"/);
    assert.match(spec.prompt, /check its pipeline result, not just that the branch exists/);
  }
  const missionMs = f.missions.list().reduce((sum, mission) => sum + mission.usedMs, 0);
  assert.ok(missionMs > 0 && f.autopilots.workMs(autopilot) >= missionMs, 'minutes of work count the missions');
});

test('a reviewer that cannot review is not counted as an approval', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ reviewer: 'codex', roadmap: '- [ ] Forms resume' }), '/repos/hive');
  f.override(spec => /-review-/.test(spec.id) ? 'Format: REVIEW: approve\nThe diff only deletes six uploads.\nREVIEW: cannot-review - the diff has none of the described Forms work' : '');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.autopilots.find('hive-fe').state === 'done', 'done');
  const autopilot = f.autopilots.find('hive-fe');
  assert.match(autopilot.items[0]!.reviewNote!, /none of the described Forms work/);
  assert.ok(!autopilot.log.some(entry => /codex approved/.test(entry.text)), 'never logged as approved');
  assert.ok(f.reports.some(report => /is not reviewed: codex could not review it/.test(report.text)));
  assert.deepEqual(items(autopilot), ['Forms resume:done'], 'no fix item: there is nothing to fix, only to check');
});

test('Autopilot missions carry the push opt-in, and only when it is on', async context => {
  const f = await fixture(context);
  await f.autopilots.define(f.spec({ mode: 'full', pushBranches: true, roadmap: '- [ ] Publish' }), '/repos/hive');
  await f.autopilots.start('hive-fe');
  await f.until(() => f.specs.some(spec => spec.id.includes('-step-')), 'a step');
  assert.deepEqual(f.specs.find(spec => spec.id.includes('-step-'))!.allow, { branches: true });
  assert.match(f.specs.find(spec => spec.id.includes('-plan'))!.prompt, /Do not merge or deploy\. Push only when/);
  assert.equal(f.specs.find(spec => spec.id.includes('-plan'))!.allow, undefined, 'planning is read-only and gets nothing extra');
});
