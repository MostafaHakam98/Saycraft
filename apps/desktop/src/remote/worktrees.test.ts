import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseFor, changes, excluding, parseWorktrees, snapshot, statusPaths, type WorktreeState } from './worktrees.js';

const LIST = 'worktree /repo\nHEAD aaa\nbranch refs/heads/FT-leaves-HA\n\nworktree /repo/.claude/worktrees/forms\nHEAD bbb\nbranch refs/heads/FT-forms-HA\n\n'
  + 'worktree /repo/.claude/worktrees/old\nHEAD ccc\ndetached\nprunable gitdir file points to non-existent location\n\nworktree /tmp/preview\nHEAD ddd\ndetached\n';

test('worktree listings and status lines parse into paths, heads and branches', () => {
  assert.deepEqual(parseWorktrees(LIST), [
    { path: '/repo', head: 'aaa', branch: 'FT-leaves-HA' }, { path: '/repo/.claude/worktrees/forms', head: 'bbb', branch: 'FT-forms-HA' }, { path: '/tmp/preview', head: 'ddd' }]);
  assert.deepEqual(statusPaths(' M src/a.ts\n D services/uploads/x.pdf\n?? new.ts\nR  old.ts -> renamed.ts\n'), ['src/a.ts', 'services/uploads/x.pdf', 'new.ts', 'renamed.ts']);
  assert.deepEqual(excluding([]), []);
  assert.deepEqual(excluding(['a b.ts']), ['--', '.', ':(exclude,literal)a b.ts']);
});

test('changes name the worktree the work landed in, keep earlier dirt apart, and include worktrees created meanwhile', () => {
  const before: WorktreeState[] = [{ path: '/repo', head: 'aaa', branch: 'FT-leaves-HA', dirty: ['services/uploads/x.pdf'] }, { path: '/repo/wt/forms', head: 'bbb', branch: 'FT-forms-HA', dirty: [] }];
  const after: WorktreeState[] = [{ path: '/repo', head: 'aaa', dirty: ['services/uploads/x.pdf'] }, { path: '/repo/wt/forms', head: 'b2', branch: 'FT-forms-HA', dirty: ['src/forms.ts'] },
    { path: '/repo/wt/threads', head: 'b2', branch: 'FT-threads-HA', dirty: [] }];
  assert.deepEqual(changes(before, after), [
    { path: '/repo/wt/forms', branch: 'FT-forms-HA', from: 'bbb', to: 'b2', created: false, moved: true, added: ['src/forms.ts'], before: [] },
    { path: '/repo/wt/threads', branch: 'FT-threads-HA', from: '', to: 'b2', created: true, moved: false, added: [], before: [] }]);
  assert.deepEqual(changes(before, before), [], 'nothing changed, nothing reported; the earlier deletion is not the item\'s');
});

test('a snapshot reads every worktree, and a new worktree is diffed against the snapshot head it descends from', async () => {
  const calls: string[] = [];
  const git = async (args: string[], cwd: string) => {
    calls.push(`${cwd}: ${args.join(' ')}`);
    if (args[0] === 'worktree') return LIST;
    if (args[0] === 'rev-parse') return cwd === '/repo' ? 'aaa\n' : cwd.endsWith('forms') ? 'bbb\n' : 'ddd\n';
    if (args[0] === 'status') return cwd === '/repo' ? ' D services/uploads/x.pdf\n' : '';
    if (args[0] === 'merge-base') { if (args[2] === 'bbb') return ''; throw new Error('not an ancestor'); }
    if (args[0] === 'rev-list') return '2\n';
    return '';
  };
  const states = await snapshot(git, '/repo');
  assert.deepEqual(states.map(state => [state.path, state.head, state.branch, state.dirty]), [
    ['/repo', 'aaa', 'FT-leaves-HA', ['services/uploads/x.pdf']], ['/repo/.claude/worktrees/forms', 'bbb', 'FT-forms-HA', []], ['/tmp/preview', 'ddd', undefined, []]]);
  assert.equal(await baseFor(git, { path: '/repo/wt/threads', from: '', to: 'b9', created: true, moved: false, added: [], before: [] }, states), 'bbb');
  assert.equal(await baseFor(git, { path: '/repo', from: 'aaa', to: 'a2', created: false, moved: true, added: [], before: [] }, states), 'aaa');
});
