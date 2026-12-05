import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CatchupService } from './service.js';
import { claudeFolder } from './collect.js';
import { testGit } from '../fixtures/git.js';

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => testGit(['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
const receipt = (project: string, open: string) => `Work done.\n\n**Handoff · ${project}** · ✅ Completed\n\n- **Changed:** Added checkout\n- **Checks:** \`npm test\` passed (reported)\n- **State:** main, clean\n- **Open:** ${open}\n- **Next:** Choose sandbox or live\n- **Evidence:** \`src/checkout.ts\``;

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'catchup-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shop = join(root, 'shop'); const notes = join(root, 'notes');
  for (const repo of [shop, notes]) {
    await mkdir(repo); await testGit(['init', '-q', repo]);
    await writeFile(join(repo, 'README.md'), 'hello\n'); await git(repo, 'add', '.'); await git(repo, 'commit', '-qm', 'Initial');
  }
  const home = join(root, 'home'); const storage = join(root, 'storage');
  // A Claude Code session for the shop, with a receipt directing a decision to the owner.
  const claude = join(home, '.claude', 'projects', claudeFolder(shop));
  await mkdir(claude, { recursive: true });
  const lines = [
    { type: 'user', cwd: shop, sessionId: 'claude-1', uuid: 'u1', message: { role: 'user', content: 'Build the checkout flow' } },
    { type: 'assistant', cwd: shop, sessionId: 'claude-1', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: receipt('shop', 'Owner to choose the payment mode') }] } },
  ];
  await writeFile(join(claude, 'claude-1.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  // The same session archived by Jarvis: one conversation, two copies.
  const archive = join(storage, 'chats', createHash('sha256').update(shop).digest('hex'));
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, 'jarvis-1.json'), JSON.stringify({ format: 'jarvis-chat', version: 1, id: 'jarvis-1', title: 'Checkout', workspace: shop, agent: 'claude', updatedAt: Date.now(), source: 'jarvis',
    conversation: { id: 'claude-1', title: 'Checkout' }, entries: [{ kind: 'user', id: 'u', text: 'Build the checkout flow', attachments: [] }, { kind: 'assistant', id: 'a', text: receipt('shop', 'Owner to choose the payment mode') }] }));
  // An empty chat is not evidence.
  await writeFile(join(archive, 'empty.json'), JSON.stringify({ format: 'jarvis-chat', version: 1, id: 'empty', title: 'New conversation', workspace: shop, agent: 'codex', updatedAt: Date.now(), source: 'jarvis', entries: [] }));
  // A smoke-test workspace must never be offered.
  const smoke = join(root, 'jarvis-workspace-123'); await mkdir(smoke);
  const service = (folder = shop) => new CatchupService({ storage, archiveRoot: join(storage, 'chats'), folder: { path: folder, name: 'shop' }, canOpenOther: true, home,
    claudeRoot: join(home, '.claude'), codexRoot: join(home, '.codex'), skillConfig: join(home, 'none.json') });
  return { root, shop, notes, home, storage, smoke, service };
}

test('first open offers choices; following takes a deterministic first look with grouped copies and decisions', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  const onboarding = await catchup.open();
  assert.equal(onboarding.id, 'onboarding');
  assert.equal(onboarding.onboarding?.current?.path, f.shop);
  assert.ok(onboarding.onboarding!.suggestions.every(item => !item.path.includes('jarvis-workspace-')));
  await assert.rejects(catchup.follow([f.smoke]), /smoke/);
  const snapshot = await catchup.follow([f.shop, f.notes]);
  assert.equal(snapshot.cards.length, 2);
  const shop = snapshot.cards.find(card => card.path === f.shop)!;
  assert.equal(shop.label, 'choice');
  assert.equal(shop.baseline, 'first look');
  assert.equal(shop.current, true);
  assert.equal(shop.next?.text, 'Choose sandbox or live');
  const session = shop.evidence.find(item => item.kind === 'session')!;
  assert.match(session.text, /1 copy grouped/);
  assert.equal(snapshot.cards[snapshot.primary!]!.path, f.shop);
  assert.equal(snapshot.coverage.find(row => row.source === 'Codex sessions')!.status, 'unavailable');
  // Reopening goes straight to the review.
  assert.notEqual((await f.service().open()).id, 'onboarding');
});

