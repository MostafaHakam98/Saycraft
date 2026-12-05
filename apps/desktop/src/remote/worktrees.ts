/**
 * Where an Autopilot item's work actually happened. Agents often work in a Git worktree (one per stacked branch) rather
 * than in the main checkout, so Autopilot records every worktree's HEAD, branch and uncommitted paths when an item starts
 * and compares them when it ends. Reviews and commits then use the worktree that changed, and never sweep up changes that
 * were already there before the item started.
 */
export type Git = (args: string[], cwd: string) => Promise<string>;
export interface WorktreeState { path: string; head: string; branch?: string; dirty: string[] }
/** from: the HEAD at the snapshot ('' for a worktree created during the item). before: paths already uncommitted then. */
export interface WorktreeChange { path: string; branch?: string; from: string; to: string; created: boolean; moved: boolean; added: string[]; before: string[] }

const MAX_WORKTREES = 30; const MAX_PATHS = 400;

/** `git worktree list --porcelain`: one block per worktree; prunable and bare ones are left out. */
export function parseWorktrees(porcelain: string): { path: string; head: string; branch?: string }[] {
  const found: { path: string; head: string; branch?: string }[] = [];
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split('\n').map(line => line.trim()).filter(Boolean);
    const path = lines.find(line => line.startsWith('worktree '))?.slice(9);
    if (!path || lines.some(line => line === 'bare' || line.startsWith('prunable'))) continue;
    const head = lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? '';
    const branch = lines.find(line => line.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '');
    found.push({ path, head, ...(branch ? { branch } : {}) });
  }
  return found;
}
/** Paths from `git status --porcelain` (a rename keeps its new path). */
export function statusPaths(porcelain: string): string[] {
  return porcelain.split('\n').filter(line => line.trim()).map(line => line.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '').trim()).filter(Boolean);
}
/** Every worktree of the repository, the main checkout first. A worktree Git cannot read is left out; the main checkout never is. */
export async function snapshot(git: Git, root: string): Promise<WorktreeState[]> {
  let listed: { path: string; head: string; branch?: string }[] = [];
  try { listed = parseWorktrees(await git(['worktree', 'list', '--porcelain'], root)); } catch { /* main checkout only */ }
  const entries = [listed.find(item => item.path === root) ?? { path: root, head: '' }, ...listed.filter(item => item.path !== root).slice(0, MAX_WORKTREES - 1)];
  const states: WorktreeState[] = [];
  for (const entry of entries) {
    try {
      const head = (await git(['rev-parse', 'HEAD'], entry.path)).trim() || entry.head;
      // Without a worktree listing, ask the main checkout for its branch ("HEAD" means detached).
      const named = listed.length ? entry.branch : (await git(['rev-parse', '--abbrev-ref', 'HEAD'], entry.path).catch(() => '')).trim();
      const dirty = statusPaths(await git(['status', '--porcelain'], entry.path)).slice(0, MAX_PATHS);
      states.push({ path: entry.path, head, ...(named && named !== 'HEAD' ? { branch: named } : {}), dirty });
    } catch { if (entry.path === root) states.push({ path: root, head: entry.head, dirty: [] }); }
  }
  return states;
}
/** Worktrees whose HEAD moved, that gained uncommitted paths, or that were created since the snapshot. */
export function changes(before: WorktreeState[], after: WorktreeState[]): WorktreeChange[] {
  const result: WorktreeChange[] = [];
  for (const now of after) {
    const old = before.find(item => item.path === now.path);
    const previous = new Set(old?.dirty ?? []);
    const added = now.dirty.filter(path => !previous.has(path));
    const moved = !!old?.head && !!now.head && old.head !== now.head;
    if (old && !moved && !added.length) continue;
    result.push({ path: now.path, ...(now.branch ? { branch: now.branch } : {}), from: old?.head ?? '', to: now.head, created: !old, moved, added, before: [...previous] });
  }
  return result;
}
/**
 * The commit to diff a change against: its snapshot HEAD, or for a worktree created during the item the closest snapshot
 * HEAD it descends from (the branch it was cut from). Undefined when nothing fits.
 */
export async function baseFor(git: Git, change: WorktreeChange, before: WorktreeState[]): Promise<string | undefined> {
  if (change.from) return change.from;
  let best: { head: string; distance: number } | undefined;
  for (const head of [...new Set(before.map(item => item.head).filter(Boolean))]) {
    try {
      await git(['merge-base', '--is-ancestor', head, change.to], change.path);
      const distance = Number((await git(['rev-list', '--count', `${head}..${change.to}`], change.path)).trim());
      if (Number.isFinite(distance) && (!best || distance < best.distance)) best = { head, distance };
    } catch { /* not an ancestor */ }
  }
  return best?.head;
}
/** Pathspecs that keep paths changed before the item out of a diff or a commit. */
export function excluding(paths: string[]): string[] {
  return paths.length ? ['--', '.', ...paths.slice(0, MAX_PATHS).map(path => `:(exclude,literal)${path}`)] : [];
}
