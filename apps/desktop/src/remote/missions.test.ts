import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonFile } from '../store.js';
import type { DesktopState } from '../platform.js';
import { Missions, parsePlan, runCommand, type Mission, type MissionSpec } from './missions.js';
import { Outbox } from './outbox.js';
import type { Pairing } from './bridge.js';

const plan = (steps: unknown[], extra: Record<string, unknown> = {}) => `I looked around.\n\`\`\`json\n${JSON.stringify({ steps, ...extra })}\n\`\`\``;
async function fixture(context: { after(action: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-missions-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const state = new JsonFile<DesktopState>(path, { global: {}, folders: {} });
  let now = 1_000_000; let revoked = false;
  const pairing: Pairing = { userId: '42', chatId: '42', pairedAt: 0 };
  const specs: MissionSpec[] = []; const verified: string[] = []; const decisions: string[] = []; const reports: string[] = [];
  let replies: ((spec: MissionSpec) => string | Promise<string>)[] = [];
  let checks: Record<string, boolean[]> = {};
  const outbox = new Outbox({ state, now: () => now, send: async delivery => { reports.push(delivery.text); return undefined; } });
  const host = { state, outbox, now: () => now, pairing: () => pairing, available: () => true,
    resolve: (name: string) => { if (revoked) throw new Error('revoked'); return { path: `/repos/${name}` }; },
    run: async (spec: MissionSpec) => { specs.push(spec); now += 60_000; const reply = replies.shift(); if (!reply) throw new Error('no scripted reply'); return reply(spec); },
    verify: async (command: string) => { verified.push(command); const passed = checks[command]?.shift() ?? true; return { exitCode: passed ? 0 : 1, passed, output: passed ? 'ok' : 'FAIL: expected 2 got 3', durationMs: 5 }; },
    decide: async (mission: Mission) => { decisions.push(`${mission.decision!.kind}:${mission.decision!.options.join('/')}`); } };
  const missions = new Missions(host);
  const create = (extra: Partial<Parameters<Missions['create']>[0]> = {}) => missions.create({ name: 'fix-bug', repository: 'app', repositoryPath: '/repos/app', objective: 'Fix the off-by-one in pagination.', acceptance: ['Pagination tests pass'], agent: 'claude', mode: 'ask', ...extra });
  return { missions, host, state, path, specs, verified, decisions, reports, create,
    reply(...items: (string | ((spec: MissionSpec) => string | Promise<string>))[]) { replies.push(...items.map(item => typeof item === 'string' ? () => item : item)); },
    checks(value: typeof checks) { checks = value; }, revoke() { revoked = true; }, advance(ms: number) { now += ms; } };
}

test('a mission plans read-only, waits for approval, then runs one verified step at a time and reports evidence', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Reproduce', instructions: 'Add a failing test.', verify: 'npm test -- page', dependsOn: [] }, { title: 'Fix', instructions: 'Fix the bound.', verify: 'npm test', dependsOn: [1] }], { finalVerify: 'npm run check', risks: ['Touches shared code'] }));
  await f.missions.tick();
  assert.equal(f.specs[0]!.mode, 'ask', 'planning never runs with auto edits'); assert.match(f.specs[0]!.prompt, /read-only/);
  const mission = f.missions.find('fix-bug');
  assert.equal(mission.state, 'awaiting'); assert.equal(mission.decision!.kind, 'plan'); assert.deepEqual(f.decisions, ['plan:approve/replan/abort']);
  assert.match(f.missions.planText(mission), /Verify: `npm test -- page`/);
  await f.missions.tick(); assert.equal(f.specs.length, 1, 'nothing runs before approval');
  await assert.rejects(f.missions.decide('fix-bug', 'stale-id', 'approve'), /no longer waiting/);
  await f.missions.decide('fix-bug', mission.decision!.id, 'approve');
  f.reply('Added the test.\nSTEP RESULT: done', 'Fixed it.\nSTEP RESULT: done');
  await f.missions.tick();
  assert.match(f.specs[1]!.prompt, /Current step 1: Reproduce/); assert.match(f.specs[1]!.prompt, /Jarvis itself runs this verification: `npm test -- page`/);
  assert.equal(f.missions.find('fix-bug').steps[0]!.state, 'verified');
  await f.missions.tick();
  assert.match(f.specs[2]!.prompt, /1\. Reproduce: verified by `npm test -- page`/, 'the next step receives the verified result, not a transcript');
  await f.missions.tick();
  const done = f.missions.find('fix-bug');
  assert.equal(done.state, 'done'); assert.equal(done.verdict, 'verified'); assert.deepEqual(f.verified, ['npm test -- page', 'npm test', 'npm run check']);
  assert.match(f.reports.at(-1)!, /✓ 1\. Reproduce: verified/); assert.match(f.reports.at(-1)!, /Final verification `npm run check`: passed/);
});

test('a claimed step that fails verification gets one repair attempt with the failure output, then asks the owner', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Fix', instructions: 'Fix it.', verify: 'npm test' }]));
  await f.missions.tick(); await f.missions.decide('fix-bug', undefined, 'approve');
  f.checks({ 'npm test': [false, false, true] });
  f.reply('Done.\nSTEP RESULT: done', 'Fixed again.\nSTEP RESULT: done');
  await f.missions.tick();
  assert.equal(f.missions.find('fix-bug').steps[0]!.state, 'pending', 'one automatic repair');
  await f.missions.tick();
  assert.match(f.specs[2]!.prompt, /previous attempt did not pass[\s\S]*FAIL: expected 2 got 3/);
  const mission = f.missions.find('fix-bug');
  assert.equal(mission.steps[0]!.state, 'failed'); assert.equal(mission.decision!.kind, 'step-failed');
  assert.match(mission.decision!.text, /claimed done, but verification failed after 2 attempts/);
  f.reply('Third time.\nSTEP RESULT: done');
  await f.missions.decide('fix-bug', undefined, 'retry'); await f.missions.tick(); await f.missions.tick();
  assert.equal(f.missions.find('fix-bug').state, 'done'); assert.equal(f.missions.find('fix-bug').verdict, 'verified');
});