test('acknowledging stores the captured state: edits after collection stay new, and stale snapshots never win', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  const first = await catchup.follow([f.notes]);
  const id = first.cards[0]!.id;
  await writeFile(join(f.notes, 'README.md'), 'draft one\n');
  const second = await catchup.refresh();
  // Work lands while the user reads the second snapshot.
  await writeFile(join(f.notes, 'README.md'), 'draft two\n');
  const acknowledged = await catchup.acknowledge(second.id, [id]);
  assert.deepEqual(acknowledged.acknowledged, [id]);
  assert.equal(acknowledged.snapshot.cards[0]!.changed, false);
  assert.equal(acknowledged.snapshot.id, second.id, 'acknowledging re-reads the same evidence, it does not re-collect');
  const third = await catchup.refresh();
  assert.equal(third.cards[0]!.changed, true, 'the same file edited again after the snapshot is still new');
  assert.match(third.cards[0]!.delta.join(' '), /edited again/);
  await catchup.acknowledge(third.id, [id]);
  const stale = await catchup.acknowledge(first.id, [id]);
  assert.deepEqual(stale.kept, [id]);
  assert.equal((await catchup.refresh()).cards[0]!.changed, false);
  // A second window acknowledging concurrently merges instead of overwriting.
  const other = f.service(f.notes);
  await writeFile(join(f.notes, 'b.md'), 'x\n');
  const [mine, theirs] = await Promise.all([catchup.refresh(), other.refresh()]);
  await Promise.all([catchup.acknowledge(mine.id, [id]), other.acknowledge(theirs.id, [id])]);
  const ledger = JSON.parse(await readFile(join(f.storage, 'catchup', 'ledger.json'), 'utf8'));
  assert.equal(ledger.revision >= 6, true);
  assert.equal(Object.keys(ledger.seen).length, 1);
});

test('new commits since the acknowledged HEAD are listed; parking, pinning and notes persist', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  const first = await catchup.follow([f.notes, f.shop]);
  const notes = first.cards.find(card => card.path === f.notes)!.id;
  await catchup.acknowledge(first.id, [notes]);
  await writeFile(join(f.notes, 'plan.md'), 'plan\n'); await git(f.notes, 'add', '.'); await git(f.notes, 'commit', '-qm', 'Write the plan');
  const second = await catchup.refresh();
  const card = second.cards.find(item => item.id === notes)!;
  assert.deepEqual(card.delta, ['1 new commit: Write the plan']);
  const pinned = await catchup.pin(second.id, notes, true);
  assert.equal(pinned.cards[0]!.id, notes);
  const parked = await catchup.park(second.id, notes, 'change');
  assert.ok(parked.cards.find(item => item.id === notes)!.parked);
  assert.equal(parked.cards.find(item => item.id === notes)!.pinned, false);
  const noted = await catchup.edit(second.id, notes, { purpose: 'Planning notes for the shop launch' });
  assert.equal(noted.cards.find(item => item.id === notes)!.recall[0]!.text, 'Planning notes for the shop launch');
  // New activity ends "until something changes" parking.
  await writeFile(join(f.notes, 'plan.md'), 'plan v2\n');
  assert.equal((await catchup.refresh()).cards.find(item => item.id === notes)!.parked, undefined);
});

