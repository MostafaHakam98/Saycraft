import { JarvisPanel } from '../../../vscode/src/panel.js';
import type { Platform } from '../../../vscode/src/platform.js';
import { UsageLimitReached, type Agent, type AgentId } from '../../../vscode/src/agents/types.js';
import { TurnWatcher, type TurnEvent } from '../turns.js';
import type { RoutineSession } from './controller.js';
import type { SessionTask } from './routines.js';

/** A separate chat and agent session, so hourly checks never change the project or agent in the visible window. */
export function routineSession(task: SessionTask, platform: Platform, ceiling: () => 'ask' | 'auto', activity: (busy: boolean, waiting: boolean) => void,
  agents?: Record<AgentId, Agent>): RoutineSession {
  const listeners = new Set<(event: TurnEvent) => void>();
  let finished: Extract<TurnEvent, { type: 'finished' }> | undefined;
  const id = `routine-${task.id}`;
  let changed = () => {};
  // A saved routine is already an explicit task. Re-enhancing it hourly spends quota and can change its meaning.
  const settings: Platform['settings'] = {
    get: <T>(key: string, fallback: T): T => key === 'refinePrompts' ? 'off' as T : platform.settings.get(key, fallback),
    update: (key, value) => platform.settings.update(key, value), onDidChange: listener => platform.settings.onDidChange(listener),
  };
  const panel = new JarvisPanel({ ...platform, settings, workRecovery: false }, () => changed(), undefined, agents);
  changed = () => activity(panel.busy, panel.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending'));
  const watcher = new TurnWatcher(event => { if (event.type === 'finished') finished = event; for (const listener of listeners) listener(event); });
  const subscription = panel.observe(message => watcher.observe(id, message));
  return {
    workspace: {
      chats: () => [{ id, title: task.name, busy: panel.busy, queued: panel.queued, waiting: panel.transcript.some(entry => entry.kind === 'ask' && entry.state === 'pending'), agent: task.agent, mode: task.mode }],
      create: () => id, send: (_id, text, request) => panel.sendRemote(text, request), handle: (_id, message) => panel.handle(message),
    },
    observe(listener) { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; },
    async run(signal) {
      signal.throwIfAborted();
      await panel.handle({ type: 'ready' });
      await panel.handle({ type: 'newConversation' });
      await panel.handle({ type: 'agent', agent: task.agent });
      await panel.handle({ type: 'mode', mode: task.mode });
      const stop = () => { void panel.handle({ type: 'stop' }); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        signal.throwIfAborted();
        await panel.sendRemote(task.prompt, { via: 'telegram', ...(task.mode === 'full' ? { modeCeiling: 'full' as const, unattended: true, ...(task.allow ? { allow: task.allow } : {}) } : { modeCeiling: ceiling() }) });
        signal.throwIfAborted();
        if (!finished) throw new Error('The routine produced no completion status.');
        if (finished.outcome !== 'done') {
          const message = finished.error ?? `Routine ${finished.outcome}.`;
          // The chat keeps a refused request queued for the reset; this session ends instead, so callers can pace or switch provider.
          const resumesAt = panel.remoteState?.queueResumesAt;
          if (resumesAt || /\busage limit\b/i.test(message)) throw new UsageLimitReached(message, resumesAt);
          throw new Error(message);
        }
        return finished.replies.join('\n\n') || 'Done. No written changes or updates were reported.';
      } finally { signal.removeEventListener('abort', stop); }
    },
    usage: () => panel.remoteState?.usage,
    dispose() { subscription.dispose(); panel.dispose(); listeners.clear(); activity(false, false); },
  };
}