test('agents that report blocked, checkpoints and unverified claims stay distinct', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Investigate', instructions: 'Find the cause.', checkpoint: true }, { title: 'Change', instructions: 'Change it.' }]));
  await f.missions.tick(); await f.missions.decide('fix-bug', undefined, 'approve');
  f.reply('Found it.\nSTEP RESULT: done'); await f.missions.tick();
  let mission = f.missions.find('fix-bug');
  assert.equal(mission.steps[0]!.state, 'claimed'); assert.equal(mission.decision!.kind, 'checkpoint');
  await f.missions.decide('fix-bug', undefined, 'continue');
  f.reply('I need database credentials.\nSTEP RESULT: blocked - needs credentials'); await f.missions.tick();
  mission = f.missions.find('fix-bug');
  assert.equal(mission.steps[1]!.state, 'failed'); assert.match(mission.decision!.text, /blocked: needs credentials/);
  await f.missions.decide('fix-bug', undefined, 'skip'); await f.missions.tick();
  mission = f.missions.find('fix-bug');
  assert.equal(mission.state, 'done'); assert.equal(mission.verdict, 'unverified');
  assert.match(f.reports.at(-1)!, /agent claim, not independently verified/);
});

test('switching provider mid-mission keeps the objective, constraints and prior results', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'One', instructions: 'First.', verify: 'true' }, { title: 'Two', instructions: 'Second.' }]));
  await f.missions.tick(); await f.missions.decide('fix-bug', undefined, 'approve');
  f.reply('First done.\nSTEP RESULT: done'); await f.missions.tick();
  await f.missions.configure('fix-bug', { agent: 'codex' });
  f.reply('Second done.\nSTEP RESULT: done'); await f.missions.tick();
  const last = f.specs.at(-1)!;
  assert.equal(last.agent, 'codex');
  assert.match(last.prompt, /Objective: Fix the off-by-one/); assert.match(last.prompt, /Do not push, merge, deploy/); assert.match(last.prompt, /1\. One: verified by `true`/);
  assert.match(f.missions.find('fix-bug').log.map(item => item.text).join('\n'), /Provider changed from claude to codex/);
});