test('the resume packet is a reviewed draft for the right chat; other projects open in their own window', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  const snapshot = await catchup.follow([f.shop, f.notes]);
  const shop = snapshot.cards.find(card => card.path === f.shop)!;
  const packet = await catchup.packet(snapshot.id, shop.id);
  assert.equal(packet.current, true);
  assert.equal(packet.archiveId, 'jarvis-1');
  assert.match(packet.text, /not verified/);
  await writeFile(join(f.shop, 'x.txt'), 'x'); await git(f.shop, 'add', '.'); await git(f.shop, 'commit', '-qm', 'Move on');
  assert.ok((await catchup.packet(snapshot.id, shop.id)).headChanged);
  const notes = snapshot.cards.find(card => card.path === f.notes)!;
  assert.equal((await catchup.packet(snapshot.id, notes.id)).current, false);
});

test('a damaged ledger is reported, never silently reset; old sessions outside the window are ignored', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  await catchup.follow([f.shop]);
  const old = join(f.home, '.claude', 'projects', claudeFolder(f.shop), 'claude-1.jsonl');
  const past = new Date(Date.now() - 40 * 86_400_000);
  await utimes(old, past, past);
  const snapshot = await catchup.refresh();
  assert.equal(snapshot.cards[0]!.evidence.filter(item => item.kind === 'session').length, 1, 'only the Jarvis archive remains in the window');
  await writeFile(join(f.storage, 'catchup', 'ledger.json'), '{ broken');
  await assert.rejects(catchup.refresh(), /damaged/);
  assert.equal(await readFile(join(f.storage, 'catchup', 'ledger.json'), 'utf8'), '{ broken');
});

test('a followed repository cannot run its own fsmonitor command during collection', async t => {
  const f = await fixture(t);
  const marker = join(f.root, 'fsmonitor-ran');
  const hook = join(f.root, 'hook.sh');
  await writeFile(hook, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  await git(f.notes, 'config', 'core.fsmonitor', hook);
  await f.service().follow([f.notes]);
  await assert.rejects(readFile(marker), /ENOENT/);
});

test('done, undo, priority, board placement and the Done drop all go through the ledger', async t => {
  const f = await fixture(t);
  const catchup = f.service();
  const snapshot = await catchup.follow([f.shop, f.notes]);
  const shop = snapshot.cards.find(card => card.path === f.shop)!;
  assert.equal(shop.label, 'choice');
  const keys = shop.timeline[0]!.actions.map(action => action.key);
  assert.equal(keys.length, 2);
  // Unknown keys never reach the ledger.
  const ignored = await catchup.done(snapshot.id, [`${'f'.repeat(32)}:next`]);
  assert.equal(ignored.cards.find(card => card.id === shop.id)!.label, 'choice');
  const done = await catchup.done(snapshot.id, keys);
  const after = done.cards.find(card => card.id === shop.id)!;
  assert.notEqual(after.label, 'choice');
  assert.equal(after.next, undefined);
  // It survives a refresh, and Undo brings the decision back.
  assert.notEqual((await catchup.refresh()).cards.find(card => card.id === shop.id)!.label, 'choice');
  const fresh = await catchup.refresh();
  const undone = await catchup.done(fresh.id, keys, true);
  assert.equal(undone.cards.find(card => card.id === shop.id)!.label, 'choice');
  // Priority and placement.
  const ordered = await catchup.orderActions(undone.id, [keys[1]!, keys[0]!]);
  assert.deepEqual(ordered.actions.map(action => action.key), [keys[1], keys[0]]);
  const notes = ordered.cards.find(card => card.path === f.notes)!;
  const placed = await catchup.place(ordered.id, notes.id, shop.id);
  assert.deepEqual(placed.order, [notes.id, shop.id]);
  // Dropping on Done ticks its actions and marks it seen.
  const cleared = await catchup.clear(placed.id, shop.id);
  const card = cleared.snapshot.cards.find(item => item.id === shop.id)!;
  assert.deepEqual(cleared.acknowledged, [shop.id]);
  assert.equal(card.changed, false);
  assert.equal(card.doneCount, 2);
  const ledger = JSON.parse(await readFile(join(f.storage, 'catchup', 'ledger.json'), 'utf8'));
  assert.equal(Object.keys(ledger.done).length, 2);
});
