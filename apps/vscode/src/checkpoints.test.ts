import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { Checkpoints, CHECKPOINT_LIMITS, checkpointBudget, type CheckpointLimits } from './checkpoints.js';
import { testGit } from './fixtures/git.js';
const exec = promisify(execFile);
async function fixture(t: { after(fn: () => Promise<void>): void }, limits?: Partial<CheckpointLimits>) {
  const base = await mkdtemp(join(tmpdir(), 'jarvis-checkpoints-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'repo'), storage = join(base, 'storage'), locks = join(base, 'locks');
  await mkdir(cwd); await testGit(['init', cwd]);
  const directory = join(storage, 'checkpoints', createHash('sha256').update(cwd).digest('hex'));
  return { cwd, storage, locks, directory, checkpoints: new Checkpoints(cwd, storage, locks, { ...CHECKPOINT_LIMITS, ...limits }),
    write: (name: string, text: string | Buffer) => writeFile(join(cwd, name), text),
    /** Staged files count as unchanged: Git already holds their contents. */
    stage: (...names: string[]) => testGit(['-C', cwd, 'add', ...names]),
    manifest: async (id: string) => JSON.parse(await readFile(join(directory, id + '.json'), 'utf8')),
    blobs: () => readdir(join(directory, 'blobs')) };
}
test('checkpoint restores selected added/deleted/modified files to the dirty baseline without changing Git history', async t => {
  const f = await fixture(t);
  await f.write('a.ts', 'original'); await f.write('deleted.ts', 'keep');
  await testGit(['-C', f.cwd, 'add', 'a.ts', 'deleted.ts']);
  await f.write('a.ts', 'my uncommitted edit');
  const beforeIndex = await testGit(['-C', f.cwd, 'ls-files', '--stage']);
  const run = await f.checkpoints.begin('Fix code'); assert.ok(run);
  await f.write('a.ts', 'agent edit'); await f.write('added.ts', 'new'); await rm(join(f.cwd, 'deleted.ts')); await run.finish();
  const item = (await f.checkpoints.list())[0]!;
  const review = await new Checkpoints(f.cwd, f.storage, f.locks).review(item.id);
  assert.deepEqual(review.changes.map(c => [c.path, c.kind]).sort(), [['a.ts','modified'],['added.ts','added'],['deleted.ts','deleted']]);
  await assert.rejects(f.checkpoints.restore(item.id, ['a.ts'], false), /confirm/);
  await f.checkpoints.restore(item.id, ['a.ts','deleted.ts'], true);
  assert.equal(await readFile(join(f.cwd,'a.ts'),'utf8'), 'my uncommitted edit');
  assert.equal(await readFile(join(f.cwd,'added.ts'),'utf8'), 'new', 'unselected additions remain');
  assert.equal(await readFile(join(f.cwd,'deleted.ts'),'utf8'), 'keep');
  await f.checkpoints.restore(item.id, ['added.ts'], true);
  await assert.rejects(readFile(join(f.cwd,'added.ts')), /ENOENT/);
  assert.equal((await testGit(['-C', f.cwd, 'ls-files', '--stage'])).stdout, beforeIndex.stdout);
});
test('later edits reject the entire selection before any restore; path traversal and symlink replacements are refused', async t => {
  const f = await fixture(t); await f.write('a.ts', 'a'); await f.write('b.ts', 'b');
  const run = await f.checkpoints.begin('change'); await f.write('a.ts','changed a'); await f.write('b.ts','changed b'); await run!.finish();
  const id = (await f.checkpoints.list())[0]!.id; await f.write('b.ts','my later edit');
  await assert.rejects(f.checkpoints.restore(id,['a.ts','b.ts'],true), /changed after/);
  assert.equal(await readFile(join(f.cwd,'a.ts'),'utf8'), 'changed a');
  await assert.rejects(f.checkpoints.restore(id,['../outside'],true), /Select only/);
  await rm(join(f.cwd,'a.ts')); await symlink(join(f.cwd,'b.ts'),join(f.cwd,'a.ts'));
  await assert.rejects(f.checkpoints.restore(id,['a.ts'],true), /regular files/);
  assert.equal(await readFile(join(f.cwd,'b.ts'),'utf8'), 'my later edit');
});
test('overlapping hosts share run leases and never offer blanket restore', async t => {
  const f = await fixture(t); await f.write('a.ts','a');
  const other = new Checkpoints(f.cwd,join(f.storage,'other'),f.locks);
  const a = await f.checkpoints.begin('A'); const b = await other.begin('B');
  await f.write('a.ts','changed'); await a!.finish();
  const id = (await f.checkpoints.list())[0]!.id;
  await assert.rejects(f.checkpoints.restore(id,['a.ts'],true), /Finish or stop/);
  await b!.finish();
  assert.equal((await f.checkpoints.review(id)).checkpoint.overlap,true);
  await assert.rejects(f.checkpoints.restore(id,['a.ts'],true), /overlapping/);
});
test('ignored files, secrets, symlinks and oversized files stay excluded; over-budget totals use visible bounded coverage', async t => {
  const f = await fixture(t, { bytes: 3_000_000 });
  await f.write('.gitignore','ignored/\n'); await mkdir(join(f.cwd,'ignored')); await f.write('ignored/key','private');
  await f.write('.env','TOKEN=secret'); await f.write('large.bin',Buffer.alloc(1_000_001)); await f.write('a.ts','a');
  await symlink(join(f.cwd,'.env'),join(f.cwd,'link'));
  const run = await f.checkpoints.begin('coverage'); await run!.finish(); const id = (await f.checkpoints.list())[0]!.id;
  assert.deepEqual((await f.checkpoints.review(id)).skipped.sort(),['.env','large.bin','link']);
  for(let i=0;i<11;i++) await f.write('data'+i+'.bin',Buffer.alloc(950_000, i));
  const large = await f.checkpoints.begin('large workspace'); assert.ok(large);
  assert.equal(large.coverage.limited, true); assert.ok(large.coverage.excluded > 3);
  await f.write('a.ts', 'changed source'); await large.finish();
  const review = await f.checkpoints.review(large.id);
  assert.equal(review.checkpoint.limited, true);
  assert.ok(review.changes.some(change => change.path === 'a.ts'), 'source is protected ahead of binary assets');
  const saved = await f.manifest(large.id);
  for (const tree of [saved.before, saved.after]) {
    assert.ok(Object.values(tree).reduce((total: number, file: any) => total + file.size, 0) <= 3_000_000, 'the byte budget holds');
    assert.ok(Object.values(tree).every((file: any) => file.bytes === undefined), 'contents live in the shared store, not the manifest');
  }
  await f.checkpoints.restore(large.id, ['a.ts'], true); assert.equal(await readFile(join(f.cwd, 'a.ts'), 'utf8'), 'a');
});
test('non-Git folders have no automatic checkpoint rather than a misleading partial snapshot', async t => {
  const f = await fixture(t); await rm(join(f.cwd,'.git'),{recursive:true});
  assert.equal(await f.checkpoints.begin('not a repo'),undefined);
});

test('file-count capacity produces a bounded, clearly limited checkpoint instead of blocking the task', async t => {
  const f = await fixture(t, { files: 50 });
  for (let i=0;i<60;i++) await f.write('file-'+String(i).padStart(4,'0')+'.ts','x');
  await f.write('z-critical.ts','committed'); await f.stage('.');
  // Last alphabetically and the largest file, but the one with uncommitted work.
  await f.write('z-critical.ts','dirty source not yet in Git');
  const run=await f.checkpoints.begin('many files'); assert.ok(run);
  assert.equal(run.coverage.captured,50); assert.equal(run.coverage.excluded,11); assert.equal(run.coverage.limited,true);
  await f.write('z-critical.ts','agent edit'); await run.finish();
  const review=await f.checkpoints.review(run.id); assert.equal(review.checkpoint.complete,true);
  assert.equal(review.skipped.length,11); assert.ok(!review.skipped.includes('z-critical.ts'));
  await assert.rejects(f.checkpoints.restore(run.id,[review.skipped[0]!],true),/Select only/);
  await f.checkpoints.restore(run.id,['z-critical.ts'],true);
  assert.equal(await readFile(join(f.cwd,'z-critical.ts'),'utf8'),'dirty source not yet in Git');
});

test('files excluded before a task never become false additions when capacity becomes available afterward', async t => {
  const f = await fixture(t, { bytes: 10_000_000 });
  for(let i=0;i<11;i++) await f.write('asset'+String(i).padStart(2,'0')+'.bin',Buffer.alloc(950_000, i));
  const run=await f.checkpoints.begin('limited baseline'); assert.ok(run); assert.equal(run.coverage.limited,true);
  const excluded='asset10.bin';
  for(let i=0;i<10;i++) await rm(join(f.cwd,'asset'+String(i).padStart(2,'0')+'.bin'));
  await f.write(excluded,Buffer.from('changed but originally excluded')); await run.finish();
  const review=await f.checkpoints.review(run.id);
  assert.ok(review.skipped.includes(excluded)); assert.ok(!review.changes.some(change=>change.path===excluded));
  await assert.rejects(f.checkpoints.restore(run.id,[excluded],true),/Select only/);
  assert.equal(await readFile(join(f.cwd,excluded),'utf8'),'changed but originally excluded');
});

test('review labels truncated previews, invalid UTF-8 and permission-only changes honestly', async t => {
  const f = await fixture(t);
  await f.write('long.ts', 'x'.repeat(45_000)); await f.write('encoding.bin', Buffer.from([0xff, 0xfe]));
  await f.write('mode.ts', 'unchanged text'); await chmod(join(f.cwd, 'mode.ts'), 0o644);
  const run = await f.checkpoints.begin('review metadata'); assert.ok(run);
  await f.write('long.ts', 'x'.repeat(45_000) + ' changed beyond preview');
  await f.write('encoding.bin', Buffer.from([0xff, 0xfd]));
  if (process.platform !== 'win32') await chmod(join(f.cwd, 'mode.ts'), 0o755);
  await run.finish();
  const review = await f.checkpoints.review(run.id);
  const long = review.changes.find(change => change.path === 'long.ts')!;
  assert.equal(long.truncated, true); assert.equal(long.before?.length, 40_000); assert.equal(long.after?.length, 40_000);
  const binary = review.changes.find(change => change.path === 'encoding.bin')!;
  assert.equal(binary.binary, true); assert.equal(binary.before, undefined); assert.equal(binary.after, undefined);
  if (process.platform !== 'win32') {
    const mode = review.changes.find(change => change.path === 'mode.ts')!;
    assert.equal(mode.before, mode.after); assert.equal(mode.beforeMode, 0o644); assert.equal(mode.afterMode, 0o755);
  }
  await f.checkpoints.restore(run.id, ['long.ts'], true);
  assert.equal((await readFile(join(f.cwd, 'long.ts'), 'utf8')).length, 45_000, 'restore uses the full snapshot');
});

test('the default budget is 64 MB and 10,000 files, with 1 MB per file, and the warning states it', () => {
  assert.deepEqual(CHECKPOINT_LIMITS, { bytes: 64_000_000, files: 10_000, fileBytes: 1_000_000 });
  assert.equal(checkpointBudget(), '64 MB / 10,000-file');
});

test('over budget: uncommitted work first, then source before other files and binaries, smallest first; files that cannot fit are never read', async t => {
  const f = await fixture(t, { bytes: 1_000 });
  await f.write('a-big.ts', 'a'.repeat(600)); await f.write('b-small.ts', 'b'.repeat(100)); await f.write('c-mid.ts', 'c'.repeat(500));
  await f.write('notes.md', 'n'.repeat(100)); await f.write('img.png', Buffer.alloc(50, 1)); await f.write('y-dirty.md', 'committed');
  await f.stage('.');
  await f.write('y-dirty.md', 'y'.repeat(300));
  // Too large for what is left of the budget. Unreadable, so reading it would fail the whole snapshot.
  const unreadable = process.platform !== 'win32' && process.getuid?.() !== 0;
  await f.write('zz-large.ts', 'z'.repeat(5_000)); if (unreadable) await chmod(join(f.cwd, 'zz-large.ts'), 0o000);
  t.after(() => chmod(join(f.cwd, 'zz-large.ts'), 0o644).catch(() => {}));
  const run = await f.checkpoints.begin('over budget'); assert.ok(run);
  assert.deepEqual(run.coverage, { captured: 4, excluded: 3, limited: true });
  assert.deepEqual(Object.keys((await f.manifest(run.id)).before).sort(), ['b-small.ts', 'c-mid.ts', 'notes.md', 'y-dirty.md'],
    'the changed file comes first; smaller source beats alphabetical order; leftover room still takes small files');
  // A new file during the task must not push out a file the before-snapshot protected.
  await f.write('c-mid.ts', 'C'.repeat(500)); await f.write('new.ts', 'w'.repeat(900)); await run.finish();
  const saved = await f.manifest(run.id);
  assert.deepEqual(Object.keys(saved.after).sort(), Object.keys(saved.before).sort());
  const review = await f.checkpoints.review(run.id);
  assert.deepEqual(review.changes.map(change => change.path), ['c-mid.ts']);
  assert.deepEqual(review.skipped.sort(), ['a-big.ts', 'img.png', 'new.ts', 'zz-large.ts']);
  await f.checkpoints.restore(run.id, ['c-mid.ts'], true);
  assert.equal(await readFile(join(f.cwd, 'c-mid.ts'), 'utf8'), 'c'.repeat(500));
});

test('each file version is stored once across snapshots and tasks, and versions only pruned checkpoints used are deleted', async t => {
  const f = await fixture(t);
  await f.write('a.ts', 'a0'); await f.write('b.ts', 'b');
  const first = await f.checkpoints.begin('first'); await f.write('a.ts', 'a1'); await first!.finish();
  assert.equal((await f.blobs()).length, 3, 'a0, a1 and b: the unchanged file is shared by both snapshots');
  const second = await f.checkpoints.begin('second'); await second!.finish();
  assert.equal((await f.blobs()).length, 3, 'a task that changes nothing stores nothing new');
  for (let i = 2; i < 14; i++) { const run = await f.checkpoints.begin('edit ' + i); await f.write('a.ts', 'a' + i); await run!.finish(); }
  const kept = await f.checkpoints.list(); assert.equal(kept.length, 10);
  const used = new Set<string>();
  for (const { id } of kept) for (const tree of Object.values((await f.manifest(id)) as Record<string, unknown>).filter(value => value && typeof value === 'object' && !Array.isArray(value)) as Record<string, { hash: string }>[]) {
    for (const file of Object.values(tree)) used.add(file.hash);
  }
  assert.deepEqual((await f.blobs()).sort(), [...used].sort(), 'exactly the versions the retained checkpoints use');
  assert.ok(!(await f.blobs()).includes(createHash('sha256').update('a0').digest('hex')), 'the oldest version went with its checkpoint');
});

test('checkpoints saved with inline contents before the shared store still review and restore', async t => {
  const f = await fixture(t);
  await f.write('a.ts', 'before');
  const run = await f.checkpoints.begin('legacy'); await f.write('a.ts', 'after'); await run!.finish();
  const saved = await f.manifest(run!.id);
  for (const tree of [saved.before, saved.after]) for (const file of Object.values(tree) as { hash: string; size?: number; bytes?: string }[]) {
    file.bytes = (await readFile(join(f.directory, 'blobs', file.hash))).toString('base64'); delete file.size;
  }
  await writeFile(join(f.directory, run!.id + '.json'), JSON.stringify(saved));
  for (const name of await f.blobs()) await rm(join(f.directory, 'blobs', name));
  const review = await f.checkpoints.review(run!.id);
  assert.deepEqual(review.changes.map(change => [change.path, change.before, change.after]), [['a.ts', 'before', 'after']]);
  await f.checkpoints.restore(run!.id, ['a.ts'], true);
  assert.equal(await readFile(join(f.cwd, 'a.ts'), 'utf8'), 'before');
});

test('a stored version that was altered or removed fails the integrity check instead of restoring wrong contents', async t => {
  const f = await fixture(t);
  await f.write('a.ts', 'before');
  const run = await f.checkpoints.begin('tamper'); await f.write('a.ts', 'after'); await run!.finish();
  await writeFile(join(f.directory, 'blobs', createHash('sha256').update('before').digest('hex')), 'tampered');
  await assert.rejects(f.checkpoints.restore(run!.id, ['a.ts'], true), /integrity/);
  assert.equal(await readFile(join(f.cwd, 'a.ts'), 'utf8'), 'after');
});
