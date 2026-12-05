import type { AgentId } from './agents/types.js';
import type { AutopilotDecisionView, AutopilotHostMessage, AutopilotItemView, AutopilotRequest, AutopilotSnapshot, AutopilotView as Autopilot } from './protocol.js';
import { DEFAULT_ANSWER_HOURS, DEFAULT_LIMITS, PRESETS, RULES, RULE_ACTIONS, presetOf, presetRules, type AutopilotDraft, type Preset, type ReadinessCheck, type RoadmapPreview, type RuleAction, type RuleKey } from '../../desktop/src/remote/autopilot-policy.js';

/**
 * The Autopilot pane: define an endpoint and a roadmap, choose when Jarvis comes back to you, start, and follow progress.
 * Every request goes to the host, which checks it again; the pane only renders the host's snapshot. Cards are keyed by
 * name and their sections repaint only when their data changes, so live updates never steal focus or collapse details.
 */
type Post = (message: AutopilotRequest) => void;
const AGENTS: AgentId[] = ['claude', 'codex', 'gemini'];
const NAME = /^[a-z0-9][a-z0-9-]{0,27}$/;
const title = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
  const item = document.createElement(tag); if (text) item.textContent = text; if (className) item.className = className; return item;
};
const button = (label: string, style = 'secondary', action?: () => void) => {
  const item = node('button', label, style); item.type = 'button'; if (action) item.addEventListener('click', action); return item;
};
const clock = (value: number) => {
  const date = new Date(value); const today = new Date().toDateString() === date.toDateString();
  return today ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const span = (ms: number) => { const minutes = Math.max(1, Math.round(ms / 60_000)); return minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.round(minutes / 6) / 10} h` : `${Math.round(minutes / 144) / 10} days`; };
const STATE: Record<Autopilot['state'], { label: string; tone: string }> = {
  draft: { label: 'Draft', tone: 'gray' }, running: { label: 'Running', tone: 'blue' }, paused: { label: 'Paused', tone: 'amber' }, stopped: { label: 'Stopped', tone: 'gray' }, done: { label: 'Done', tone: 'green' },
};
const ITEM: Record<AutopilotItemView['state'], { icon: string; label: string }> = {
  todo: { icon: '○', label: 'To do' }, active: { icon: '▶', label: 'Working' }, waiting: { icon: '⏸', label: 'Waiting for you' }, review: { icon: '◎', label: 'In review' },
  finishing: { icon: '◎', label: 'Finishing' }, done: { icon: '✓', label: 'Done' }, failed: { icon: '✗', label: 'Set aside' }, skipped: { icon: '↷', label: 'Skipped' },
};
const SOURCE: Record<AutopilotItemView['source'], string> = { roadmap: '', jarvis: 'Added by the agent', review: 'From review', endpoint: 'Endpoint fix' };

interface Template { id: string; label: string; hint: string; apply(form: Form): void }
interface Form {
  root: HTMLFormElement; title: HTMLElement; name: HTMLInputElement; repository: HTMLSelectElement; endpoint: HTMLTextAreaElement; acceptance: HTMLTextAreaElement; doneWhen: HTMLInputElement;
  source: { file: HTMLInputElement; here: HTMLInputElement }; roadmapFile: HTMLInputElement; section: HTMLInputElement; sections: HTMLDataListElement; preview: HTMLElement;
  roadmap: HTMLTextAreaElement; playbook: HTMLTextAreaElement; suggest: HTMLElement;
  notes: HTMLTextAreaElement; draft: HTMLButtonElement; draftOut: HTMLElement;
  agent: HTMLSelectElement; fallbacks: HTMLElement; reviewer: HTMLSelectElement; mode: HTMLSelectElement;
  preset: HTMLElement; presetHint: HTMLElement; rules: Map<RuleKey, HTMLSelectElement>; answerWithin: HTMLInputElement; whileWaiting: HTMLSelectElement; digest: HTMLInputElement; destinations: HTMLElement;
  commit: HTMLInputElement; branch: HTMLInputElement; afterItem: HTMLInputElement; pushBranches: HTMLInputElement;
  hours: HTMLInputElement; itemMinutes: HTMLInputElement; retries: HTMLInputElement; rounds: HTMLInputElement; reserve: HTMLInputElement;
  problem: HTMLElement; checks: HTMLElement; save: HTMLButtonElement; check: HTMLButtonElement; start: HTMLButtonElement;
}
interface Card {
  root: HTMLElement; name: HTMLElement; state: HTMLElement; meta: HTMLElement; now: HTMLElement; strip: HTMLElement; hold: HTMLElement; quota: HTMLElement;
  details: HTMLDetailsElement; roadmap: HTMLElement; log: HTMLElement; rules: HTMLElement; checks: HTMLElement;
  start: HTMLButtonElement; pause: HTMLButtonElement; stop: HTMLButtonElement; edit: HTMLButtonElement; remove: HTMLButtonElement;
  keys: Record<string, string>; confirm?: { button: HTMLButtonElement; timer: ReturnType<typeof setTimeout>; label: string } | undefined;
}

const TEMPLATES: Template[] = [
  { id: 'roadmap', label: 'Work through a roadmap', hint: 'A roadmap file in the repository. Jarvis follows it, ticks items off, adds missing work and reviews every item.', apply: form => {
    form.source.file.checked = true; form.roadmapFile.value ||= 'docs/roadmap.md'; setPreset(form, 'balanced');
    form.commit.checked = true; form.digest.value = '6';
    form.playbook.value ||= 'Follow the conventions in the repository\'s agent instructions (AGENTS.md, CLAUDE.md). Keep each change small and covered by tests. Reuse existing components and the design system rather than adding new patterns.';
  } },
  { id: 'endpoint', label: 'Reach an endpoint at work', hint: 'Gates where you act (merge on GitLab, an approval), interruptions handled by your instructions, questions answered within a set time.', apply: form => {
    form.source.here.checked = true; setPreset(form, 'balanced'); form.rules.get('failure')!.value = 'notify'; form.rules.get('roadmap')!.value = 'ask'; paintPreset(form);
    form.answerWithin.value = '8'; form.commit.checked = true;
    form.roadmap.value ||= '- [ ] First milestone\n- [ ] Gate: Merge the MR on GitLab (until `git fetch -q origin && git merge-base --is-ancestor HEAD origin/devel`)\n- [ ] Next milestone';
    form.playbook.value ||= 'Interruptions: if a tool shows a login, VPN, certificate or approval prompt, do not try to bypass it. Record it in your reply and continue with work that does not need it.\nIf a test is flaky, rerun it once; if it still fails and is unrelated to this item, note it and move on.\nNever change CI settings, credentials or protected branches.';
  } },
  { id: 'green', label: 'Make it green', hint: 'Keep going until the check passes: tests, a build or a linter. Hands-off with extra endpoint rounds.', apply: form => {
    form.source.here.checked = true; setPreset(form, 'hands-off'); form.doneWhen.value ||= 'npm test'; form.rounds.value = '4';
    form.endpoint.value ||= 'Every test passes on a clean checkout.';
    form.roadmap.value ||= '- [ ] Run the checks and list each failure with its first meaningful error\n- [ ] Fix the failures one area at a time, smallest proven cause first';
  } },
];
function setPreset(form: Form, preset: Preset) { const rules = presetRules(preset); for (const [key, select] of form.rules) select.value = rules[key]; paintPreset(form); }
function paintPreset(form: Form) {
  const rules = Object.fromEntries([...form.rules].map(([key, select]) => [key, select.value])) as Record<RuleKey, RuleAction>;
  const current = presetOf(rules);
  for (const chip of form.preset.querySelectorAll<HTMLButtonElement>('button')) chip.setAttribute('aria-pressed', String(chip.dataset.preset === current));
  form.presetHint.textContent = current === 'custom' ? 'Custom: your own choice per situation below.' : PRESETS.find(item => item.value === current)!.hint;
}

export class AutopilotView {
  readonly body = node('div', '', 'apBody');
  private readonly notice = node('p', '', 'apNotice');
  private readonly hero = node('section', '', 'apHero');
  private readonly heroTitle = node('h2', '', 'apHeroTitle');
  private readonly heroText = node('p', '', 'apHeroText');
  private readonly create = button('New Autopilot', 'primary');
  private readonly queue = node('section', '', 'apQueue');
  private readonly ready = node('section', '', 'apReady');
  private starter: { root: HTMLFormElement; repository: HTMLSelectElement; agent: HTMLSelectElement; want: HTMLTextAreaElement; go: HTMLButtonElement; status: HTMLElement } | undefined;
  private previewTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly list = node('div', '', 'apList');
  private readonly cards = new Map<string, Card>();
  private form: Form | undefined;
  private editing: string | undefined;
  private snapshot: AutopilotSnapshot | undefined;
  private pending: AutopilotRequest['action'] | undefined;
  private drafting = false;
  loaded = false;

  constructor(private readonly post: Post) {
    this.notice.setAttribute('role', 'status'); this.notice.hidden = true;
    const steps = node('ol', '', 'apSteps');
    for (const [head, text] of [['Say what you want done', 'One sentence is enough. Jarvis reads the repository and suggests the endpoint, roadmap, rules and limits.'],
      ['Edit anything', 'Every suggestion is yours to change: what stops the run, gates where you act, who reviews.'], ['Start and walk away', 'Jarvis works through the roadmap, paces quota, reviews and commits, and asks on Telegram.']]) {
      const step = node('li'); step.append(node('strong', head), node('span', text)); steps.append(step);
    }
    const heroHead = node('div', '', 'apHeroHead'); heroHead.append(this.heroTitle, this.create);
    this.hero.append(node('span', 'Autopilot', 'apEyebrow'), heroHead, this.heroText, steps);
    this.create.addEventListener('click', () => this.openStart());
    this.body.append(this.notice, this.hero, this.ready, this.queue, this.list);
  }

  private send(message: Omit<AutopilotRequest, 'type'>) { this.pending = message.action; this.post({ type: 'autopilot', ...message }); this.paintBusy(); }
  /** Asks the host for the current state; the pane shows a quiet loading line until it arrives. */
  open() { if (!this.loaded) this.post({ type: 'autopilot', action: 'status' }); }

  receive(message: AutopilotHostMessage) {
    this.snapshot = message.snapshot; this.loaded = true;
    // Live updates arrive all the time; only the reply to a request (done) ends its busy state.
    const action = message.done && message.done === this.pending ? message.done : undefined;
    if (action) this.pending = undefined;
    if (!message.done && !message.problem) { this.paint(); if (this.form) this.paintForm(); return; }
    if (message.preview && this.form) { this.paintPreview(message.preview); if (!message.problem) return; }
    if (message.draft || (this.drafting && message.problem)) this.drafting = false;
    if (message.problem) this.say(message.problem, 'bad'); else if (message.notice) this.say(message.notice, 'good');
    if (this.starter) {
      // The first suggestion opens the full form with every field filled in for you to edit.
      if (message.draft) { const seed = this.starter; this.closeStart(); this.openEditor(undefined, { repository: seed.repository.value, agent: seed.agent.value as AgentId, want: seed.want.value.trim() }); }
      else if (message.problem && action === 'draft') { this.starter.status.textContent = message.problem; this.starter.status.dataset.tone = 'bad'; this.paintStart(); }
    }
    if (!this.form && message.checks) {
      const card = this.cards.get(message.checks.name);
      if (card) card.checks.replaceChildren(...message.checks.items.filter(check => check.level !== 'ok' || message.problem).map(check => this.checkItem(check)));
    }
    if (this.form) {
      if (message.draft) this.applyDraft(message.draft);
      if (message.checks) this.paintChecks(message.checks.items);
      if (message.problem && action) this.form.problem.textContent = message.problem;
      // A save or a start that went through closes the editor; a refusal keeps every field as typed.
      if (!message.problem && (action === 'save' || (action === 'start' && message.checks))) this.closeEditor();
      this.paintForm();
    }
    this.paint();
  }
  private say(text: string, tone: 'good' | 'bad') {
    this.notice.textContent = text; this.notice.dataset.tone = tone; this.notice.hidden = false;
    clearTimeout((this.notice as unknown as { timer?: ReturnType<typeof setTimeout> }).timer);
    (this.notice as unknown as { timer?: ReturnType<typeof setTimeout> }).timer = setTimeout(() => { this.notice.hidden = true; }, tone === 'bad' ? 12_000 : 5000);
  }
  private paintBusy() {
    for (const card of this.cards.values()) for (const control of [card.start, card.pause, card.stop, card.edit, card.remove]) control.disabled = !!this.pending;
    if (this.form) this.paintForm();
    if (this.starter) this.paintStart();
  }

  // ---- Overview -------------------------------------------------------------------------------------------------------

  private paint() {
    const snapshot = this.snapshot; if (!snapshot) return;
    const autopilots = snapshot.autopilots;
    const running = autopilots.filter(item => item.state === 'running').length;
    const waiting = autopilots.reduce((sum, item) => sum + item.decisions.length, 0);
    this.hero.classList.toggle('compact', autopilots.length > 0);
    this.heroTitle.textContent = !autopilots.length ? 'Hand Jarvis the project, not the prompts' : running ? `${running} working${waiting ? ` · ${waiting} waiting for you` : ''}` : waiting ? `${waiting} waiting for you` : 'Nothing running';
    this.heroText.textContent = !snapshot.paired ? 'Pair Telegram in Connections first: Autopilot asks and reports there while you are away.'
      : !autopilots.length ? 'Autopilot carries a repository through a roadmap to an endpoint you define, for hours or days, and comes back to you only when your rules say so.'
      : !snapshot.connected ? 'Telegram is offline. Work continues while the remote is on; questions are delivered when it reconnects.' : 'Your rules decide what Jarvis handles and what it brings to you.';
    this.create.disabled = !snapshot.paired || !snapshot.repositories.length || !!this.form;
    this.create.title = !snapshot.repositories.length ? 'Approve a repository in Connections first.' : '';
    this.paintReady(snapshot);
    this.paintQueue(autopilots);
    for (const [name, card] of this.cards) if (!autopilots.some(item => item.name === name)) { card.root.remove(); this.cards.delete(name); }
    autopilots.forEach((autopilot, index) => {
      const card = this.card(autopilot); this.paintCard(card, autopilot);
      if (this.list.children[index] !== card.root) this.list.insertBefore(card.root, this.list.children[index] ?? null);
    });
    this.list.hidden = !!this.form || !!this.starter;
    this.queue.hidden = this.queue.hidden || !!this.form || !!this.starter;
    this.ready.hidden = this.ready.hidden || !!this.form || !!this.starter;
  }
  /** What a real unattended run needs, with the fix one click away where Jarvis can make it. */
  private paintReady(snapshot: AutopilotSnapshot) {
    const phone = snapshot.phone ?? {};
    const rows: { ok: boolean; label: string; detail: string; action?: [string, () => void] }[] = [
      { ok: snapshot.paired && snapshot.connected, label: 'Telegram in this window', detail: !snapshot.paired ? 'Pair your phone in Connections.' : snapshot.connected ? 'Connected. Autopilot runs in the window that holds Telegram.' : 'Not connected here. Open Connections and choose "Connect this chat".' },
      { ok: !!phone.answeredAt, label: 'Your phone answers', detail: phone.answeredAt ? `Answered at ${clock(phone.answeredAt)}.` : phone.askedAt ? `Test sent at ${clock(phone.askedAt)}. Tap the button in Telegram.` : 'Send a test question and tap its button.',
        ...(snapshot.paired && snapshot.connected ? { action: [phone.askedAt && !phone.answeredAt ? 'Send again' : 'Test my phone', () => this.send({ action: 'ping' })] as [string, () => void] } : {}) },
      { ok: snapshot.autoAllowed, label: 'Edits without asking', detail: snapshot.autoAllowed ? 'Agents may edit inside the repository without asking your phone.' : 'Agents would ask your phone before every edit, so a run would stall while you are away.',
        ...(snapshot.autoAllowed ? {} : { action: ['Allow', () => this.send({ action: 'allowAuto' })] as [string, () => void] }) },
      { ok: !!snapshot.keepsAwake, label: 'Stays awake', detail: snapshot.keepsAwake ? 'Jarvis holds a sleep inhibitor while an Autopilot runs. Keep the laptop plugged in and the lid open.' : 'This host cannot prevent sleep; disable automatic suspend and keep the lid open.' },
    ];
    const key = JSON.stringify([rows.map(row => [row.ok, row.detail, row.action?.[0]]), !!this.pending]);
    const done = rows.every(row => row.ok);
    this.ready.hidden = false;
    if (this.ready.dataset.key === key) return;
    this.ready.dataset.key = key; this.ready.dataset.done = String(done);
    const details = node('details', '', 'apReadyBox'); details.open = !done;
    details.append(node('summary', done ? 'Ready for a real run' : `Ready for a real run: ${rows.filter(row => !row.ok).length} to do`));
    for (const row of rows) {
      const line = node('div', '', 'apReadyRow'); line.dataset.ok = String(row.ok);
      const text = node('div', '', 'apReadyText'); text.append(node('strong', row.label), node('span', row.detail));
      line.append(node('span', row.ok ? '✓' : '!', 'apReadyIcon'), text);
      if (row.action) { const act = button(row.action[0], 'secondary', row.action[1]); act.disabled = !!this.pending; line.append(act); }
      details.append(line);
    }
    this.ready.replaceChildren(details);
  }
  private checkItem(check: ReadinessCheck) { const item = node('li', '', 'apCheckItem'); item.dataset.level = check.level; item.append(node('strong', check.label), node('span', check.detail)); return item; }
  private paintQueue(autopilots: Autopilot[]) {
    const items = autopilots.flatMap(autopilot => autopilot.decisions.map(decision => ({ autopilot, decision }))).sort((a, b) => a.decision.createdAt - b.decision.createdAt);
    this.queue.hidden = !items.length;
    const key = JSON.stringify(items.map(item => [item.autopilot.name, item.decision.id, !!this.pending]));
    if (this.queue.dataset.key === key) return;
    this.queue.dataset.key = key;
    this.queue.replaceChildren(node('h3', `Waiting for you (${items.length})`, 'apSectionTitle'), ...items.map(({ autopilot, decision }) => this.decisionCard(autopilot, decision)));
  }
  private decisionCard(autopilot: Autopilot, decision: AutopilotDecisionView) {
    const card = node('article', '', 'apDecision'); card.dataset.kind = decision.kind; if (decision.stop) card.classList.add('stops');
    const head = node('div', '', 'apDecisionHead');
    head.append(node('strong', autopilot.name), node('span', `${decision.kind === 'gate' ? 'Gate' : decision.mission ? `${decision.kind} · ${decision.mission}` : decision.kind}${decision.stop ? ' · everything waits' : ''}`, 'apMuted'), node('span', clock(decision.createdAt), 'apMuted apRight'));
    const actions = node('div', '', 'apActions');
    decision.options.forEach((option, index) => {
      const choice = button(option.label, option.value === 'abort' ? 'ghost apDanger' : index === 0 ? 'primary' : 'secondary', () => this.send({ action: 'decide', decision: decision.id, option: option.value as NonNullable<AutopilotRequest['option']> }));
      choice.disabled = !!this.pending; actions.append(choice);
    });
    card.append(head, node('p', decision.text, 'apDecisionText'), actions);
    return card;
  }
  private card(autopilot: Autopilot): Card {
    const existing = this.cards.get(autopilot.name); if (existing) return existing;
    const root = node('article', '', 'apCard'); root.dataset.name = autopilot.name;
    const top = node('header', '', 'apCardTop'); const name = node('strong', autopilot.name, 'apCardName'); const state = node('span', '', 'apState');
    top.append(name, state);
    const meta = node('p', '', 'apMeta'); const now = node('div', '', 'apNow'); const strip = node('div', '', 'apStrip'); strip.setAttribute('role', 'img');
    const hold = node('p', '', 'apHold'); const quota = node('div', '', 'apQuota');
    const details = node('details', '', 'apDetails'); const summary = node('summary', 'Roadmap, activity and rules');
    const roadmap = node('ol', '', 'apRoadmap'); const log = node('ol', '', 'apLog'); const rules = node('dl', '', 'apRules'); const checks = node('ul', '', 'apChecklist');
    details.append(summary, node('h4', 'Roadmap', 'apSubTitle'), roadmap, node('h4', 'Activity', 'apSubTitle'), log, node('h4', 'When something happens', 'apSubTitle'), rules);
    const card: Card = { root, name, state, meta, now, strip, hold, quota, details, roadmap, log, rules, checks, keys: {},
      start: button('Start', 'primary', () => this.send({ action: 'start', name: autopilot.name })),
      pause: button('Pause', 'secondary', () => { const current = this.find(autopilot.name); if (current) this.send({ action: current.state === 'paused' ? 'resume' : 'pause', name: autopilot.name }); }),
      stop: button('Stop', 'ghost apDanger'), edit: button('Edit', 'secondary', () => { const current = this.find(autopilot.name); if (current) this.openEditor(current); }), remove: button('Remove', 'ghost apDanger') };
    // Stopping aborts open work and removing loses history: both take a second click.
    const confirm = (target: HTMLButtonElement, label: string, action: () => void) => target.addEventListener('click', () => {
      if (card.confirm?.button === target) { clearTimeout(card.confirm.timer); target.textContent = label; target.classList.remove('confirming'); card.confirm = undefined; action(); return; }
      target.textContent = `Confirm ${label.toLowerCase()}`; target.classList.add('confirming');
      card.confirm = { button: target, label, timer: setTimeout(() => { target.textContent = label; target.classList.remove('confirming'); card.confirm = undefined; }, 4000) };
    });
    confirm(card.stop, 'Stop', () => this.send({ action: 'stop', name: autopilot.name }));
    confirm(card.remove, 'Remove', () => this.send({ action: 'remove', name: autopilot.name }));
    const actions = node('div', '', 'apActions'); actions.append(card.start, card.pause, card.edit, card.stop, card.remove);
    root.append(top, meta, strip, now, hold, quota, actions, checks, details);
    this.cards.set(autopilot.name, card);
    return card;
  }
  private find(name: string) { return this.snapshot?.autopilots.find(item => item.name === name); }
  /** Repaints one section only when its data changed. */
  private section(card: Card, key: string, data: unknown, paint: () => void) { const value = JSON.stringify(data); if (card.keys[key] === value) return; card.keys[key] = value; paint(); }
  private paintCard(card: Card, autopilot: Autopilot) {
    const waiting = autopilot.decisions.length > 0;
    const state = autopilot.state === 'running' && waiting ? { label: 'Waiting for you', tone: 'amber' } : autopilot.state === 'done' && autopilot.verdict !== 'reached' ? { label: autopilot.verdict === 'partial' ? 'Done, partly' : 'Done, not reached', tone: 'amber' } : STATE[autopilot.state];
    card.root.dataset.state = autopilot.state; card.state.textContent = state.label; card.state.className = `apState tone-${state.tone}`;
    const { done, total, failed } = autopilot.progress;
    card.meta.textContent = [autopilot.repository, `${done}/${total} done${failed ? `, ${failed} set aside` : ''}`, title(autopilot.agent) + (autopilot.fallbacks.length ? ` → ${autopilot.fallbacks.map(title).join(', ')}` : ''),
      autopilot.reviewer ? `reviewed by ${title(autopilot.reviewer)}` : '', autopilot.usedMinutes ? `${span(autopilot.usedMinutes * 60_000)} of work` : '',
      autopilot.state === 'running' && autopilot.deadlineAt ? `until ${clock(autopilot.deadlineAt)}` : autopilot.finishedAt ? `finished ${clock(autopilot.finishedAt)}` : ''].filter(Boolean).join(' · ');
    card.meta.title = autopilot.endpoint;
    this.section(card, 'strip', autopilot.items.map(item => [item.state, item.kind, item.text]), () => {
      card.strip.replaceChildren(...autopilot.items.map(item => { const cell = node('span', '', 'apCell'); cell.dataset.state = item.state; cell.dataset.kind = item.kind; cell.title = `${ITEM[item.state].label}: ${item.text}`; return cell; }));
      card.strip.setAttribute('aria-label', `${done} of ${total} roadmap items done`);
    });
    const active = autopilot.items.find(item => ['active', 'review', 'finishing', 'waiting'].includes(item.state));
    this.section(card, 'now', [active?.id, active?.state, active?.mission, autopilot.state, autopilot.quotaUntil, autopilot.nextDigestAt], () => {
      card.now.replaceChildren();
      if (autopilot.state !== 'running' && autopilot.state !== 'paused') { card.now.hidden = autopilot.state !== 'done'; if (autopilot.state === 'done') card.now.append(node('span', autopilot.verdict === 'reached' ? 'Endpoint reached.' : 'Finished with items set aside. See the roadmap below.', 'apNowText')); return; }
      card.now.hidden = false;
      if (active) {
        const steps = active.mission?.steps ?? [];
        const current = steps.findIndex(step => step.state === 'running' || step.state === 'pending');
        const detail = active.state === 'review' ? 'in review' : active.state === 'finishing' ? 'committing' : active.state === 'waiting' ? active.kind === 'gate' ? 'your turn' : `waiting for you (${active.mission?.waiting ?? 'decision'})`
          : active.mission?.state === 'planning' ? `planning · ${title(active.mission.agent)}` : steps.length ? `step ${current < 0 ? steps.length : current + 1} of ${steps.length} · ${title(active.mission!.agent)}` : 'starting';
        card.now.append(node('span', ITEM[active.state].icon, `apNowIcon ${active.state}`), node('span', active.text, 'apNowText'), node('span', detail, 'apMuted'));
      } else card.now.append(node('span', autopilot.quotaUntil ? `Waiting for quota until ${clock(autopilot.quotaUntil)}` : autopilot.state === 'paused' ? 'Paused' : 'Between items', 'apNowText'));
      if (autopilot.nextDigestAt) card.now.append(node('span', `Next digest ${clock(autopilot.nextDigestAt)}`, 'apMuted apRight'));
    });
    card.hold.textContent = autopilot.hold ?? ''; card.hold.hidden = !autopilot.hold;
    this.section(card, 'quota', autopilot.quota, () => {
      card.quota.replaceChildren(...autopilot.quota.map(line => { const chip = node('span', `${title(line.agent)}: ${line.text}`, `apChip${line.out ? ' out' : ''}`); return chip; }));
      card.quota.hidden = !autopilot.quota.length || autopilot.state === 'draft';
    });
    const live = autopilot.state === 'running' || autopilot.state === 'paused';
    card.start.hidden = live; card.start.textContent = autopilot.state === 'draft' ? 'Start' : 'Start again';
    card.pause.hidden = !live; card.pause.textContent = autopilot.state === 'paused' ? 'Resume' : 'Pause';
    card.stop.hidden = !live; card.edit.hidden = autopilot.state === 'running'; card.remove.hidden = live;
    for (const control of [card.start, card.pause, card.stop, card.edit, card.remove]) control.disabled = !!this.pending || !this.snapshot?.paired;
    this.section(card, 'roadmap', [autopilot.items, autopilot.state], () => card.roadmap.replaceChildren(...autopilot.items.map(item => this.itemRow(autopilot, item))));
    this.section(card, 'log', autopilot.log, () => card.log.replaceChildren(...[...autopilot.log].reverse().slice(0, 30).map(entry => {
      const row = node('li', '', 'apLogRow'); row.dataset.level = entry.level; row.append(node('time', clock(entry.at)), node('span', entry.text)); return row;
    })));
    this.section(card, 'rules', [autopilot.rules, autopilot.answerWithinHours, autopilot.whileWaiting, autopilot.doneWhen, autopilot.commit, autopilot.pushBranches, autopilot.branch, autopilot.afterItem, autopilot.playbook], () => {
      const entries: [string, string][] = [['Endpoint', autopilot.endpoint], ...(autopilot.doneWhen ? [['Done when', autopilot.doneWhen] as [string, string]] : []),
        ...RULES.map(rule => [rule.label, RULE_ACTIONS.find(action => action.value === autopilot.rules[rule.key])!.label] as [string, string]),
        ['Unanswered questions', autopilot.answerWithinHours ? `Default after ${autopilot.answerWithinHours} h` : 'Keep waiting'], ['Roadmap order', autopilot.whileWaiting === 'continue' ? 'Items are independent' : 'Strictly in order'],
        ['Commits', autopilot.commit ? `Each item${autopilot.branch ? ` on ${autopilot.branch}` : ''}` : 'Left uncommitted'], ['Agents push', autopilot.pushBranches ? 'Feature branches, no force' : 'Never'], ...(autopilot.afterItem ? [['After each item', autopilot.afterItem] as [string, string]] : []),
        ...(autopilot.playbook ? [['Standing instructions', autopilot.playbook] as [string, string]] : [])];
      card.rules.replaceChildren(...entries.flatMap(([label, value]) => [node('dt', label), node('dd', value)]));
    });
  }
  private itemRow(autopilot: Autopilot, item: AutopilotItemView) {
    const row = node('li', '', 'apItem'); row.dataset.state = item.state; row.dataset.kind = item.kind;
    const head = node('div', '', 'apItemHead');
    head.append(node('span', item.kind === 'gate' && !['done', 'skipped'].includes(item.state) ? '⛩' : ITEM[item.state].icon, 'apItemIcon'), node('span', item.text, 'apItemText'));
    const tags = [item.kind === 'gate' ? 'Gate' : '', SOURCE[item.source], item.verdict && item.state === 'done' ? item.verdict : '', item.reviewNote && item.state === 'done' ? 'not reviewed' : '', item.commit ?? ''].filter(Boolean);
    for (const tag of tags) head.append(node('span', tag, 'apTag'));
    row.append(head);
    const lines = [item.note, item.until ? `Opens when \`${item.until}\` passes` : '', item.summary].filter((line): line is string => !!line);
    for (const line of lines) row.append(node('p', line, 'apItemNote'));
    if (item.mission?.steps.length) {
      const steps = node('ol', '', 'apMissionSteps');
      for (const step of item.mission.steps) { const entry = node('li', step.title); entry.dataset.state = step.state; steps.append(entry); }
      row.append(steps);
    }
    const actions = node('div', '', 'apItemActions');
    if (['todo', 'failed'].includes(item.state) || (item.kind === 'gate' && item.state === 'waiting')) actions.append(button('Skip', 'ghost', () => this.send({ action: 'item', name: autopilot.name, item: item.id, itemAction: 'skip' })));
    if (['failed', 'skipped'].includes(item.state)) actions.append(button('Try again', 'ghost', () => this.send({ action: 'item', name: autopilot.name, item: item.id, itemAction: 'retry' })));
    if (actions.childElementCount) row.append(actions);
    return row;
  }

  // ---- Editor ---------------------------------------------------------------------------------------------------------

  private field(label: string, control: HTMLElement, hint?: string) {
    const wrap = node('label', '', 'apField'); wrap.append(node('span', label, 'apLabel'), control); if (hint) wrap.append(node('small', hint, 'apHint')); return wrap;
  }
  private group(number: number, heading: string, lead: string, ...children: HTMLElement[]) {
    const section = node('section', '', 'apGroup'); const head = node('header', '', 'apGroupHead');
    head.append(node('span', String(number), 'apGroupNumber'), node('h3', heading)); section.append(head, node('p', lead, 'apGroupLead'), ...children); return section;
  }
  private number(value: number, min: number, max: number) { const input = node('input'); input.type = 'number'; input.min = String(min); input.max = String(max); input.value = String(value); input.className = 'apNumber'; return input; }
  /** Step one of a new Autopilot: say what you want done; Jarvis suggests every field, or you fill them in yourself. */
  private openStart() {
    const snapshot = this.snapshot; if (!snapshot || this.form || this.starter) return;
    const root = node('form', '', 'apStart'); root.noValidate = true;
    const repository = node('select'); for (const name of snapshot.repositories) repository.append(new Option(name, name));
    repository.value = snapshot.currentRepository ?? snapshot.repositories[0] ?? '';
    const agent = node('select'); for (const id of AGENTS) agent.append(new Option(title(id), id));
    const want = node('textarea'); want.rows = 4; want.maxLength = 2000;
    want.placeholder = 'For example: finish milestone M5 of the frontend roadmap (port module by module), with tests and a green build. Or: reach a working staging deploy of the pipeline migration; I merge on GitLab.';
    const go = button('Suggest everything', 'primary'); go.type = 'submit';
    const manual = button('Fill it in myself', 'ghost', () => { this.closeStart(); this.openEditor(); });
    const cancel = button('Cancel', 'ghost', () => this.closeStart());
    const status = node('p', '', 'apStartStatus'); status.setAttribute('role', 'status');
    const templates = node('div', '', 'apTemplates');
    for (const template of TEMPLATES) {
      const chip = button('', 'apTemplate', () => { this.closeStart(); this.openEditor(undefined, { repository: repository.value, agent: agent.value as AgentId, want: want.value.trim() }); if (this.form) { template.apply(this.form); this.paintForm(); } });
      chip.append(node('strong', template.label), node('span', template.hint)); templates.append(chip);
    }
    const actions = node('div', '', 'apActions'); actions.append(go, manual, cancel);
    root.append(node('h2', 'New Autopilot', 'apEditorTitle'),
      node('p', 'Say what you want done. Jarvis reads the repository (read-only), finds your roadmap and checks, and suggests every field: the endpoint, the roadmap and its section, what stops the run, gates, review, branch and limits. You edit anything before starting.', 'apGroupLead apStartLead'),
      this.row(this.field('Repository', repository), this.field('Suggested by', agent, 'Uses your own sign-in; reading only.')),
      this.field('What do you want done?', want), status, actions, node('h3', 'Or start from a shape', 'apSectionTitle'), templates);
    root.addEventListener('submit', event => {
      event.preventDefault();
      if (!want.value.trim() || !repository.value || this.pending) return;
      status.dataset.tone = ''; status.textContent = 'Jarvis is reading the repository and suggesting the whole workflow. This usually takes one to three minutes.';
      this.drafting = true;
      this.send({ action: 'draft', draft: { repository: repository.value, agent: agent.value as AgentId, endpoint: want.value.trim() } });
    });
    root.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); this.closeStart(); } });
    want.addEventListener('input', () => this.paintStart());
    this.starter = { root, repository, agent, want, go, status };
    this.body.append(root); this.paint(); this.paintStart(); want.focus();
  }
  private paintStart() {
    const start = this.starter; if (!start) return;
    start.go.disabled = !!this.pending || !start.want.value.trim() || !start.repository.value || !!this.snapshot?.busy;
    start.go.textContent = this.drafting ? 'Suggesting…' : 'Suggest everything';
    start.go.title = this.snapshot?.busy ? 'Background work holds the work slot; suggest when it finishes.' : '';
  }
  private closeStart() { this.starter?.root.remove(); this.starter = undefined; this.drafting = false; this.paint(); }

  private openEditor(autopilot?: Autopilot, seed?: { repository: string; agent: AgentId; want: string }) {
    const snapshot = this.snapshot; if (!snapshot || this.form) return;
    this.editing = autopilot?.name;
    const root = node('form', '', 'apEditor'); root.noValidate = true;
    const text = (placeholder: string, max: number) => { const input = node('input'); input.type = 'text'; input.placeholder = placeholder; input.maxLength = max; input.spellcheck = false; input.autocomplete = 'off'; return input; };
    const area = (placeholder: string, rows: number, max: number) => { const input = node('textarea'); input.placeholder = placeholder; input.rows = rows; input.maxLength = max; return input; };
    const select = (options: [string, string][]) => { const input = node('select'); for (const [value, label] of options) input.append(new Option(label, value)); return input; };
    const form: Form = {
      root, title: node('h2', autopilot ? `Edit ${autopilot.name}` : 'New Autopilot', 'apEditorTitle'),
      name: text('hive-frontend', 28), repository: select(snapshot.repositories.map(name => [name, name])), endpoint: area('For example: every item of the HIVE frontend roadmap is implemented, tested and building.', 3, 2000),
      acceptance: area('One per line, for example: npm test passes', 3, 3000), doneWhen: text('npm test && npm run build', 300),
      source: { file: node('input'), here: node('input') }, roadmapFile: text('docs/roadmap.md', 200), section: text('M5', 120), sections: node('datalist'), preview: node('div', '', 'apPreview'),
      suggest: node('section', '', 'apSuggest'), roadmap: area('- [ ] First item\n- [ ] Gate: Merge the MR on GitLab\n- [ ] Next item', 7, 20_000),
      playbook: area('How to work, and how to handle interruptions: dialogs, logins, flaky tests, missing access…', 5, 4000),
      notes: area('Answers to Jarvis\'s questions, or anything to change ("use M6 instead", "Codex reviews", "ask me before roadmap changes").', 2, 3000), draft: button('Suggest with Jarvis', 'secondary'), draftOut: node('div', '', 'apDraftOut'),
      agent: select(AGENTS.map(id => [id, title(id)])), fallbacks: node('div', '', 'apChecks'), reviewer: select([['none', 'No review'], ...AGENTS.map(id => [id, title(id)] as [string, string])]),
      mode: select([['full', 'Edit and run commands without asking (unattended)'], ['auto', 'Edit without asking; ask my phone before commands'], ['ask', 'Ask my phone before each edit and command']]),
      preset: node('div', '', 'apPresets'), presetHint: node('p', '', 'apHint'), rules: new Map(), answerWithin: this.number(0, 0, 168), whileWaiting: select([['hold', 'In order: each item builds on the ones before it'], ['continue', 'Independent: others continue while one waits']]),
      digest: this.number(6, 0, 72), destinations: node('div', '', 'apChecks'), commit: node('input'), pushBranches: node('input'), branch: text('FT-roadmap-HA', 100), afterItem: text('Optional, for example: git push -u origin HEAD', 300),
      hours: this.number(DEFAULT_LIMITS.hours, 1, 336), itemMinutes: this.number(DEFAULT_LIMITS.itemMinutes, 10, 480), retries: this.number(DEFAULT_LIMITS.retries, 0, 5), rounds: this.number(DEFAULT_LIMITS.endpointRounds, 0, 5), reserve: this.number(DEFAULT_LIMITS.reserve, 0, 50),
      problem: node('p', '', 'apProblem'), checks: node('ul', '', 'apChecklist'), save: button('Save draft'), check: button('Check readiness'), start: button('Save and start', 'primary'),
    };
    this.form = form;
    // Templates: a fast start for the common shapes of work.
    const templates = node('div', '', 'apTemplates');
    if (!autopilot) for (const template of TEMPLATES) {
      const chip = button('', 'apTemplate', () => { template.apply(form); this.paintForm(); for (const other of templates.children) other.setAttribute('aria-pressed', String(other === chip)); });
      chip.setAttribute('aria-pressed', 'false'); chip.append(node('strong', template.label), node('span', template.hint)); templates.append(chip);
    }
    // 1 Goal
    const goal = this.group(1, 'Endpoint', 'What finished looks like. Jarvis keeps going until this is reached or your limits say stop.',
      ...(autopilot || seed ? [] : [templates]), this.row(this.field('Name', form.name, 'Lowercase, numbers and hyphens.'), this.field('Repository', form.repository)),
      this.field('Endpoint', form.endpoint), this.field('Endpoint criteria', form.acceptance, 'Optional; every item sees them.'),
      this.field('Done when this command passes', form.doneWhen, 'Optional but recommended: Jarvis runs it itself at the end and adds fix items while it fails.'));
    // 2 Roadmap
    for (const [input, value] of [[form.source.file, 'file'], [form.source.here, 'here']] as const) { input.type = 'radio'; input.name = 'apSource'; input.value = value; }
    const source = node('div', '', 'apSegment');
    for (const [input, label] of [[form.source.here, 'Write it here'], [form.source.file, 'Use a file in the repository']] as const) { const wrap = node('label', '', 'apRadio'); wrap.append(input, node('span', label)); source.append(wrap); }
    const syntax = node('p', 'One item per line: "- [ ] item". "- [ ] Gate: …" is where you act (merge on GitLab, an approval); add (until `command`) and Jarvis continues by itself once the command passes.', 'apHint');
    // Suggestions sit above the form: what Jarvis chose and why, its questions, and "Suggest again" with your answers.
    form.suggest.append(node('strong', 'Define it with Jarvis'), form.draftOut, form.notes, form.draft);
    form.sections.id = `apSections${Date.now()}`; form.section.setAttribute('list', form.sections.id);
    const gates = node('div', '', 'apActions apGateButtons');
    const append = (line: string) => { form.roadmap.value = `${form.roadmap.value.replace(/\s*$/, '')}${form.roadmap.value.trim() ? '\n' : ''}${line}`; form.roadmap.dataset.touched = 'true'; delete form.roadmap.dataset.suggested; this.paintForm(); form.roadmap.focus(); };
    gates.append(button('+ Item', 'ghost', () => append('- [ ] ')), button('+ Gate: I act', 'ghost', () => append('- [ ] Gate: Describe what you do (for example: approve the design)')),
      button('+ Gate: merge on GitLab', 'ghost', () => append('- [ ] Gate: Merge the MR on GitLab (until `git fetch -q origin && git merge-base --is-ancestor HEAD origin/devel`)')));
    const roadmap = this.group(2, 'Roadmap', 'The ordered work. Jarvis refers to it in every step, ticks items off, and may add or drop items by your rules.',
      source, this.row(this.field('Roadmap file', form.roadmapFile, 'Jarvis re-reads it before each item, so your edits steer the run.'),
        this.field('Section (heading)', form.section, 'Optional. Only this heading\'s checklist is the work; its "Acceptance criteria" list joins the endpoint.')),
      form.sections, form.preview, this.field('Roadmap', form.roadmap), gates, syntax);
    // 3 Instructions
    const instructions = this.group(3, 'Standing instructions', 'Sent with every step: conventions, things to avoid, and how to handle interruptions while you are away.', this.field('Instructions', form.playbook));
    // 4 Agents
    const agents = this.group(4, 'Agents', 'Who does the work, who takes over when quota runs out, and who reviews.',
      this.row(this.field('Works with', form.agent), this.field('Reviewed by', form.reviewer, 'A second model reviews each item read-only.')),
      this.field('When quota runs out, continue with', form.fallbacks), this.field('Edits and commands', form.mode, 'Unattended: Jarvis approves the agent\'s requests inside the repository and refuses pushing, merging, publishing, deploying, sudo and destructive deletes. Codex keeps its sandbox.'),
      this.row(this.field('Keep this much quota for me', form.reserve, 'Percent of each plan window Autopilot leaves untouched.')));
    // 5 Check-ins
    // Choosing a preset is your decision: a later suggestion keeps it.
    for (const preset of PRESETS) { const chip = button(preset.label, 'apChip', () => { setPreset(form, preset.value); for (const select of form.rules.values()) { select.dataset.touched = 'true'; delete select.dataset.suggested; } this.paintForm(); }); chip.dataset.preset = preset.value; form.preset.append(chip); }
    const table = node('div', '', 'apRuleTable');
    for (const rule of RULES) {
      const choice = select(RULE_ACTIONS.filter(action => rule.actions.includes(action.value)).map(action => [action.value, action.label]));
      choice.setAttribute('aria-label', rule.label); choice.addEventListener('change', () => paintPreset(form)); form.rules.set(rule.key, choice);
      const row = node('div', '', 'apRuleRow'); const label = node('div', '', 'apRuleLabel'); label.append(node('span', rule.label), node('small', `Handling it means: ${rule.auto}`, 'apHint'));
      row.append(label, choice); table.append(row);
    }
    const checkins = this.group(5, 'When Jarvis comes back to you', 'Choose a preset or decide per situation. Telegram carries the questions with buttons; email gets a copy if chosen.',
      form.preset, form.presetHint, table, this.row(this.field('If I do not answer within (hours)', form.answerWithin, '0 keeps waiting. Otherwise Jarvis takes the default and tells you.'), this.field('Roadmap order', form.whileWaiting, 'In order: an item starts only after every earlier one is done or skipped (stacked branches). Independent: items may run past one that waits for you.')),
      this.row(this.field('Progress digest every (hours)', form.digest, '0 turns digests off.'), this.field('Send to', form.destinations)));
    // 6 Delivery and limits
    form.commit.type = 'checkbox';
    const commit = node('label', '', 'apCheck'); commit.append(form.commit, node('span', 'Commit each finished item (changes made before an item started stay out of its commit)'));
    form.pushBranches.type = 'checkbox';
    const push = node('label', '', 'apCheck'); push.append(form.pushBranches, node('span', 'Agents may push feature branches and rebase or merge locally (never by force, never a protected branch). For roadmaps whose items open their own merge requests.'));
    const delivery = this.group(6, 'Delivery and limits', 'Autopilot itself never pushes or merges. Agents push only if you allow it below; your after-item command may, and gates wait for you.',
      commit, push, this.row(this.field('Branch', form.branch, 'Created or switched to at start. Never main, devel or similar.'), this.field('After each item, run', form.afterItem)),
      this.row(this.field('Run for at most (hours)', form.hours), this.field('Minutes per item', form.itemMinutes)), this.row(this.field('Retries per failing step', form.retries), this.field('Endpoint fix rounds', form.rounds)));
    const footer = node('footer', '', 'apEditorFooter'); const cancel = button('Cancel', 'ghost', () => this.closeEditor());
    footer.append(form.problem, form.checks, node('div', '', 'apSpacer'), cancel, form.check, form.save, form.start);
    form.problem.setAttribute('role', 'status');
    root.append(form.title, form.suggest, goal, roadmap, instructions, agents, checkins, delivery, footer);
    this.fill(form, autopilot);
    if (seed) { form.repository.value = seed.repository; form.agent.value = seed.agent; this.paintAgents(form); form.endpoint.value = seed.want; }
    // A field you edit stops being "suggested", and a second suggestion leaves it as you wrote it.
    root.addEventListener('input', event => { const target = event.target as HTMLElement; if (target.matches('input, textarea, select')) { target.dataset.touched = 'true'; delete target.dataset.suggested; } });
    root.addEventListener('change', event => {
      const target = event.target as HTMLElement; if (!target.matches('input, textarea, select')) return;
      target.dataset.touched = 'true'; delete target.dataset.suggested;
      if (form.fallbacks.contains(target)) { form.fallbacks.dataset.touched = 'true'; delete form.fallbacks.dataset.suggested; }
    });
    const refresh = () => { clearTimeout(this.previewTimer); this.previewTimer = setTimeout(() => this.requestPreview(), 500); };
    form.roadmapFile.addEventListener('input', refresh); form.section.addEventListener('input', refresh); form.source.file.addEventListener('change', refresh);
    if (form.roadmapFile.value) this.requestPreview();
    for (const control of [form.name, form.endpoint, form.roadmap, form.roadmapFile, form.doneWhen, form.branch, form.afterItem, form.agent, form.repository]) control.addEventListener('input', () => this.paintForm());
    for (const control of [form.source.file, form.source.here, form.commit]) control.addEventListener('change', () => this.paintForm());
    form.agent.addEventListener('change', () => this.paintAgents(form));
    form.draft.addEventListener('click', () => {
      if ((!form.endpoint.value.trim() && !form.notes.value.trim()) || !form.repository.value) { form.problem.textContent = 'Choose the repository and say what you want done first.'; return; }
      this.drafting = true; form.draftOut.replaceChildren(node('p', 'Jarvis is reading the repository and suggesting. Fields you edited stay as they are. This usually takes one to three minutes.', 'apHint'));
      const file = form.source.file.checked && form.roadmapFile.value.trim();
      this.send({ action: 'draft', draft: { repository: form.repository.value, agent: form.agent.value as AgentId, ...(form.endpoint.value.trim() ? { endpoint: form.endpoint.value.trim() } : {}),
        ...(form.notes.value.trim() ? { notes: form.notes.value.trim() } : {}), ...(file ? { roadmapFile: file, ...(form.section.value.trim() ? { roadmapSection: form.section.value.trim() } : {}) } : {}), current: this.describe(form) } });
    });
    form.save.addEventListener('click', () => this.submit('save'));
    form.check.addEventListener('click', () => this.submit('check'));
    form.start.addEventListener('click', () => this.submit('start'));
    root.addEventListener('submit', event => { event.preventDefault(); this.submit('save'); });
    root.addEventListener('keydown', event => { if (event.key === 'Escape' && !(event.target as HTMLElement).closest('select')) { event.stopPropagation(); this.closeEditor(); } });
    this.body.append(root); this.paint(); this.paintForm(); (autopilot ? form.endpoint : form.name).focus();
    root.scrollIntoView({ block: 'start' });
  }
  private row(...children: HTMLElement[]) { const row = node('div', '', 'apRow'); row.append(...children); return row; }
  private fill(form: Form, autopilot?: Autopilot) {
    const snapshot = this.snapshot!;
    form.name.value = autopilot?.name ?? ''; form.name.disabled = !!autopilot;
    form.repository.value = autopilot?.repository ?? snapshot.currentRepository ?? snapshot.repositories[0] ?? ''; form.repository.disabled = !!autopilot;
    form.endpoint.value = autopilot?.endpoint ?? ''; form.acceptance.value = autopilot?.acceptance.join('\n') ?? ''; form.doneWhen.value = autopilot?.doneWhen ?? '';
    (autopilot?.roadmapFile ? form.source.file : form.source.here).checked = true; form.roadmapFile.value = autopilot?.roadmapFile ?? ''; form.section.value = autopilot?.roadmapSection ?? ''; form.roadmap.value = autopilot?.roadmapFile ? '' : autopilot?.roadmap ?? '';
    form.playbook.value = autopilot?.playbook ?? '';
    form.agent.value = autopilot?.agent ?? 'claude'; this.paintAgents(form, autopilot?.fallbacks ?? AGENTS.filter(id => id !== form.agent.value).slice(0, 1));
    form.reviewer.value = autopilot?.reviewer ?? 'none';
    form.mode.value = autopilot?.mode ?? (snapshot.autoAllowed ? 'full' : 'ask');
    for (const [key, select] of form.rules) select.value = (autopilot?.rules ?? presetRules('balanced'))[key];
    paintPreset(form);
    form.answerWithin.value = String(autopilot?.answerWithinHours ?? DEFAULT_ANSWER_HOURS); form.whileWaiting.value = autopilot?.whileWaiting ?? 'hold'; form.digest.value = String(autopilot?.digestHours ?? 6);
    form.destinations.replaceChildren(...snapshot.destinations.map(destination => {
      const box = node('input'); box.type = 'checkbox'; box.value = destination.value; box.checked = (autopilot?.destinations ?? ['telegram']).includes(destination.value);
      const label = node('label', '', 'apCheck'); label.append(box, node('span', destination.label)); return label;
    }));
    form.commit.checked = autopilot?.commit ?? true; form.pushBranches.checked = autopilot?.pushBranches ?? false; form.branch.value = autopilot?.branch ?? ''; form.afterItem.value = autopilot?.afterItem ?? '';
    const limits = autopilot?.limits ?? DEFAULT_LIMITS;
    form.hours.value = String(limits.hours); form.itemMinutes.value = String(limits.itemMinutes); form.retries.value = String(limits.retries); form.rounds.value = String(limits.endpointRounds); form.reserve.value = String(limits.reserve);
  }
  private paintAgents(form: Form, chosen?: AgentId[]) {
    const keep = chosen ?? [...form.fallbacks.querySelectorAll<HTMLInputElement>('input:checked')].map(box => box.value as AgentId);
    form.fallbacks.replaceChildren(...AGENTS.filter(id => id !== form.agent.value).map(id => {
      const box = node('input'); box.type = 'checkbox'; box.value = id; box.checked = keep.includes(id);
      const label = node('label', '', 'apCheck'); label.append(box, node('span', title(id))); return label;
    }));
    for (const option of form.reviewer.options) option.disabled = option.value === form.agent.value;
    if (form.reviewer.value === form.agent.value) form.reviewer.value = 'none';
  }
  private invalid(form: Form): string {
    if (!NAME.test(form.name.value)) return 'Name: up to 28 lowercase letters, numbers and hyphens.';
    if (!this.editing && this.snapshot?.autopilots.some(item => item.name === form.name.value)) return 'That name is taken.';
    if (!form.repository.value) return 'Approve a repository in Connections first.';
    if (!form.endpoint.value.trim()) return 'Describe the endpoint.';
    if (form.source.file.checked && !form.roadmapFile.value.trim()) return 'Give the roadmap file path.';
    if (form.source.here.checked && !/\S/.test(form.roadmap.value)) return 'Write at least one roadmap item.';
    if (/[\r\n]/.test(form.doneWhen.value) || /[\r\n]/.test(form.afterItem.value)) return 'Commands must be one line.';
    if (form.commit.checked && /^(?:main|master|devel|develop|development|staging|production|release)$/.test(form.branch.value.trim())) return 'Use a feature branch, not a protected one.';
    if (![...form.destinations.querySelectorAll<HTMLInputElement>('input:checked')].length) return 'Choose where reports go.';
    return '';
  }
  private paintForm() {
    const form = this.form; if (!form) return;
    const file = form.source.file.checked;
    form.roadmapFile.closest('label')!.hidden = !file; form.section.closest('label')!.hidden = !file; form.preview.hidden = !file || !form.preview.childElementCount;
    form.roadmap.closest('label')!.hidden = file; form.root.querySelector<HTMLElement>('.apGateButtons')!.hidden = file;
    form.branch.disabled = !form.commit.checked;
    for (const option of form.mode.options) if (option.value !== 'ask') option.disabled = !this.snapshot?.autoAllowed;
    form.mode.title = this.snapshot?.autoAllowed ? '' : 'Allow edits without asking first (the "Allow" button in Ready for a real run).';
    if (form.mode.value !== 'ask' && !this.snapshot?.autoAllowed) form.mode.value = 'ask';
    const problem = this.invalid(form); const busy = !!this.pending;
    for (const control of [form.save, form.check, form.start]) control.disabled = busy || !!problem;
    form.draft.disabled = busy || this.drafting || !!this.snapshot?.busy;
    form.draft.title = this.snapshot?.busy ? 'Background work holds the work slot; draft when it finishes.' : '';
    form.draft.textContent = this.drafting ? 'Suggesting…' : form.draftOut.childElementCount ? 'Suggest again' : 'Suggest with Jarvis';
    form.start.textContent = busy && this.pending === 'start' ? 'Starting…' : 'Save and start';
    if (!busy && (form.name.value || form.endpoint.value)) form.problem.textContent = problem;
  }
  private spec(form: Form): NonNullable<AutopilotRequest['spec']> {
    const int = (input: HTMLInputElement, fallback: number) => { const value = Number.parseInt(input.value, 10); return Number.isFinite(value) ? value : fallback; };
    const file = form.source.file.checked;
    const rules = Object.fromEntries([...form.rules].map(([key, select]) => [key, select.value])) as Record<RuleKey, RuleAction>;
    return {
      name: form.name.value, repository: form.repository.value, endpoint: form.endpoint.value.trim(),
      acceptance: form.acceptance.value.split('\n').map(line => line.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean).slice(0, 10),
      ...(form.doneWhen.value.trim() ? { doneWhen: form.doneWhen.value.trim() } : {}),
      ...(file ? { roadmapFile: form.roadmapFile.value.trim(), ...(form.section.value.trim() ? { roadmapSection: form.section.value.trim() } : {}) } : { roadmap: form.roadmap.value }),
      playbook: form.playbook.value.trim(), agent: form.agent.value as AgentId,
      fallbacks: [...form.fallbacks.querySelectorAll<HTMLInputElement>('input:checked')].map(box => box.value as AgentId),
      ...(form.reviewer.value !== 'none' ? { reviewer: form.reviewer.value as AgentId } : {}), mode: form.mode.value as 'ask' | 'auto' | 'full', rules,
      answerWithinHours: Math.min(Math.max(int(form.answerWithin, 0), 0), 168), whileWaiting: form.whileWaiting.value as 'continue' | 'hold', digestHours: Math.min(Math.max(int(form.digest, 6), 0), 72),
      destinations: [...form.destinations.querySelectorAll<HTMLInputElement>('input:checked')].map(box => box.value), commit: form.commit.checked, ...(form.pushBranches.checked ? { pushBranches: true } : {}),
      ...(form.commit.checked && form.branch.value.trim() ? { branch: form.branch.value.trim() } : {}), ...(form.afterItem.value.trim() ? { afterItem: form.afterItem.value.trim() } : {}),
      limits: { hours: Math.min(Math.max(int(form.hours, 72), 1), 336), itemMinutes: Math.min(Math.max(int(form.itemMinutes, 90), 10), 480), retries: Math.min(Math.max(int(form.retries, 2), 0), 5),
        endpointRounds: Math.min(Math.max(int(form.rounds, 2), 0), 5), reserve: Math.min(Math.max(int(form.reserve, 10), 0), 50) },
    };
  }
  /** Saving always comes first; starting then runs the readiness checks on the host. */
  private submit(action: 'save' | 'check' | 'start') {
    const form = this.form; if (!form || this.invalid(form) || this.pending) return;
    form.problem.textContent = '';
    this.send({ action, spec: this.spec(form), ...(action === 'start' ? { name: form.name.value } : {}) });
  }
  private paintChecks(checks: ReadinessCheck[]) {
    const form = this.form; if (!form) return;
    form.checks.replaceChildren(...checks.map(check => this.checkItem(check)));
  }
  /** The form as text, so a second suggestion keeps what you wrote and uses your answers. */
  private describe(form: Form): string {
    const rules = [...form.rules].map(([key, select]) => `${key}=${select.value}`).join(', ');
    return [`Name: ${form.name.value}`, `Endpoint: ${form.endpoint.value}`, `Endpoint criteria: ${form.acceptance.value.replace(/\n/g, '; ')}`, `Done when: ${form.doneWhen.value}`,
      form.source.file.checked ? `Roadmap file: ${form.roadmapFile.value}${form.section.value ? `, section ${form.section.value}` : ''}` : `Roadmap:\n${form.roadmap.value}`,
      `Standing instructions: ${form.playbook.value}`, `Agent: ${form.agent.value}; reviewer: ${form.reviewer.value}; fallbacks: ${[...form.fallbacks.querySelectorAll<HTMLInputElement>('input:checked')].map(box => box.value).join(', ') || 'none'}`,
      `Rules: ${rules}; answer within ${form.answerWithin.value} h; digest every ${form.digest.value} h`, `Branch: ${form.branch.value}; commit each item: ${form.commit.checked}; hours ${form.hours.value}; minutes per item ${form.itemMinutes.value}`,
      `Fields the owner edited themselves: ${[...form.root.querySelectorAll<HTMLElement>('[data-touched="true"]')].map(control => control.closest('label')?.querySelector('.apLabel')?.textContent ?? control.getAttribute('aria-label') ?? '').filter(Boolean).join(', ') || 'none'}`].join('\n');
  }
  private requestPreview() {
    const form = this.form; if (!form || !form.source.file.checked || !form.roadmapFile.value.trim() || !form.repository.value) return;
    this.post({ type: 'autopilot', action: 'preview', preview: { repository: form.repository.value, roadmapFile: form.roadmapFile.value.trim(), ...(form.section.value.trim() ? { roadmapSection: form.section.value.trim() } : {}) } });
  }
  /** Exactly what Autopilot will treat as work and as criteria in that file or section. */
  private paintPreview(preview: RoadmapPreview) {
    const form = this.form; if (!form || preview.file !== form.roadmapFile.value.trim()) return;
    form.sections.replaceChildren(...preview.sections.map(section => new Option(`${section.todo} to do, ${section.done} done`, section.title)));
    const open = preview.work.filter(item => item.mark === 'todo'); const criteria = preview.criteria.filter(item => item.mark === 'todo');
    const head = !preview.found ? `No heading matches "${preview.section}". Sections with checklists: ${preview.sections.map(section => section.title).join(' · ') || 'none'}`
      : `${open.length} item${open.length === 1 ? '' : 's'} to do${preview.section ? ` in "${preview.section}"` : ''}, ${preview.work.length - open.length} already done${criteria.length ? `, ${criteria.length} open acceptance criteria` : ''}.`;
    const list = node('ol', '', 'apPreviewList');
    for (const item of open.slice(0, 12)) { const entry = node('li', `${item.gate ? 'Gate: ' : ''}${item.text}`); if (item.partial) entry.append(node('span', 'partly done', 'apTag')); list.append(entry); }
    const parts: HTMLElement[] = [node('p', head, `apPreviewHead${preview.found && open.length ? '' : ' warn'}`)];
    if (open.length) parts.push(list);
    if (open.length > 12) parts.push(node('p', `…and ${open.length - 12} more.`, 'apHint'));
    if (criteria.length) { const more = node('details'); more.append(node('summary', 'Acceptance criteria every step sees')); const items = node('ul'); for (const item of criteria.slice(0, 12)) items.append(node('li', item.text)); more.append(items); parts.push(more); }
    if (!preview.section && preview.sections.length > 1) parts.push(node('p', 'Tip: pick one section (heading) so Autopilot works on one milestone at a time.', 'apHint'));
    form.preview.replaceChildren(...parts); this.paintForm();
  }
  /** Fills every field Jarvis suggested that you have not edited, and marks it "suggested" until you change it. */
  private applyDraft(draft: AutopilotDraft) {
    const form = this.form; if (!form) return;
    const set = (control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string | undefined) => {
      if (value === undefined || control.dataset.touched === 'true' || control.disabled) return;
      if (control.value !== value) { control.value = value; } control.dataset.suggested = 'true';
    };
    if (!this.editing) set(form.name, draft.name);
    set(form.endpoint, draft.endpoint); set(form.acceptance, draft.acceptance.length ? draft.acceptance.join('\n') : undefined); set(form.doneWhen, draft.doneWhen);
    if (draft.roadmapFile && form.roadmapFile.dataset.touched !== 'true') {
      form.source.file.checked = true; set(form.roadmapFile, draft.roadmapFile); set(form.section, draft.roadmapSection ?? '');
      if (draft.preview) this.paintPreview(draft.preview);
    } else if (draft.roadmap.length && form.roadmap.dataset.touched !== 'true') {
      form.source.here.checked = true; set(form.roadmap, draft.roadmap.map(item => `- [ ] ${item.replace(/^\s*[-*]\s*(\[[ xX-]\]\s*)?/, '')}`).join('\n'));
    }
    set(form.playbook, draft.playbook);
    if (draft.branch && form.branch.dataset.touched !== 'true') { set(form.branch, draft.branch); form.commit.checked = true; }
    if (draft.reviewer && form.reviewer.dataset.touched !== 'true') set(form.reviewer, draft.reviewer === form.agent.value ? 'none' : draft.reviewer);
    if (draft.fallbacks && form.fallbacks.dataset.touched !== 'true') { this.paintAgents(form, draft.fallbacks); form.fallbacks.dataset.suggested = 'true'; }
    if (draft.preset || draft.rules) {
      const rules = { ...presetRules(draft.preset ?? 'balanced'), ...draft.rules };
      for (const [key, select] of form.rules) set(select, rules[key]);
      paintPreset(form);
    }
    if (draft.answerWithinHours !== undefined) set(form.answerWithin, String(draft.answerWithinHours));
    if (draft.digestHours !== undefined) set(form.digest, String(draft.digestHours));
    if (draft.itemMinutes !== undefined) set(form.itemMinutes, String(draft.itemMinutes));
    if (draft.hours !== undefined) set(form.hours, String(draft.hours));
    const suggested = form.root.querySelectorAll('[data-suggested="true"]').length;
    const out: HTMLElement[] = [node('p', `Jarvis suggested ${suggested} field${suggested === 1 ? '' : 's'} (marked in violet). Edit anything; "Suggest again" keeps what you changed.`, 'apHint')];
    if (draft.notes) out.push(node('p', draft.notes, 'apSuggestNotes'));
    if (draft.reasons?.length) { const list = node('ul', '', 'apReasons'); for (const reason of draft.reasons) list.append(node('li', reason)); out.push(node('strong', 'Why these choices'), list); }
    if (draft.questions.length) { const list = node('ul', '', 'apQuestions'); for (const question of draft.questions) list.append(node('li', question)); out.push(node('strong', 'Jarvis would ask you'), list); }
    form.draftOut.replaceChildren(...out);
    form.notes.placeholder = draft.questions.length ? 'Your answers to the questions above, then "Suggest again".' : form.notes.placeholder;
    this.paintForm();
  }
  private closeEditor() {
    this.form?.root.remove(); this.form = undefined; this.editing = undefined; this.drafting = false; this.paint(); this.create.focus();
  }
}