test('a restart during a step never reruns it; budgets and revoked repositories stop work', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Long', instructions: 'Work.' }]));
  await f.missions.tick(); await f.missions.decide('fix-bug', undefined, 'approve');
  f.reply(() => new Promise(() => {})); void f.missions.tick(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.missions.find('fix-bug').state, 'running');
  const saved = new JsonFile<DesktopState>(f.path, { global: {}, folders: {} });
  const restored = new Missions({ ...f.host, state: saved, outbox: new Outbox({ state: saved, send: async () => undefined }) });
  const mission = restored.find('fix-bug');
  assert.equal(mission.steps[0]!.state, 'interrupted'); assert.equal(mission.decision!.kind, 'interrupted');
  assert.match(mission.decision!.text, /nothing reruns automatically/);
  const runs = f.specs.length; await restored.tick(); assert.equal(f.specs.length, runs);
  restored.stop();

  const g = await fixture(context); await g.create({ name: 'budgeted', budget: { maxMinutes: 5 } });
  g.reply(plan([{ title: 'A', instructions: 'a' }, { title: 'B', instructions: 'b' }]));
  await g.missions.tick(); await g.missions.decide('budgeted', undefined, 'approve');
  g.advance(1); g.reply('A done', 'B done');
  (g.missions.find('budgeted')).usedMs = 5 * 60_000;
  await g.missions.tick();
  assert.equal(g.missions.find('budgeted').decision!.kind, 'budget');
  await g.missions.decide('budgeted', undefined, 'extend'); assert.equal(g.missions.find('budgeted').budget.maxMinutes, 10);
  g.revoke(); await g.missions.tick();
  assert.equal(g.missions.find('budgeted').state, 'failed');
  assert.match(g.reports.at(-1)!, /Mission budgeted: failed/);
});

test('unusable plans ask to retry, and limits keep the queue bounded', async context => {
  const f = await fixture(context); await f.create();
  f.reply('I could not decide.'); await f.missions.tick();
  assert.equal(f.missions.find('fix-bug').decision!.kind, 'planning-failed');
  // The mission waiting for an answer holds no slot, so three more can open before the limit; a fourth cannot.
  await f.create({ name: 'second' }); await f.create({ name: 'third' }); await f.create({ name: 'fourth' });
  assert.equal(f.missions.openCount(), 3, 'a mission waiting for the owner does not count');
  await assert.rejects(f.create({ name: 'fifth' }), /At most 3 missions/);
  await assert.rejects(f.create({ name: 'Bad Name' }), /lowercase/);
  assert.equal(f.missions.decisions().length, 1);
  await f.missions.abort('second'); assert.equal(f.missions.find('second').state, 'aborted');
  assert.throws(() => parsePlan(plan([{ title: 'x', instructions: '' }])), /needs a title and instructions/);
  assert.throws(() => parsePlan(plan([])), /1 to 12 steps/);
  assert.equal(parsePlan(`{"steps":[{"title":"t","instructions":"i"}]}`).steps.length, 1);
});

test('a field that breaks a plan limit is dropped with a warning instead of rejecting the whole plan', async context => {
  // The plan that ended a real mission in planning-failed had a 436-character check; that now fits, and longer ones drop.
  const long = (length: number) => `npx stylelint ${'src/views/forms/shared/FormTabs.module.css '.repeat(40)}`.slice(0, length);
  assert.equal(long(1200).length, 1200);
  assert.equal(parsePlan(plan([{ title: 'Lint', instructions: 'Lint.', verify: long(436) }])).steps[0]!.verify, long(436), 'the real 436-character check is kept');
  const parsed = parsePlan(plan([
    { title: 'Commit', instructions: 'Commit the Forms files.', verify: 'npm test -- forms' },
    { title: 'Lint', instructions: 'Lint the styles.', verify: long(1200) },
    { title: 'Multi', instructions: 'Run two checks.', verify: 'npm test\nrm -rf /' },
    { title: 'List', instructions: 'Check twice.', verify: ['npm test', 'npm run build'], dependsOn: [1, 4, 9, 'x'] },
    { title: 'T'.repeat(200), instructions: 'i'.repeat(4500), verify: '   ' },
  ], { finalVerify: long(1100) }));
  assert.equal(parsed.steps.length, 5, 'no step is lost');
  assert.equal(parsed.steps[0]!.verify, 'npm test -- forms', 'a usable command is kept');
  assert.deepEqual(parsed.steps.slice(1).map(step => step.verify), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(parsed.steps[3]!.dependsOn, [1]);
  assert.equal(parsed.steps[4]!.title.length, 160); assert.equal(parsed.steps[4]!.instructions.length, 4000);
  assert.equal(parsed.finalVerify, undefined);
  assert.deepEqual(parsed.warnings, [
    'Step 2: its verification command was dropped because it had 1200 characters, over the 1000 limit, so the step runs without automatic verification.',
    'Step 3: its verification command was dropped because it spanned more than one line, so the step runs without automatic verification.',
    'Step 4: its verification command was dropped because it was a list, not one command, so the step runs without automatic verification, and dependencies that were not earlier steps were removed.',
    'Step 5: its instructions were cut from 4500 to 4000 characters.',
    'The final verification command was dropped because it had 1100 characters, over the 1000 limit.',
  ]);

  // The same plan numbered its dependencies from 0 ("step 2 after [0]"), which is never a valid step number.
  const zeroBased = parsePlan(plan([{ title: 'a', instructions: 'i', dependsOn: [] }, { title: 'b', instructions: 'i', dependsOn: [0] }, { title: 'c', instructions: 'i', dependsOn: [1] }]));
  assert.deepEqual(zeroBased.steps.map(step => step.dependsOn), [[], [1], [2]]);
  assert.deepEqual(zeroBased.warnings, ['Step dependencies were numbered from 0, so Jarvis renumbered them from 1.']);
  assert.deepEqual(parsePlan(plan([{ title: 'a', instructions: 'i' }, { title: 'b', instructions: 'i', dependsOn: [1] }])).steps[1]!.dependsOn, [1], 'numbering from 1 is untouched');

  // End to end: the mission reaches plan approval, and the owner sees what changed.
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Commit', instructions: 'Commit.', verify: 'npm test -- forms', dependsOn: [] }, { title: 'Lint', instructions: 'Lint.', verify: long(1200), dependsOn: [0] }], { finalVerify: long(1100), risks: ['Rebase conflicts'] }));
  await f.missions.tick();
  assert.match(f.specs[0]!.prompt, /single line of at most 1000 characters/, 'the planner is told the limit');
  const mission = f.missions.find('fix-bug');
  assert.equal(mission.decision!.kind, 'plan');
  assert.equal(mission.steps[1]!.verify, undefined); assert.equal(mission.finalVerify, undefined);
  assert.match(mission.decision!.text, /Verify: none \(agent claim only\)/);
  assert.deepEqual(mission.steps[1]!.dependsOn, [1]);
  assert.match(mission.decision!.text, /Risks: Rebase conflicts; Step dependencies were numbered from 0, so Jarvis renumbered them from 1\.; Step 2: its verification command was dropped because it had 1200 characters/);
  assert.ok(mission.log.some(entry => /^Plan adjusted: Step dependencies/.test(entry.text)), 'the change is in the mission log');
});

test('verification commands run in the repository with a time limit and without Jarvis secrets', async () => {
  process.env.JARVIS_TELEGRAM_BOT_TOKEN = 'secret-token';
  try {
    const ok = await runCommand('node -e "process.stdout.write(String(process.env.JARVIS_TELEGRAM_BOT_TOKEN))"', process.cwd(), new AbortController().signal, 10_000);
    assert.equal(ok.passed, true); assert.equal(ok.output, 'undefined');
    const failed = await runCommand('node -e "process.exit(3)"', process.cwd(), new AbortController().signal, 10_000);
    assert.equal(failed.passed, false); assert.equal(failed.exitCode, 3);
    const slow = await runCommand('node -e "setTimeout(() => {}, 30000)"', process.cwd(), new AbortController().signal, 300);
    assert.equal(slow.passed, false); assert.equal(slow.timedOut, true);
  } finally { delete process.env.JARVIS_TELEGRAM_BOT_TOKEN; }
});

test('a restart, host stop or abort during verification never reruns the step and always leaves a record', async context => {
  // Restart while the check runs: the decision names that step, not "final verification".
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Fix', instructions: 'Fix it.', verify: 'npm test' }]));
  await f.missions.tick(); await f.missions.decide('fix-bug', undefined, 'approve');
  const hang = (_command: string, _cwd: string, signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  f.host.verify = ((command: string, cwd: string, signal: AbortSignal) => hang(command, cwd, signal).catch(() => ({ exitCode: null, passed: false, output: "", durationMs: 1 }))) as unknown as typeof f.host.verify;
  f.reply('Done.\nSTEP RESULT: done');
  const work = f.missions.tick(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.missions.find('fix-bug').steps[0]!.state, 'running', 'the step is still running while its check runs');
  const saved = new JsonFile<DesktopState>(f.path, { global: {}, folders: {} });
  const restored = new Missions({ ...f.host, state: saved, outbox: new Outbox({ state: saved, send: async () => undefined }) });
  const decision = restored.find('fix-bug').decision!;
  assert.equal(decision.step, 1); assert.match(decision.text, /step 1 "Fix"/);
  restored.stop();
  // Host stop (e.g. Telegram token change) while checking: no automatic repair rerun.
  const runs = f.specs.length;
  f.missions.stop(); await work;
  const stopped = f.missions.find('fix-bug');
  assert.equal(stopped.steps[0]!.state, 'interrupted'); assert.equal(stopped.decision!.kind, 'interrupted');
  f.missions.start(); await f.missions.tick(); assert.equal(f.specs.length, runs, 'nothing reruns after the host resumes');
  f.missions.stop();
  // Owner abort while checking: the outcome report is still sent.
  const g = await fixture(context); await g.create();
  g.reply(plan([{ title: 'Fix', instructions: 'Fix it.', verify: 'npm test' }]));
  await g.missions.tick(); await g.missions.decide('fix-bug', undefined, 'approve');
  g.host.verify = f.host.verify; g.reply('Done.\nSTEP RESULT: done');
  const running = g.missions.tick(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  await g.missions.abort('fix-bug'); await running;
  assert.equal(g.missions.find('fix-bug').state, 'aborted'); assert.equal(g.missions.find('fix-bug').steps[0]!.state, 'interrupted');
  assert.match(g.reports.at(-1)!, /Mission fix-bug: aborted/);
});

test('a retry keeps what the last attempt reported, every run is counted, reasons are logged, and the planner sets time limits', async context => {
  const f = await fixture(context); await f.create();
  f.reply(plan([{ title: 'Stack', instructions: 'Run the e2e stack.', verify: 'npm run e2e', minutes: 90, verifyMinutes: 25 }], { finalVerify: 'npm run check', finalVerifyMinutes: 20 }));
  await f.missions.tick();
  let mission = f.missions.find('fix-bug');
  assert.match(f.missions.planText(mission), /1\. Stack \[up to 90 min\]\n {3}Verify: `npm run e2e` \(25 min\)/);
  assert.match(f.specs[0]!.prompt, /sets "minutes"[\s\S]*Jarvis reads your reply/, 'the planner is told about time limits and machine-read replies');
  await f.missions.decide('fix-bug', mission.decision!.id, 'approve');
  const timeouts: number[] = [];
  Object.assign(f.host, { verify: async (command: string, _cwd: string, _signal: AbortSignal, timeoutMs: number) => { f.verified.push(command); timeouts.push(timeoutMs); return { exitCode: 0, passed: true, output: 'ok', durationMs: 5 }; } });
  f.reply('E2E_PASSWORD is not set.\nSTEP RESULT: blocked - E2E_PASSWORD is not set in this worktree');
  await f.missions.tick();
  mission = f.missions.find('fix-bug');
  assert.equal(mission.decision!.kind, 'step-failed');
  assert.match(mission.log.at(-1)!.text, /Waiting for you: step-failed\. Step 1 "Stack": The agent reported it was blocked: E2E_PASSWORD/, 'the reason stays in the log');
  await f.missions.decide('fix-bug', mission.decision!.id, 'retry');
  mission = f.missions.find('fix-bug');
  assert.match(mission.steps[0]!.problem!, /^The owner chose to retry without new instructions\. The previous attempt reported:\nThe agent reported it was blocked: E2E_PASSWORD/);
  f.reply('Used the isolated stack.\nSTEP RESULT: done');
  await f.missions.tick();
  assert.match(f.specs.at(-1)!.prompt, /The owner chose to retry[\s\S]*E2E_PASSWORD/, 'the retried attempt is briefed on the wall it hit');
  assert.match(f.specs.at(-1)!.prompt, /Jarvis reads your reply/);
  mission = f.missions.find('fix-bug');
  assert.ok(mission.log.some(entry => /Step 1 started \(claude, attempt 1, run 2\)/.test(entry.text)), 'a retry shows as a second run');
  assert.equal(mission.steps[0]!.runs, 2);
  await f.missions.tick();
  assert.deepEqual(timeouts, [25 * 60_000, 20 * 60_000], 'the planner\'s verification times are used');
  assert.equal(f.missions.find('fix-bug').state, 'done');
});
