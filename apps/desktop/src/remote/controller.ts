import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { AwayMode, awaySummary, type AwayCheck } from '../../../vscode/src/away.js';
import { appendFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { AutopilotHostMessage, AutopilotRequest, AutopilotSnapshot, AutopilotView, MissionRequest, RemoteSheet, RoutineRequest, RoutinesSnapshot } from '../../../vscode/src/protocol.js';
import { Autopilots, DEFAULT_ANSWER_HOURS, specFromDraft, type Autopilot, type AutopilotDecision, type AutopilotSpec } from './autopilot.js';
import { AUTOPILOT_OPTION_LABEL, DEFAULT_LIMITS, presetOf, presetRules, type AutopilotOption } from './autopilot-policy.js';
import { renderRoadmap } from './roadmap.js';
import { quotaLines } from './quota.js';
import type { Secrets, Settings } from '../../../vscode/src/platform.js';
import type { DesktopState } from '../platform.js';
import type { JsonFile } from '../store.js';
import type { TurnEvent } from '../turns.js';
import { chunks, RemoteBridge, type AuditEvent, type Pairing, type RemoteStore, type RemoteWorkspace } from './bridge.js';
import { RemoteRepositories } from './repositories.js';
import { duration, interval, Routines, type CatchUp, type Notify, type Routine, type RoutineMode, type SessionTask } from './routines.js';
import { Missions, OPTION_LABEL, type DecisionOption, type Mission } from './missions.js';
import { DeliveryError, Outbox, type Owner } from './outbox.js';
import { sendMail, SmtpError, smtpConfig, SMTP_FROM_ENV, SMTP_URL_ENV, type SmtpConfig } from './email.js';
import { clipText, deliveryDecision, destinationLabel, EmailAddresses, JobSettings, missionDecision, missionItem, missionLine, parseDestinations, routineDetail, routineItem, routineLine, runLine } from './jobs.js';
import { at, hostZone, parseSchedule } from './schedule.js';
import { TelegramError } from './telegram.js';
import { AGENT_IDS, type AgentId } from '../../../vscode/src/agents/types.js';
import type { RemoteSpeech } from './speech.js';
import type { RemoteReplies, ReplyPolicy } from './replies.js';
import { fatal, TELEGRAM_CAPABILITIES, TelegramAdapter } from './telegram.js';
import type { ChannelAdapter, Outbound, Sender } from './types.js';

/** Where the bot token is kept in the app's encrypted secrets. */
export const TELEGRAM_TOKEN_KEY = 'remote.telegram';
/** For development: a token from the environment is used instead of the saved one. Never written anywhere. */
export const TELEGRAM_TOKEN_ENV = 'JARVIS_TELEGRAM_BOT_TOKEN';

/** The paired phone and the per-folder phone chat, in the desktop state file. */
export function stateStore(state: JsonFile<DesktopState>): RemoteStore {
  const save = () => { void state.save(); };
  return {
    pairing: () => state.data.global.remotePairing as Pairing | undefined,
    setPairing: pairing => { if (pairing) state.data.global.remotePairing = pairing; else delete state.data.global.remotePairing; save(); },
    remotePane: folder => state.data.folders[folder]?.['jarvis.remotePane'] as string | undefined,
    setRemotePane: (folder, paneId) => {
      const values = (state.data.folders[folder] ??= {});
      if (paneId) values['jarvis.remotePane'] = paneId; else delete values['jarvis.remotePane'];
      save();
    },
  };
}

export interface RemoteControlOptions {
  /** Machine-local ownership, shared by desktop and VS Code. Tests may omit it. */
  ownership?: { acquire(token: string): Promise<boolean>; release(token?: string): void };
  awayHost?: { label: string; inspect(): Promise<AwayCheck[]>; keepAwake?(enabled: boolean): void; lifecycle(): AwayCheck; keepsAwake?(): boolean };
  awayChanged?(snapshot: import('../../../vscode/src/away.js').AwaySnapshot): void;
  /** Saved routines or their run state changed: an open Routines dialog updates. */
  routinesChanged?(snapshot: RoutinesSnapshot): void;
  /** Autopilot state changed: an open Autopilot view updates. */
  autopilotChanged?(message: AutopilotHostMessage): void;
  settings: Settings;
  secrets: Secrets;
  state: JsonFile<DesktopState>;
  userData: string;
  env?: NodeJS.ProcessEnv;
  /** Desktop injects Electron's native network stack, including the operating system's network/proxy settings. */
  fetch?: typeof fetch;
  /** Something the tray, the settings sheet or the window should reflect changed. paired: a phone was just paired. */
  changed(paired: boolean): void;
  /** The bridge's own speech worker for voice notes (Phase 2). Without it, the phone is asked to type instead. */
  speech?: Pick<RemoteSpeech, 'installed' | 'transcribe'>;
  replies?: Pick<RemoteReplies, 'render'>;
  openRepository?(path: string): Promise<void> | void;
  routineSession?(task: SessionTask, path: string): RoutineSession;
  adapter?(token: string, offset: { get(): number | undefined; set(value: number): void }, health: (online: boolean) => void): ChannelAdapter & { call?<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> };
}
export interface RoutineSession {
  workspace: RemoteWorkspace;
  observe(listener: (event: TurnEvent) => void): { dispose(): void };
  run(signal: AbortSignal): Promise<string>;
  /** The provider's latest usage report in this session (plan windows), for the quota governor. */
  usage?(): import('../../../vscode/src/agents/types.js').Usage | undefined;
  dispose(): void;
}

/** Starts and stops the phone remote with its setting and token, and keeps one bridge across restarts and folder changes. */
export class RemoteControl {
  readonly bridge: RemoteBridge;
  readonly away: AwayMode;
  private adapter: (ChannelAdapter & { call?<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> }) | undefined;
  private abort: AbortController | undefined;
  private runningToken: string | undefined;
  private bot: string | undefined;
  private problem: string | undefined;
  /** Whether Telegram answered the running adapter's last request; undefined until it first does or fails. */
  private online: boolean | undefined;
  private refreshing: Promise<void> = Promise.resolve();
  private generation = 0;
  private workspace: RemoteWorkspace | undefined;
  private folder: string | undefined;
  readonly repositories: RemoteRepositories;
  readonly routines: Routines;
  readonly missions: Missions;
  readonly autopilots: Autopilots;
  readonly outbox: Outbox;
  readonly jobSettings: JobSettings;
  readonly emails: EmailAddresses;
  /** Decision buttons sent to the phone: mission decisions and failed deliveries. */
  private readonly decisionTokens = new Map<string, { key: string; mission?: string; decision?: string; delivery?: string; option: DecisionOption | AutopilotOption | 'discard' }>();
  private readonly routineBridges = new Set<RemoteBridge>();
  private readonly announced = new Set<string>();
  private readonly announcing = new Set<string>();
  private inputBridge: RemoteBridge | undefined;

  constructor(private readonly options: RemoteControlOptions) {
    this.repositories = new RemoteRepositories(options.state);
    // The bridge always talks through whichever adapter is running now.
    const current: ChannelAdapter = {
      channel: 'telegram',
      capabilities: TELEGRAM_CAPABILITIES,
      start: () => Promise.resolve(),
      send: (to: Sender, message: Outbound) => this.adapter ? this.adapter.send(to, message) : Promise.reject(new Error('The phone remote is off.')),
    };
    this.bridge = new RemoteBridge({
      adapter: current, store: stateStore(options.state),
      ceiling: () => options.settings.get<string>('remoteModeCeiling', 'ask') === 'auto' ? 'auto' : 'ask',
      audit: event => this.audit(event),
      changed: () => this.pairingChanged(),
      ...(options.speech ? { speech: options.speech } : {}),
      confirmVoice: () => options.settings.get('remoteVoiceConfirm', false),
      ...(options.replies ? { replies: options.replies } : {}),
      replyPolicy: () => options.settings.get<ReplyPolicy>('remoteVoiceReplies', 'voice'),
      notifyLocal: () => this.away?.enabled || options.settings.get('remoteNotifyLocal', false),
      reminderMinutes: () => options.settings.get('remoteAskReminderMinutes', 0),
      command: (name, args) => this.command(name, args),
    });
    this.jobSettings = new JobSettings(options.state);
    this.emails = new EmailAddresses(options.state);
    this.outbox = new Outbox({ state: options.state, send: delivery => this.transport(delivery), quiet: owner => this.jobSettings.quiet(owner), changed: () => this.jobsChanged() });
    const available = () => this.connected && !!this.bridge.pairing;
    // Missions and Autopilot keep working through a Telegram outage while the remote is on; questions wait for it to return.
    const working = () => this.running && !!this.bridge.pairing;
    this.routines = new Routines({ state: options.state, pairing: () => this.bridge.pairing, available, outbox: this.outbox, blocked: () => !!this.missions?.busy || !!this.autopilots?.busy,
      run: (task, signal) => this.runSession(task, { repository: task.repository, repositoryPath: task.repositoryPath, owner: task.owner, label: `Routine ${task.name}` }, signal),
      changed: () => this.jobsChanged() });
    this.missions = new Missions({ state: options.state, pairing: () => this.bridge.pairing, available: working, outbox: this.outbox, blocked: () => this.routines.busy || !!this.autopilots?.busy,
      resolve: name => this.repositories.resolve(name), changed: () => this.jobsChanged(),
      decide: async mission => {
        // An Autopilot answers its missions' decisions by its rules, and escalates only those you asked to see.
        if (this.autopilots?.owns(mission)) { void this.autopilots.tick().catch(() => {}); return; }
        const id = mission.decision?.id; await this.announce(mission); if (id) this.announced.add(id);
      },
      provider: mission => this.autopilots?.provider(mission), limited: (mission, resetsAt) => this.autopilots?.limited(mission, resetsAt),
      run: (spec, signal) => this.runSession({ id: `mission-${spec.session}`, name: spec.name, agent: spec.agent, mode: spec.mode, prompt: spec.prompt, ...(spec.allow ? { allow: spec.allow } : {}) },
        { repository: spec.repository, repositoryPath: spec.repositoryPath, label: `Mission ${spec.name}` }, signal) });
    this.autopilots = new Autopilots({ state: options.state, pairing: () => this.bridge.pairing, available: working, outbox: this.outbox, missions: this.missions,
      resolve: name => this.repositories.resolve(name), autoAllowed: () => this.autoAllowed, blocked: () => this.routines.busy, changed: () => this.jobsChanged(),
      run: (spec, signal) => this.runSession({ id: `autopilot-${spec.session}`, name: spec.name, agent: spec.agent, mode: spec.mode, prompt: spec.prompt },
        { repository: spec.repository, repositoryPath: spec.repositoryPath, label: `Autopilot ${spec.name}` }, signal),
      ask: async (autopilot, decision) => { await this.askAutopilot(autopilot, decision); this.announced.add(decision.id); },
      extraChecks: autopilot => this.autopilotChecks(autopilot),
      escalate: async mission => { const id = mission.decision?.id; await this.announce(mission); if (id) this.announced.add(id); } });
    this.away = new AwayMode({
      host: options.awayHost?.label ?? 'Jarvis host',
      context: () => {
        const chats = this.workspace?.chats() ?? [];
        const selected = chats.find(chat => chat.id === stateStore(options.state).remotePane(this.folder ?? ''));
        return { project: this.folder ? basename(this.folder) : '',
          ...(this.bridge.pairing ? { owner: JSON.stringify([this.bridge.pairing.userId, this.bridge.pairing.chatId]) } : {}),
          checks: [
            { id: 'telegram', label: 'Telegram', level: this.connected && this.bridge.pairing ? 'ok' : 'blocked', detail: this.connected ? this.bridge.pairing ? 'Connected and paired to this host.' : 'Pair your phone in Connections.' : this.running ? 'Telegram is offline; retrying. Keep this host online and check Connections.' : 'Connect Telegram to this host and wait for it to become online.' },
            { id: 'project', label: 'Selected project', level: this.folder && selected ? 'ok' : 'blocked', detail: this.folder && selected ? 'Phone requests target ' + selected.title.slice(0, 80) + '.' : 'Open your project and connect the selected chat to Telegram.' },
            options.awayHost?.lifecycle() ?? { id: 'lifecycle', label: 'Host lifetime', level: 'warning', detail: 'Keep this host running and online; closing it stops phone work.' },
          ],
          tasks: chats.filter(chat => chat.busy || chat.waiting || chat.queued).map(chat => ({ id: chat.id, title: chat.title.slice(0, 100), state: chat.waiting ? 'waiting' as const : chat.busy ? 'working' as const : 'queued' as const, queued: chat.queued, local: true, ...(chat.agent ? { agent: chat.agent } : {}) })),
          routines: this.routines.list().map(task => ({ name: task.name, repository: task.repository, agent: task.agent, enabled: task.enabled, status: task.status ?? 'not run', nextAt: task.nextAt, reportPending: this.outbox.list(task.owner).some(item => item.source === task.name && item.state === 'queued') })),
        };
      },
      inspect: async () => {
        const checks: AwayCheck[] = [];
        try { if (!this.folder || !(await stat(this.folder)).isDirectory()) throw new Error(); }
        catch { checks.push({ id: 'project-path', label: 'Project folder', level: 'blocked', detail: 'The selected folder is unavailable on this host.' }); }
        const chats = this.workspace?.chats() ?? [];
        const selected = chats.find(chat => chat.id === stateStore(options.state).remotePane(this.folder ?? ''));
        const ids = [...new Set([...chats.filter(chat => chat.busy || chat.queued || chat.id === selected?.id).flatMap(chat => chat.agent ? [chat.agent] : []), ...this.routines.list().filter(task => task.enabled || task.status === 'running').map(task => task.agent)])];
        checks.push(...(this.workspace?.providers ? await this.workspace.providers(ids) : [{ id: 'providers', label: 'Provider login', level: 'warning' as const, detail: 'Provider account checks are unavailable. Verify sign-in locally.' }]));
        checks.push(...(options.awayHost ? await options.awayHost.inspect() : [{ id: 'power', label: 'Power and sleep', level: 'warning' as const, detail: 'Power and sleep could not be verified for this host.' }]));
        return checks;
      },
      // Away and running Autopilots share the host's sleep inhibitor: it is held while either wants it.
      ...(options.awayHost?.keepAwake ? { keepAwake: enabled => { this.awayAwake = enabled; this.applyAwake(); } } : {}),
      changed: snapshot => options.awayChanged?.(snapshot),
      send: async (text, owner) => {
        const pairing = this.bridge.pairing;
        if (!pairing || JSON.stringify([pairing.userId, pairing.chatId]) !== owner || !this.connected) throw new Error('Away owner is no longer connected.');
        await this.report(text, pairing);
      },
    });
    this.wasPaired = !!this.bridge.pairing;
  }
  private wasPaired: boolean;
  private awayAwake = false;
  private awake = false;
  private phone: { askedAt?: number; answeredAt?: number; id?: string } = {};
  private applyAwake() {
    const want = this.awayAwake || (this.running && this.autopilots.list().some(item => item.state === 'running'));
    if (want === this.awake) return;
    this.awake = want; this.options.awayHost?.keepAwake?.(want);
  }
  /** The bridge reports pairing, unpairing and new codes; a new pairing is told apart so the desktop can announce it. */
  private pairingChanged() {
    const paired = !!this.bridge.pairing;
    this.options.changed(paired && !this.wasPaired);
    this.wasPaired = paired;
    if (!paired) this.away?.reset();
  }

  get enabled() { return this.options.settings.get('remoteEnabled', false); }
  get running() { return !!this.abort; }
  /** On, and Telegram is answering: what the red or green indicator shows. */
  get connected() { return this.running && this.online === true; }
  private get env() { return this.options.env ?? process.env; }
  async token(): Promise<string | undefined> { return this.env[TELEGRAM_TOKEN_ENV]?.trim() || (await this.options.secrets.get(TELEGRAM_TOKEN_KEY))?.trim() || undefined; }
  async tokenSource(): Promise<RemoteSheet['token']> {
    if (this.env[TELEGRAM_TOKEN_ENV]?.trim()) return 'environment';
    return (await this.options.secrets.get(TELEGRAM_TOKEN_KEY)) ? 'saved' : 'none';
  }

  attach(workspace: RemoteWorkspace | undefined, folder: string | undefined) {
    if (this.folder !== folder || this.workspace !== workspace) this.away?.reset();
    this.workspace = workspace; this.folder = folder;
    this.bridge.attach(workspace, folder);
  }
  turn(event: TurnEvent) {
    this.away.observe(event); if (this.running) void this.bridge.turn(event); }

  /** Starts, restarts or stops polling to match the setting and the token. Serialized, so quick toggles cannot overlap. */
  refresh(): Promise<void> {
    this.refreshing = this.refreshing.then(() => this.apply(), () => this.apply());
    return this.refreshing;
  }
  private async apply() {
    const generation = this.generation;
    const token = this.enabled ? await this.token() : undefined;
    if (generation !== this.generation) return;
    if (this.abort && token === this.runningToken) return;
    this.stop();
    if (!token) { this.options.changed(false); return; }
    const ownershipGeneration = this.generation;
    if (this.options.ownership && !await this.options.ownership.acquire(token)) {
      this.problem = 'Telegram is connected to another Jarvis session. Click Connect Telegram to move it here.';
      this.options.changed(false); return;
    }
    if (ownershipGeneration !== this.generation || !this.enabled) { this.options.ownership?.release(); return; }
    const startup = this.generation;
    // Update IDs belong to a bot. Reusing another bot's offset can discard all its messages.
    const botKey = createHash('sha256').update(token).digest('hex');
    if (this.options.state.data.global.remoteOffsetBot !== botKey) {
      delete this.options.state.data.global.remoteOffset;
      this.options.state.data.global.remoteOffsetBot = botKey;
      await this.options.state.save();
    }
    if (startup !== this.generation || !this.enabled) return;
    const offset = {
      get: () => this.options.state.data.global.remoteOffset as number | undefined,
      set: (value: number) => { this.options.state.data.global.remoteOffset = value; void this.options.state.save(); },
    };
    const abort = new AbortController();
    const health = (online: boolean) => {
      if (this.abort !== abort || this.online === online) return;
      this.online = online;
      this.options.changed(false);
      if (online) this.announcePending();
    };
    const adapter = this.options.adapter?.(token, offset, health) ?? new TelegramAdapter({ token, offset, health,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}), log: text => console.warn(`Jarvis remote ${new Date().toISOString()}: ${text}`) });
    this.adapter = adapter; this.abort = abort; this.runningToken = token; this.problem = undefined; this.bot = undefined; this.online = undefined;
    this.options.changed(false);
    // getMe answering also proves the connection, before the first long poll returns.
    void adapter.call?.<{ username?: string }>('getMe', {}, abort.signal).then(me => {
      if (this.abort !== abort) return;
      this.bot = me.username ? `@${me.username}` : undefined;
      // A late getMe response must not overwrite a polling failure or conflict.
      if (this.online === undefined) health(true); else this.options.changed(false);
    }, () => {});
    this.routines.start(); this.missions.start(); this.autopilots.startLoop();
    adapter.start(event => abort.signal.aborted ? undefined : this.inbound(event), abort.signal).catch(error => {
      if (this.abort !== abort) return;
      this.problem = fatal(error) ? 'Telegram rejected the bot token. Paste a valid one below.' : `The phone remote stopped: ${error instanceof Error ? error.message : String(error)}`;
      this.stop(false);
      this.options.changed(false);
    });
  }
  stop(clearProblem = true) {
    this.away?.stop();
    this.options.ownership?.release(this.runningToken);
    this.routines.stop(); this.missions.stop(); this.autopilots.stopLoop();
    for (const bridge of this.routineBridges) bridge.attach(undefined, undefined);
    this.inputBridge = undefined;
    this.generation++;
    this.abort?.abort();
    this.abort = undefined; this.adapter = undefined; this.runningToken = undefined; this.online = undefined;
    this.bridge.attach(this.workspace, this.folder);
    if (clearProblem) this.problem = undefined;
  }

  async saveToken(token: string) {
    if (token) await this.options.secrets.store(TELEGRAM_TOKEN_KEY, token); else await this.options.secrets.delete(TELEGRAM_TOKEN_KEY);
    await this.refresh();
  }
  /** Pairing needs the bot to listen, so asking for a code also turns the remote on. */
  async pair() {
    if (!await this.token()) throw new Error('Save a Telegram bot token before pairing your phone.');
    if (!this.enabled) await this.options.settings.update('remoteEnabled', true);
    await this.refresh();
    this.bridge.startPairing();
  }
  async unpair() {
    await this.routines.pauseAll();
    this.stop();
    this.bridge.unpair();
    await this.options.settings.update('remoteEnabled', false);
    this.options.changed(false);
  }

  async sheet(): Promise<RemoteSheet> {
    const token = await this.tokenSource();
    const pairing = this.bridge.pairing;
    const code = this.bridge.pairingCode;
    const status = this.problem ?? (token === 'none' ? '' : !this.enabled ? 'Turn on "Phone remote (Telegram)" above to connect.'
      : !this.running || this.online === undefined ? 'Connecting…'
      : this.online ? `Connected${this.bot ? ` as ${this.bot}` : ''}.` : 'Cannot reach Telegram; retrying.');
    const repositories = this.repositories.list();
    return { token, on: this.enabled, connected: this.connected, status, ...(this.options.ownership && this.folder ? { sessionId: stateStore(this.options.state).remotePane(this.folder) } : {}), ...(pairing ? { paired: pairing.name ?? 'your Telegram account' } : {}), ...(code ? { code: code.value, codeExpiresAt: code.expiresAt, ...(this.bot && /^@[a-zA-Z0-9_]{5,32}$/.test(this.bot) ? { pairUrl: `https://t.me/${this.bot.slice(1)}?start=${code.value}` } : {}) } : {}),
      ...(this.options.openRepository ? { repositories, canAllowFolder: !!this.folder, currentRepository: repositories.find(repo => repo.path === this.folder)?.name ?? '' } : {}) };
  }

  /** Explicit local action: connect the selected existing chat, including its conversation context. */
  selectSession(paneId: string) {
    if (!this.folder || !this.workspace?.chats().some(chat => chat.id === paneId)) throw new Error('Open a repository and select an existing chat first.');
    stateStore(this.options.state).setRemotePane(this.folder, paneId);
    this.options.changed(false);
  }

  async allowCurrentFolder() {
    if (!this.folder) throw new Error('Open the repository folder on the desktop first.');
    await this.repositories.allow(this.folder); this.options.changed(false);
  }
  async revokeRepository(name: string) {
    for (const task of this.routines.list().filter(task => task.repository === name)) await this.routines.change(task.name, 'stop');
    for (const autopilot of this.autopilots.list().filter(item => item.repository === name && (item.state === 'running' || item.state === 'paused'))) await this.autopilots.stop(autopilot.name);
    for (const mission of this.missions.list().filter(item => item.repository === name && !['done', 'failed', 'aborted'].includes(item.state))) await this.missions.abort(mission.name);
    await this.repositories.remove(name); this.options.changed(false);
  }
  private async inbound(event: import('./types.js').Inbound) {
    const paired = this.bridge.pairing;
    if (paired && event.from?.userId === paired.userId && event.from.chatId === paired.chatId) {
      if (event.kind === 'choice' && this.decisionTokens.has(event.token)) return this.decideChoice(event.token, event.id);
      if (event.kind === 'choice') {
        const bridge = [...this.routineBridges].find(item => item.accepts(event));
        this.inputBridge = bridge;
        if (bridge) return bridge.inbound(event);
      }
      if (event.kind === 'text' && this.inputBridge?.accepts(event)) return this.inputBridge.inbound(event);
    }
    return this.bridge.inbound(event);
  }
  private async report(text: string, owner: Routine['owner']) {
    const pairing = this.bridge.pairing; const adapter = this.adapter;
    if (!pairing || !adapter) throw new Error('Telegram is not connected.');
    if (pairing.userId !== owner.userId || pairing.chatId !== owner.chatId) throw new Error('Pairing changed; the report remains saved for its owner.');
    const to: Sender = { channel: 'telegram', userId: pairing.userId, chatId: pairing.chatId };
    const parts = chunks(text);
    if (parts) await adapter.send(to, { kind: 'text', text, format: 'markdown' });
    else await adapter.send(to, { kind: 'file', name: 'jarvis-report.md', bytes: Buffer.from(text), caption: text.slice(0, 200) });
  }
  /** SMTP settings come from the host's private environment, like the bot token. Undefined when email is not set up. */
  smtp(): SmtpConfig | undefined {
    const env = this.env;
    return smtpConfig(env[SMTP_URL_ENV], env[SMTP_FROM_ENV]);
  }
  /** One outbox destination. Offline or re-paired owners wait (blocked); network ambiguity is uncertain, never "sent". */
  private async transport(delivery: { destination: string; owner: Owner; subject: string; text: string }): Promise<string | undefined> {
    if (delivery.destination === 'telegram') {
      const pairing = this.bridge.pairing;
      if (!pairing || pairing.userId !== delivery.owner.userId || pairing.chatId !== delivery.owner.chatId) throw new DeliveryError('Waiting for its owner to be paired again.', 'blocked');
      if (!this.adapter || !this.connected) throw new DeliveryError('Telegram is not connected.', 'blocked');
      try { await this.report(delivery.text, pairing); return undefined; }
      catch (error) { throw new DeliveryError(error instanceof Error ? error.message : String(error), error instanceof TelegramError && error.code > 0 ? 'failed' : 'uncertain'); }
    }
    if (delivery.destination.startsWith('email:')) {
      const address = delivery.destination.slice(6);
      let config: SmtpConfig | undefined;
      try { config = this.smtp(); } catch (error) { throw new DeliveryError(error instanceof Error ? error.message : String(error), 'blocked'); }
      if (!config) throw new DeliveryError(`Email is not configured on this host (${SMTP_URL_ENV}).`, 'blocked');
      if (!this.emails.verified(delivery.owner, address)) throw new DeliveryError('The address is no longer verified for this owner.', 'rejected');
      try { return await sendMail(config, address, delivery.subject, delivery.text); }
      catch (error) { throw new DeliveryError(error instanceof Error ? error.message : String(error), error instanceof SmtpError && error.uncertain ? 'uncertain' : 'failed'); }
    }
    throw new DeliveryError('Unknown destination.', 'failed');
  }
  /** Repaints an open Routines dialog and tells the phone about deliveries that need a decision. */
  private jobsChanged() {
    this.applyAwake();
    this.options.routinesChanged?.(this.routinesSnapshot());
    this.options.autopilotChanged?.({ type: 'autopilot', snapshot: this.autopilotSnapshot() });
    const pairing = this.bridge.pairing;
    if (!pairing || !this.connected) return;
    for (const item of this.outbox.list(pairing)) {
      if ((item.state !== 'failed' && item.state !== 'uncertain') || (item as { announced?: boolean }).announced) continue;
      if (this.announcing.has(item.id)) continue;
      this.announcing.add(item.id);
      // Marked only once the phone has the message, so a failed send is announced again later.
      void this.ask(deliveryDecision(item).text, `delivery:${item.id}`, deliveryDecision(item).options.map(option => ({ delivery: item.id, option: option.value })), pairing)
        .then(() => { (item as { announced?: boolean }).announced = true; return this.options.state.save(); }).catch(() => {}).finally(() => this.announcing.delete(item.id));
    }
  }
  /** Decisions raised while Telegram was off (for example missions interrupted by a restart) are sent once it is online. */
  private announcePending() {
    for (const { mission, decision } of this.missions.decisions()) {
      if (this.announced.has(decision.id) || (this.autopilots.owns(mission) && !this.autopilots.escalated(decision.id))) continue;
      void this.announce(mission).then(() => { this.announced.add(decision.id); }).catch(() => {});
    }
    for (const { autopilot, decision } of this.autopilots.decisions()) {
      if (this.announced.has(decision.id)) continue;
      void this.askAutopilot(autopilot, decision).then(() => { this.announced.add(decision.id); }).catch(() => {});
    }
    this.jobsChanged();
  }
  private async ask(text: string, key: string, choices: { mission?: string; decision?: string; delivery?: string; option: DecisionOption | AutopilotOption | 'discard' }[], owner: Owner) {
    const pairing = this.bridge.pairing; const adapter = this.adapter;
    if (!pairing || !adapter || pairing.userId !== owner.userId || pairing.chatId !== owner.chatId) throw new Error('Telegram is not connected to this owner.');
    for (const [token, item] of this.decisionTokens) if (item.key === key) this.decisionTokens.delete(token);
    while (this.decisionTokens.size > 200) this.decisionTokens.delete(this.decisionTokens.keys().next().value!);
    const label = (option: DecisionOption | AutopilotOption | 'discard') => option === 'discard' ? 'Discard' : (OPTION_LABEL as Record<string, string>)[option] ?? AUTOPILOT_OPTION_LABEL[option as AutopilotOption];
    const buttons = choices.map(choice => { const token = `d${randomBytes(6).toString('base64url')}`; this.decisionTokens.set(token, { key, ...choice }); return { label: label(choice.option), token }; });
    const to: Sender = { channel: 'telegram', userId: pairing.userId, chatId: pairing.chatId };
    const body = text.length > 3500 ? `${text.slice(0, 3400)}…\n\n(Full text: /mission show)` : text;
    await adapter.send(to, { kind: 'ask', key, text: body, choices: buttons });
  }
  /** A mission is waiting for its owner: one message with a button per allowed answer. */
  private async announce(mission: Mission) {
    const decision = mission.decision; if (!decision) return;
    const autopilot = this.autopilots?.owns(mission);
    const item = autopilot?.items.find(entry => entry.mission === mission.id);
    const head = autopilot ? `Autopilot ${autopilot.name}${item ? ` · "${clipText(item.text, 80)}"` : ''} needs you (${decision.kind}, /decide ${decision.id})` : `Mission ${mission.name} needs you (${decision.kind}, /decide ${decision.id})`;
    // Buttons carry no text; a blocked or failing step usually needs instructions, so say how to send them with a retry.
    const hint = decision.options.includes('retry') && decision.step ? `\nTo retry with instructions for the agent: /decide ${decision.id} retry -- <what to do differently>` : '';
    await this.ask(`${head}:\n${decision.text}${hint}`, `decision:${mission.id}`,
      decision.options.map(option => ({ mission: mission.name, decision: decision.id, option })), mission.owner);
  }
  /** An Autopilot decision: gates, roadmap changes, reviews, the endpoint, time limits. */
  private async askAutopilot(autopilot: Autopilot, decision: AutopilotDecision) {
    await this.ask(`Autopilot ${autopilot.name} needs you (${decision.kind}${decision.stop ? ', everything waits' : ''}, /decide ${decision.id}):\n${decision.text}`, `autopilot:${decision.id}`,
      decision.options.map(option => ({ decision: decision.id, option })), autopilot.owner);
  }
  private async decideChoice(token: string, id: string) {
    const found = this.decisionTokens.get(token); const adapter = this.adapter; const pairing = this.bridge.pairing;
    if (!adapter || !pairing) return;
    const to: Sender = { channel: 'telegram', userId: pairing.userId, chatId: pairing.chatId };
    if (!found) { await adapter.send(to, { kind: 'ack', id, text: 'This decision is no longer waiting.' }); return; }
    await adapter.send(to, { kind: 'ack', id });
    for (const [other, item] of this.decisionTokens) if (item.key === found.key) this.decisionTokens.delete(other);
    let outcome: string;
    try { outcome = await this.decideItem(found.decision ?? found.delivery ?? '', found.option, undefined); }
    catch (error) { outcome = error instanceof Error ? error.message : String(error); }
    await adapter.send(to, { kind: 'resolve', key: found.key, text: outcome });
  }
  /** Answers a decision by its ID: a mission decision or a failed delivery. */
  private async decideItem(id: string, option: string, note: string | undefined): Promise<string> {
    const owner = this.bridge.pairing; if (!owner) throw new Error('Pair your phone first.');
    if (id.startsWith('ping-')) {
      if (id !== this.phone.id) return 'That phone check is old; send a new one from the Autopilot pane.';
      this.phone.answeredAt = Date.now(); this.jobsChanged();
      return 'Your phone answered. Autopilot questions and reports will reach you here.';
    }
    const auto = this.autopilots.decisions().find(item => item.decision.id === id);
    if (auto) return this.autopilots.decide(auto.autopilot.name, id, option as AutopilotOption);
    const waiting = this.missions.decisions().find(item => item.decision.id === id);
    if (waiting) {
      if (!waiting.decision.options.includes(option as DecisionOption)) throw new Error(`Choose one of: ${waiting.decision.options.join(', ')}.`);
      return this.missions.decide(waiting.mission.name, id, option as DecisionOption, note);
    }
    const delivery = this.outbox.list(owner).find(item => item.id === id);
    if (!delivery) throw new Error('No waiting decision has that ID. Use /decisions.');
    if (option === 'retry') { await this.outbox.retry(id, owner); void this.outbox.flush(); return `Retrying the report to ${destinationLabel(delivery.destination)}${delivery.state === 'uncertain' ? ' (marked as a possible duplicate)' : ''}.`; }
    if (option === 'discard') { await this.outbox.discard(id, owner); return 'Report discarded.'; }
    throw new Error('Use retry or discard for a delivery.');
  }
  private async runSession(task: SessionTask, scope: { repository: string; repositoryPath: string; owner?: Owner; label: string }, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const repo = this.repositories.resolve(scope.repository);
    if (repo.path !== scope.repositoryPath) throw new Error('The repository approval changed. Recreate the job for the approved folder.');
    if (!this.options.routineSession) throw new Error('Background execution is unavailable in this Jarvis build.');
    // Unattended Autopilot turns: Claude and Codex run with Jarvis answering their requests within the refusal list (Codex
    // in a workspace sandbox with network access). Gemini's full mode cannot ask Jarvis, so it keeps Auto, which asks your
    // phone before commands. Never above the ceiling.
    const allowed = this.options.settings.get<string>('remoteModeCeiling', 'ask') === 'auto';
    const mode = (task.mode === 'auto' || task.mode === 'full') && !allowed ? 'ask' : task.mode === 'full' && task.agent === 'gemini' ? 'auto' : task.mode;
    const session = this.options.routineSession({ ...task, mode }, repo.path);
    const store = stateStore(this.options.state);
    const bridge = new RemoteBridge({
      adapter: { channel: 'telegram', capabilities: TELEGRAM_CAPABILITIES, start: async () => {}, send: (to, message) => {
        if (!this.adapter) return Promise.reject(new Error('Telegram is off.'));
        return this.adapter.send(to, 'text' in message ? { ...message, text: `${scope.label}\n${message.text}` } : message);
      } },
      store: { ...store, remotePane: () => session.workspace.chats()[0]?.id, setRemotePane: () => {} },
      ceiling: () => this.options.settings.get<string>('remoteModeCeiling', 'ask') === 'auto' ? 'auto' : 'ask', audit: event => this.audit(event),
      reportResults: false,
      reminderMinutes: () => this.options.settings.get('remoteAskReminderMinutes', 0),
    });
    bridge.attach(session.workspace, repo.path); this.routineBridges.add(bridge);
    const watcher = session.observe(event => { this.away.observe(event, { id: task.id, name: task.name, agent: task.agent, ...(scope.owner ? { owner: scope.owner } : {}) }); void bridge.turn(event); });
    let ok = false;
    try { const reply = await session.run(signal); ok = true; return reply; }
    finally {
      // Every background turn tells the quota governor what the provider reported about its plan windows.
      try { this.autopilots.usage(task.agent, session.usage?.(), ok); } catch { /* usage is advisory */ }
      this.away.endRoutine(task.id); watcher.dispose(); await bridge.flush(); bridge.attach(undefined, undefined); this.routineBridges.delete(bridge); if (this.inputBridge === bridge) this.inputBridge = undefined; session.dispose();
    }
  }
  private async command(name: string, args: string): Promise<string | undefined> {
    if (name === 'away') {
      const action = args.trim().toLowerCase();
      if (action === 'on' || action === 'on-reviewed') { await this.awayAction('start', action === 'on-reviewed'); return 'Away mode is on. /away shows the dashboard summary; /away off ends it.'; }
      if (action === 'off') { await this.awayAction('stop'); return 'Away mode is off. Existing work and routine schedules are unchanged.'; }
      if (action && action !== 'summary' && action !== 'status') return 'Use /away, /away on, /away on-reviewed, /away off or /away summary.';
      return awaySummary(await this.away.refresh(true));
    }
    if (name === 'folders') return this.repositories.list().map(repo => `${repo.name}${repo.path === this.folder ? ' (open)' : ''}`).join('\n') || 'No repositories approved. On the desktop, open a repository and choose Allow current folder in Telegram Settings.';
    if (name === 'open') {
      if (!this.options.openRepository) return 'Repository switching is unavailable.';
      const repo = this.repositories.resolve(args); await this.options.openRepository(repo.path); return `Opened ${repo.name}.`;
    }
    if (name === 'agenda') return this.agendaText(Number(args) || 24);
    if (name === 'email') return this.emailCommand(args);
    if (name === 'mission' || name === 'missions') return this.missionCommand(args);
    if (name === 'autopilot' || name === 'autopilots') return this.autopilotCommand(args);
    if (name === 'decisions') return this.decisionsCommand();
    if (name === 'decide') {
      const match = /^(\S+)\s+(\S+)(?:\s+--\s+([\s\S]+))?$/.exec(args.trim());
      if (!match) return 'Use /decide <id> <option>, for example /decide 1a2b3c4d approve. /decisions lists what is waiting.';
      return this.decideItem(match[1]!, match[2]!.toLowerCase(), match[3]);
    }
    if (name !== 'routine' && name !== 'routines') return undefined;
    const owner = this.bridge.pairing;
    const [action = 'list', target = '', value = ''] = args.trim().split(/\s+/).filter(Boolean);
    const now = Date.now();
    if (action === 'list') return this.routines.list().map(task => routineLine(task, now)).join('\n') || 'No routines. Use /routine help to create one.';
    if (action === 'help') return ['Create: /routine create <name> <schedule> <repository> -- <task>',
      'Schedules: 30m, 1h, 1d (intervals) or daily@08:00, weekdays@09:00, mon,thu@18:30, monthly@1@09:00, monthly@last@18:00, once@2026-12-01@09:00. Add @Area/City for a timezone.',
      `Example: /routine create standup weekdays@08:30 saycraft -- Summarize yesterday's commits and open CI failures. Make no changes.`,
      '/routine list | show <name> | history <name> | pause | resume | run | stop | remove <name>',
      '/routine at <name> <schedule> (e.g. /routine at standup weekdays 08:30 Africa/Cairo)',
      '/routine notify <name> always|changes|failures: changes sends only meaningful differences',
      '/routine deliver <name> telegram,email: email needs /email add first',
      '/routine catchup <name> once|skip: after downtime, run once or wait for the next slot',
      '/routine limit <name> <minutes>, /routine agent <name> claude|codex|gemini, /routine mode <name> ask|auto|plan, /routine task <name> -- <new task>',
      '/routine tz <Area/City>: default timezone. /routine quiet 22:00-07:00|off: hold reports, then send one digest.',
      '/agenda [hours]: what runs next. Jobs run only while this host is on and Telegram is connected; missed slots are never replayed in a burst.'].join('\n');
    if (!owner) return 'Pair your phone first.';
    if (action === 'tz') return target ? `Default timezone for new calendar jobs: ${await this.jobSettings.setZone(owner, target)}.` : `Default timezone: ${this.jobSettings.zone(owner)}. Change it with /routine tz Area/City.`;
    if (action === 'quiet') {
      if (!target) return `Quiet hours: ${this.jobSettings.quietText(owner) ?? 'off'}. Use /routine quiet 22:00-07:00 or off.`;
      const quiet = await this.jobSettings.setQuiet(owner, target);
      return quiet ? `Quiet hours ${quiet} (${this.jobSettings.zone(owner)}): reports wait and arrive together as one digest.` : 'Quiet hours are off.';
    }
    if (action === 'create') {
      const match = /^create\s+(\S+)\s+(\S+)\s+(\S+)\s+--\s+([\s\S]+)$/.exec(args);
      if (!match) return 'Use /routine create <name> <schedule> <repository> -- <task>. See /routine help.';
      const task = await this.createRoutine({ name: match[1]!, every: match[2]!, repository: match[3]!, prompt: match[4]!, ...this.routineDefaults() });
      return `Created ${task.name}: ${Routines.describe(task)}; first run ${at(task.nextAt, 'tz' in task.schedule ? task.schedule.tz : this.jobSettings.zone(owner), now)}. Agent ${task.agent}, mode ${task.mode}. /routine show ${task.name} previews the next runs.`;
    }
    if (action === 'show') return routineDetail(this.routines.find(target), this.outbox, now);
    if (action === 'history') {
      const task = this.routines.find(target); const zone = 'tz' in task.schedule ? task.schedule.tz : this.jobSettings.zone(owner);
      return task.runs?.length ? [`${task.name}: last ${task.runs.length} runs`, ...task.runs.map(run => `- ${runLine(run, this.outbox, zone, now)}${run.summary ? `\n  ${clipText(run.summary, 200)}` : ''}`)].join('\n') : `${task.name} has not run yet.`;
    }
    if (action === 'every' || action === 'at') {
      const text = action === 'every' ? value : args.trim().split(/\s+/).slice(2).join(' ');
      if (action === 'every' && !interval(value)) return 'Use /routine every <name> 30m, 1h or 1d (1m to 30d). For calendar times use /routine at.';
      const schedule = parseSchedule(text, this.jobSettings.zone(owner), now);
      await this.routines.configure(target, { schedule }); const task = this.routines.find(target);
      return `${target}: ${Routines.describe(task)}; next ${task.enabled ? at(task.nextAt, 'tz' in schedule ? schedule.tz : this.jobSettings.zone(owner), now) : 'when resumed'}.`;
    }
    if (action === 'task') {
      const match = /^task\s+(\S+)\s+--\s+([\s\S]+)$/.exec(args);
      if (!match) return 'Use /routine task <name> -- <new task>.';
      await this.routines.configure(match[1]!, { prompt: match[2]! }); return `${match[1]}: task updated.`;
    }
    if (action === 'notify') {
      if (!['always', 'changes', 'failures'].includes(value)) return 'Use /routine notify <name> always, changes or failures.';
      await this.routines.configure(target, { notify: value as Notify }); return `${target}: reports ${value === 'always' ? 'every run' : value === 'changes' ? 'only meaningful changes' : 'only failures'}.`;
    }
    if (action === 'catchup') {
      if (!['once', 'skip'].includes(value)) return 'Use /routine catchup <name> once or skip.';
      await this.routines.configure(target, { catchUp: value as CatchUp }); return `${target}: after downtime it ${value === 'once' ? 'runs once' : 'waits for the next slot'}.`;
    }
    if (action === 'deliver') {
      const destinations = parseDestinations(value, owner, this.emails);
      await this.routines.configure(target, { destinations }); return `${target}: reports go to ${destinations.map(destinationLabel).join(', ')}.`;
    }
    if (action === 'limit') {
      const minutes = Number(value); await this.routines.configure(target, { timeoutMinutes: minutes }); return `${target}: each run may take up to ${minutes} minutes.`;
    }
    if (['pause', 'resume', 'run', 'stop', 'remove'].includes(action)) {
      await this.routines.change(target, action as 'pause' | 'resume' | 'run' | 'stop' | 'remove'); return `${target}: ${action === 'run' ? 'queued to run once' : action === 'remove' ? 'removed' : action === 'resume' ? 'resumed' : action === 'pause' ? 'future runs paused' : 'stopped and paused'}.`;
    }
    if (action === 'agent') {
      if (!AGENT_IDS.includes(value as AgentId)) return 'Choose claude, codex or gemini.';
      await this.routines.configure(target, { agent: value as AgentId }); return `${target}: agent ${value}.`;
    }
    if (action === 'mode') {
      if (!['ask', 'auto', 'plan'].includes(value)) return 'Choose ask, auto or plan. Full access is unavailable.';
      if (value === 'auto' && this.options.settings.get<string>('remoteModeCeiling', 'ask') !== 'auto') return 'Auto exceeds the desktop phone permission ceiling.';
      await this.routines.configure(target, { mode: value as RoutineMode }); return `${target}: mode ${value}.`;
    }
    return 'Unknown routine action. Use /routine help.';
  }
  /** A dry run of what this host will do next: scheduled jobs, open missions and reports waiting to be sent. */
  agendaText(hours: number): string {
    const owner = this.bridge.pairing; if (!owner) return 'Pair your phone first.';
    const span = Math.min(Math.max(Math.round(hours), 1), 168); const now = Date.now(); const zone = this.jobSettings.zone(owner);
    const items = this.routines.agenda(span);
    const missions = this.missions.list().filter(item => !['done', 'failed', 'aborted'].includes(item.state));
    const autopilots = this.autopilots.list().filter(item => item.state === 'running' || item.state === 'paused');
    const waiting = this.outbox.list(owner).filter(item => item.state === 'queued');
    const quiet = this.jobSettings.quietText(owner);
    return [`Agenda for the next ${span}h (${zone}${quiet ? `, quiet ${quiet}` : ''}):`,
      ...(items.length ? items.map(item => `${at(item.at, zone, now)}  ${item.task.name} (${item.task.repository}, ${item.task.agent})`) : ['No scheduled runs.']),
      ...(missions.length ? ['Missions:', ...missions.map(item => `- ${missionLine(item)}`)] : []),
      ...(autopilots.length ? ['Autopilots:', ...autopilots.map(item => `- ${this.autopilotLine(item)}`)] : []),
      ...(waiting.length ? [`Reports waiting to send: ${waiting.length}.`] : []),
      ...(!this.connected ? ['Telegram is offline: jobs wait until it reconnects.'] : [])].join('\n');
  }
  private async emailCommand(args: string): Promise<string> {
    const owner = this.bridge.pairing; if (!owner) return 'Pair your phone first.';
    const [action = 'status', value = ''] = args.trim().split(/\s+/).filter(Boolean);
    let config: SmtpConfig | undefined; let problem = '';
    try { config = this.smtp(); } catch (error) { problem = error instanceof Error ? error.message : String(error); }
    if (action === 'status' || action === 'list') {
      const addresses = this.emails.list(owner);
      return [config ? `Email: sending from ${config.from} via ${config.host}.` : problem || `Email is not set up on this host. Put ${SMTP_URL_ENV}=smtps://user:password@host:465 (and ${SMTP_FROM_ENV} when the user is not an address) in its private environment file, then restart.`,
        ...(addresses.length ? addresses.map(item => `${item.address}: ${item.verified ? 'verified' : 'waiting for its code'}`) : ['No addresses yet.']),
        '/email add <address> sends a code; /email verify <code>; /email test <address>; /email remove <address>. Then /routine deliver <name> telegram,email.'].join('\n');
    }
    if (action === 'remove') { await this.emails.remove(owner, value); return `Removed ${value.toLowerCase()}. Jobs that still name it will report a failed delivery.`; }
    if (action === 'verify') return `Verified ${await this.emails.verify(owner, value)}. Use /routine deliver <name> telegram,email to send reports there.`;
    if (!config) return problem || `Email is not set up on this host (${SMTP_URL_ENV}). /email explains how.`;
    if (action === 'add') {
      const { address, code } = await this.emails.start(owner, value);
      try { await sendMail(config, address, 'Jarvis verification code', `Your Jarvis verification code is ${code}.\n\nSend /email verify ${code} in your paired Telegram chat within 15 minutes. If you did not ask for this, ignore this message; nothing will be sent to this address.`); }
      catch (error) { return `Could not send the code: ${error instanceof Error ? error.message : String(error)}`; }
      return `Sent a code to ${address}. Reply /email verify <code> within 15 minutes.`;
    }
    if (action === 'test') {
      const address = value.toLowerCase();
      if (!this.emails.verified(owner, address)) return 'Verify that address first with /email add.';
      const receipt = await sendMail(config, address, 'Jarvis test report', `This is a test report from Jarvis on this host.\nSchedules, missions and digests will look like this.\n\n${this.agendaText(24)}`);
      return `Test email accepted by the mail server${receipt ? ` (${clipText(receipt, 120)})` : ''}. Check the inbox and spam folder.`;
    }
    return 'Use /email, /email add <address>, /email verify <code>, /email test <address> or /email remove <address>.';
  }
  private async missionCommand(args: string): Promise<string> {
    const owner = this.bridge.pairing; if (!owner) return 'Pair your phone first.';
    const [action = 'list', target = '', value = ''] = args.trim().split(/\s+/).filter(Boolean);
    if (action === 'list') return this.missions.list().map(missionLine).join('\n') || 'No missions. /mission help explains how to start one.';
    if (action === 'help') return ['Start: /mission new <name> <repository> -- <objective>',
      'Add acceptance criteria on following lines that start with "- ".',
      'Jarvis plans read-only, sends the plan with its verification commands for approval, then runs one step at a time. It runs each check itself, repairs a failed step once, pauses at checkpoints and asks you before anything uncertain.',
      '/mission show <name> | plan <name> | approve <name> | replan <name> -- <notes> | abort <name> | remove <name>',
      '/mission agent <name> claude|codex|gemini (keeps the objective and results) | mode <name> ask|auto',
      '/mission verify <name> <step> -- <command|none> | deliver <name> telegram,email',
      '/decisions lists everything waiting for you; /decide <id> <option>.'].join('\n');
    if (action === 'new') {
      const match = /^new\s+(\S+)\s+(\S+)\s+--\s+([\s\S]+)$/.exec(args.trim());
      if (!match) return 'Use /mission new <name> <repository> -- <objective>.';
      const lines = match[3]!.split('\n'); const acceptance = lines.filter(line => /^\s*[-*]\s+/.test(line)).map(line => line.replace(/^\s*[-*]\s+/, ''));
      const mission = await this.createMission({ name: match[1]!, repository: match[2]!, objective: lines.filter(line => !/^\s*[-*]\s+/.test(line)).join('\n').trim(), acceptance });
      return `Mission ${mission.name} created (${mission.agent}, ${mission.mode}). Jarvis plans it read-only next and sends the plan for approval.`;
    }
    const mission = this.missions.find(target);
    if (action === 'show') return [this.missions.summary(mission), ...(mission.decision ? [`Waiting: ${mission.decision.text}`, `Answer: /decide ${mission.decision.id} ${mission.decision.options.join('|')}`] : []),
      'Recent:', ...mission.log.slice(-6).map(item => `- ${new Date(item.at).toISOString().slice(11, 16)} ${item.text}`)].join('\n');
    if (action === 'plan') return mission.steps.length ? this.missions.planText(mission) : 'No plan yet.';
    if (action === 'approve') return this.missions.decide(mission.name, undefined, 'approve');
    if (action === 'replan') return this.missions.decide(mission.name, undefined, 'replan', /--\s+([\s\S]+)$/.exec(args)?.[1]);
    if (action === 'abort') { await this.missions.abort(mission.name); return `${mission.name}: aborted. Changes already made stay in the repository.`; }
    if (action === 'remove') { await this.missions.remove(mission.name); return `${mission.name}: removed.`; }
    if (action === 'agent') {
      if (!AGENT_IDS.includes(value as AgentId)) return 'Choose claude, codex or gemini.';
      await this.missions.configure(mission.name, { agent: value as AgentId }); return `${mission.name}: later steps use ${value}, briefed from the mission capsule.`;
    }
    if (action === 'mode') {
      if (value !== 'ask' && value !== 'auto') return 'Use /mission mode <name> ask or auto.';
      if (value === 'auto' && !this.autoAllowed) return 'Auto exceeds the desktop phone permission ceiling.';
      await this.missions.configure(mission.name, { mode: value }); return `${mission.name}: mode ${value}.`;
    }
    if (action === 'verify') {
      const match = /^verify\s+\S+\s+(\d+)\s+--\s+(.+)$/.exec(args.trim());
      if (!match) return 'Use /mission verify <name> <step> -- <command>, or -- none.';
      await this.missions.configure(mission.name, { verify: { step: Number(match[1]), command: /^none$/i.test(match[2]!.trim()) ? undefined : match[2]!.trim() } });
      return `${mission.name}: step ${match[1]} verification updated.`;
    }
    if (action === 'deliver') { mission.destinations = parseDestinations(value, owner, this.emails); await this.options.state.save(); return `${mission.name}: the outcome report goes to ${mission.destinations.map(destinationLabel).join(', ')}.`; }
    return 'Unknown mission action. Use /mission help.';
  }
  private async decisionsCommand(): Promise<string> {
    const owner = this.bridge.pairing; if (!owner) return 'Pair your phone first.';
    const missions = this.missions.decisions().filter(({ mission, decision }) => !this.autopilots.owns(mission) || this.autopilots.escalated(decision.id));
    const autopilot = this.autopilots.decisions();
    const deliveries = this.outbox.list(owner).filter(item => item.state === 'failed' || item.state === 'uncertain');
    if (!missions.length && !deliveries.length && !autopilot.length) return 'Nothing is waiting for you.';
    for (const { mission } of missions) await this.announce(mission).catch(() => {});
    for (const item of autopilot) await this.askAutopilot(item.autopilot, item.decision).catch(() => {});
    for (const item of deliveries) { const decision = deliveryDecision(item); await this.ask(decision.text, `delivery:${item.id}`, decision.options.map(option => ({ delivery: item.id, option: option.value })), owner).catch(() => {}); }
    return `${missions.length + autopilot.length + deliveries.length} decision(s) waiting; each has its buttons above. Text answers: /decide <id> <option>.`;
  }
  private async createMission(input: { name: string; repository: string; objective: string; acceptance: string[]; agent?: AgentId; mode?: 'ask' | 'auto' }) {
    const repo = this.repositories.resolve(input.repository); const defaults = this.routineDefaults();
    const mode = input.mode ?? (defaults.mode === 'auto' ? 'auto' : 'ask');
    if (mode === 'auto' && !this.autoAllowed) throw new Error('Auto exceeds the phone permission ceiling.');
    return this.missions.create({ name: input.name, repository: repo.name, repositoryPath: repo.path, objective: input.objective, acceptance: input.acceptance, agent: input.agent ?? defaults.agent, mode });
  }

  private get autoAllowed() { return this.options.settings.get<string>('remoteModeCeiling', 'ask') === 'auto'; }
  /** New routines inherit the agent and mode of the chat connected to Telegram, within the phone permission ceiling. */
  private routineDefaults(): { agent: AgentId; mode: RoutineMode } {
    const chat = this.workspace?.chats().find(item => item.id === stateStore(this.options.state).remotePane(this.folder ?? ''));
    return { agent: chat?.agent ?? 'codex', mode: chat?.mode === 'plan' ? 'plan' : chat?.mode === 'auto' && this.autoAllowed ? 'auto' : 'ask' };
  }
  /** One creation path for /routine create and the Routines dialog: approved repositories only, auto only within the ceiling. */
  private createRoutine(input: { name: string; every: string; repository: string; prompt: string; agent: AgentId; mode: RoutineMode; notify?: Notify; catchUp?: CatchUp; destinations?: string[]; timeoutMinutes?: number }) {
    const owner = this.bridge.pairing;
    const schedule = parseSchedule(input.every, owner ? this.jobSettings.zone(owner) : hostZone(), Date.now());
    if (input.mode === 'auto' && !this.autoAllowed) throw new Error('Auto exceeds the phone permission ceiling. Raise "Phone requests may" in settings first.');
    const repo = this.repositories.resolve(input.repository);
    if (!owner) throw new Error('Pair your phone first.');
    return this.routines.create({ name: input.name, schedule, repository: repo.name, repositoryPath: repo.path, prompt: input.prompt, agent: input.agent, mode: input.mode,
      ...(input.notify ? { notify: input.notify } : {}), ...(input.catchUp ? { catchUp: input.catchUp } : {}), ...(input.timeoutMinutes ? { timeoutMinutes: input.timeoutMinutes } : {}),
      ...(input.destinations ? { destinations: parseDestinations(input.destinations.join(','), owner, this.emails) } : {}) });
  }
  routinesSnapshot(): RoutinesSnapshot {
    const repositories = this.repositories.list();
    const current = repositories.find(repo => repo.path === this.folder)?.name;
    const owner = this.bridge.pairing; const now = Date.now();
    let configured = false; try { configured = !!this.smtp(); } catch { configured = false; }
    const missions = this.missions.list().sort((a, b) => b.updatedAt - a.updatedAt);
    const quietMission = (mission: Mission) => !!mission.decision && !!this.autopilots.owns(mission) && !this.autopilots.escalated(mission.decision.id);
    const deliveries = owner ? this.outbox.list(owner).filter(item => item.state === 'failed' || item.state === 'uncertain') : [];
    const quiet = owner ? this.jobSettings.quietText(owner) : undefined;
    return { paired: !!owner, connected: this.connected, repositories: repositories.map(repo => repo.name), ...(current ? { currentRepository: current } : {}),
      defaults: this.routineDefaults(), autoAllowed: this.autoAllowed,
      routines: this.routines.list().map(task => routineItem(task, this.outbox, now)),
      ...(owner ? { timezone: this.jobSettings.zone(owner), ...(quiet ? { quiet } : {}), email: { configured, addresses: this.emails.list(owner) } } : {}),
      missions: missions.map(missionItem),
      decisions: [...missions.filter(mission => !quietMission(mission)).flatMap(mission => { const item = missionDecision(mission); return item ? [item] : []; }), ...deliveries.map(deliveryDecision)].sort((a, b) => a.createdAt - b.createdAt) };
  }
  /** Local Routines dialog actions. They use the same store, owner and limits as the /routine Telegram commands. */
  async routineAction(request: Omit<RoutineRequest, 'type'>): Promise<RoutinesSnapshot> {
    const { action, name } = request;
    if (action !== 'status') {
      if (!name) throw new Error('Choose a routine first.');
      const extra = { ...(request.notify ? { notify: request.notify } : {}), ...(request.catchUp ? { catchUp: request.catchUp } : {}),
        ...(request.timeoutMinutes ? { timeoutMinutes: request.timeoutMinutes } : {}) };
      if (action === 'create') {
        if (!request.every || !request.repository || !request.prompt) throw new Error('Fill in the name, repository, schedule and task.');
        const defaults = this.routineDefaults();
        await this.createRoutine({ name, every: request.every, repository: request.repository, prompt: request.prompt, agent: request.agent ?? defaults.agent, mode: request.mode ?? defaults.mode,
          ...extra, ...(request.destinations ? { destinations: request.destinations } : {}) });
      } else if (action === 'edit') {
        const owner = this.bridge.pairing; if (!owner) throw new Error('Pair your phone first.');
        const schedule = request.every === undefined ? undefined : parseSchedule(request.every, this.jobSettings.zone(owner), Date.now());
        if (request.mode === 'auto' && !this.autoAllowed) throw new Error('Auto exceeds the phone permission ceiling. Raise "Phone requests may" in settings first.');
        await this.routines.configure(name, { ...(schedule ? { schedule } : {}), ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
          ...(request.agent ? { agent: request.agent } : {}), ...(request.mode ? { mode: request.mode } : {}), ...extra,
          ...(request.destinations ? { destinations: parseDestinations(request.destinations.join(','), owner, this.emails) } : {}) });
      } else await this.routines.change(name, action);
    }
    return this.routinesSnapshot();
  }
  /** Local mission and decision actions, with the same checks as /mission and /decide. */
  async missionAction(request: Omit<MissionRequest, 'type'>): Promise<RoutinesSnapshot> {
    if (request.action === 'decide') {
      const id = request.decision ?? request.delivery;
      if (!id || !request.option) throw new Error('Choose a decision and an answer.');
      await this.decideItem(id, request.option, request.note);
      return this.routinesSnapshot();
    }
    if (!request.name) throw new Error('Choose a mission first.');
    if (request.action === 'create') {
      if (!request.repository || !request.objective) throw new Error('Fill in the name, repository and objective.');
      await this.createMission({ name: request.name, repository: request.repository, objective: request.objective, acceptance: request.acceptance ?? [],
        ...(request.agent ? { agent: request.agent } : {}), ...(request.mode ? { mode: request.mode } : {}) });
    } else if (request.action === 'abort') await this.missions.abort(request.name);
    else if (request.action === 'remove') await this.missions.remove(request.name);
    else if (request.action === 'agent') { if (!request.agent) throw new Error('Choose an agent.'); await this.missions.configure(request.name, { agent: request.agent }); }
    return this.routinesSnapshot();
  }

  private autopilotLine(autopilot: Autopilot): string {
    const active = autopilot.items.find(item => item.state === 'active' || item.state === 'review' || item.state === 'finishing');
    return `${autopilot.name}: ${autopilot.hold ?? autopilot.state}${autopilot.verdict ? ` (endpoint ${autopilot.verdict})` : ''}, ${this.autopilots.progress(autopilot)}${active ? ` Now: ${clipText(active.text, 80)}.` : ''}`;
  }
  /** The Autopilot view's data: durable state plus live quota, never a transcript. */
  autopilotSnapshot(): AutopilotSnapshot {
    const repositories = this.repositories.list(); const owner = this.bridge.pairing; const now = Date.now();
    const current = repositories.find(repo => repo.path === this.folder)?.name;
    const missions = this.missions.list(); const quota = (this.options.state.data.global.autopilotQuota ?? {}) as Parameters<typeof quotaLines>[0];
    const view = (autopilot: Autopilot): AutopilotView => {
      const roadmap = renderRoadmap(autopilot.items.filter(item => item.source === 'roadmap' || item.source === 'jarvis').map(item => ({ text: item.text, kind: item.kind, ...(item.until ? { until: item.until } : {}), mark: item.state === 'done' ? 'done' as const : item.state === 'skipped' ? 'dropped' as const : 'todo' as const })));
      const decisions = [...autopilot.decisions.map(decision => ({ id: decision.id, kind: decision.kind, text: decision.text, createdAt: decision.createdAt, stop: decision.stop, options: decision.options.map(value => ({ value, label: AUTOPILOT_OPTION_LABEL[value] })) })),
        ...autopilot.escalated.flatMap(entry => { const mission = missions.find(item => item.id === entry.mission); const item = mission ? missionDecision(mission) : undefined; return item ? [{ ...item, mission: mission!.name, stop: entry.stop }] : []; })];
      const tasks = autopilot.items.filter(item => item.kind === 'task' || item.state !== 'skipped');
      return { name: autopilot.name, repository: autopilot.repository, endpoint: autopilot.endpoint, acceptance: autopilot.acceptance, ...(autopilot.doneWhen ? { doneWhen: autopilot.doneWhen } : {}),
        ...(autopilot.roadmapFile ? { roadmapFile: autopilot.roadmapFile } : {}), ...(autopilot.roadmapSection ? { roadmapSection: autopilot.roadmapSection } : {}),
        ...(autopilot.criteria?.length ? { criteria: autopilot.criteria } : {}), roadmap, playbook: autopilot.playbook, agent: autopilot.agent, fallbacks: autopilot.fallbacks,
        ...(autopilot.reviewer ? { reviewer: autopilot.reviewer } : {}), mode: autopilot.mode, rules: autopilot.rules, preset: presetOf(autopilot.rules), answerWithinHours: autopilot.answerWithinHours,
        whileWaiting: autopilot.whileWaiting, digestHours: autopilot.digestHours, destinations: autopilot.destinations, commit: autopilot.commit, ...(autopilot.branch ? { branch: autopilot.branch } : {}), ...(autopilot.pushBranches ? { pushBranches: true } : {}),
        ...(autopilot.afterItem ? { afterItem: autopilot.afterItem } : {}), limits: autopilot.limits, state: autopilot.state, ...(autopilot.hold ? { hold: autopilot.hold } : {}), ...(autopilot.verdict ? { verdict: autopilot.verdict } : {}),
        items: autopilot.items.map(item => {
          const mission = item.mission ? missions.find(entry => entry.id === item.mission) : undefined;
          return { id: item.id, text: item.text, kind: item.kind, state: item.state, source: item.source, ...(item.until ? { until: item.until } : {}), ...(item.note ? { note: item.note } : {}),
            ...(item.verdict ? { verdict: item.verdict } : {}), ...(item.commit ? { commit: item.commit } : {}), ...(item.reviewNote ? { reviewNote: item.reviewNote } : {}), ...(item.summary ? { summary: item.summary } : {}), ...(item.detail ? { detail: item.detail } : {}),
            ...(item.startedAt ? { startedAt: item.startedAt } : {}), ...(item.endedAt ? { endedAt: item.endedAt } : {}),
            ...(mission && ['active', 'waiting'].includes(item.state) ? { mission: { name: mission.name, state: mission.state, agent: mission.agent, steps: mission.steps.map(step => ({ title: step.title, state: step.state })), ...(mission.decision ? { waiting: mission.decision.kind } : {}) } } : {}) };
        }),
        decisions, quota: quotaLines(quota, [...new Set([autopilot.agent, ...autopilot.fallbacks, ...(autopilot.reviewer ? [autopilot.reviewer] : [])])], autopilot.limits.reserve, now), log: autopilot.log.slice(-40),
        progress: { done: tasks.filter(item => item.state === 'done').length, total: tasks.length, failed: tasks.filter(item => item.state === 'failed').length, waiting: decisions.length },
        createdAt: autopilot.createdAt, ...(autopilot.startedAt ? { startedAt: autopilot.startedAt } : {}), ...(autopilot.finishedAt ? { finishedAt: autopilot.finishedAt } : {}),
        ...(autopilot.deadlineAt ? { deadlineAt: autopilot.deadlineAt } : {}), usedMinutes: Math.round(this.autopilots.workMs(autopilot) / 60_000), ...(autopilot.quotaUntil && autopilot.quotaUntil > now ? { quotaUntil: autopilot.quotaUntil } : {}),
        ...(autopilot.digestHours && autopilot.state === 'running' ? { nextDigestAt: (autopilot.lastDigestAt ?? autopilot.startedAt ?? now) + autopilot.digestHours * 3_600_000 } : {}) };
    };
    return { paired: !!owner, connected: this.connected, autoAllowed: this.autoAllowed, repositories: repositories.map(repo => repo.name), ...(current ? { currentRepository: current } : {}),
      destinations: [{ value: 'telegram', label: 'Telegram' }, ...(owner ? this.emails.list(owner).filter(item => item.verified).map(item => ({ value: `email:${item.address}`, label: item.address })) : [])],
      autopilots: this.autopilots.list().sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.updatedAt - a.updatedAt).map(view),
      busy: this.autopilots.busy || this.missions.busy || this.routines.busy,
      phone: { ...(this.phone.askedAt ? { askedAt: this.phone.askedAt } : {}), ...(this.phone.answeredAt ? { answeredAt: this.phone.answeredAt } : {}) },
      keepsAwake: !!this.options.awayHost?.keepAwake };
  }
  /** What a real unattended run needs from this host: signed-in providers, power and sleep, and how long the host stays up. */
  private async autopilotChecks(autopilot: Autopilot): Promise<import('./autopilot-policy.js').ReadinessCheck[]> {
    const checks: import('./autopilot-policy.js').ReadinessCheck[] = [];
    const ids = [...new Set([autopilot.agent, ...autopilot.fallbacks, ...(autopilot.reviewer ? [autopilot.reviewer] : [])])];
    if (this.workspace?.providers) {
      for (const check of await this.workspace.providers(ids).catch(() => [])) checks.push({ ...check, id: `provider-${check.id}`, level: check.level === 'blocked' && ids.indexOf(check.id as AgentId) > 0 ? 'warning' : check.level });
    }
    if (this.options.awayHost) {
      for (const check of await this.options.awayHost.inspect().catch(() => [])) checks.push(check);
      checks.push(this.options.awayHost.lifecycle());
    }
    checks.push({ id: 'phone', label: 'Phone check', level: this.phone.answeredAt ? 'ok' : 'warning',
      detail: this.phone.answeredAt ? `Your phone answered a test question at ${new Date(this.phone.answeredAt).toLocaleTimeString()}.` : 'Send a test question to your phone from the Autopilot pane and answer it, so you know questions reach you.' });
    return checks;
  }
  /** The Autopilot view and /autopilot use the same store, owner, ceilings and checks. */
  async autopilotAction(request: Omit<AutopilotRequest, 'type'>): Promise<AutopilotHostMessage> {
    const reply = (extra: Partial<AutopilotHostMessage> = {}): AutopilotHostMessage => ({ type: 'autopilot', snapshot: this.autopilotSnapshot(), done: request.action, ...extra });
    const need = <T>(value: T | undefined, what: string): T => { if (value === undefined || value === '') throw new Error(`Choose ${what} first.`); return value; };
    switch (request.action) {
      case 'status': return reply();
      case 'save': case 'check': {
        const spec = need(request.spec, 'the Autopilot settings') as AutopilotSpec;
        const repo = this.repositories.resolve(spec.repository);
        const autopilot = await this.autopilots.define(spec, repo.path);
        if (request.action === 'save') return reply({ notice: `Saved ${autopilot.name}.` });
        return reply({ checks: { name: autopilot.name, items: await this.autopilots.readiness(autopilot) } });
      }
      case 'start': {
        // The editor's "Save and start" sends its settings along, so saving and starting are one request.
        if (request.spec) await this.autopilots.define(request.spec as AutopilotSpec, this.repositories.resolve(request.spec.repository).path);
        const name = need(request.name ?? request.spec?.name, 'an Autopilot');
        try { const { checks } = await this.autopilots.start(name); return reply({ notice: `${name} started. Jarvis reports on your channel.`, checks: { name, items: checks } }); }
        catch (error) { return reply({ problem: error instanceof Error ? error.message : String(error), checks: { name, items: await this.autopilots.readiness(this.autopilots.find(name)) } }); }
      }
      case 'pause': await this.autopilots.pause(need(request.name, 'an Autopilot')); return reply();
      case 'resume': await this.autopilots.resume(need(request.name, 'an Autopilot')); return reply();
      case 'stop': await this.autopilots.stop(need(request.name, 'an Autopilot')); return reply();
      case 'remove': await this.autopilots.remove(need(request.name, 'an Autopilot')); return reply();
      case 'item': await this.autopilots.itemAction(need(request.name, 'an Autopilot'), need(request.item, 'an item'), need(request.itemAction, 'skip or retry')); return reply();
      case 'decide': return reply({ notice: await this.decideItem(need(request.decision, 'a decision'), need(request.option, 'an answer'), undefined) });
      case 'draft': {
        const input = need(request.draft, 'a description');
        const repo = this.repositories.resolve(input.repository);
        const draft = await this.autopilots.draft({ repository: repo.name, repositoryPath: repo.path, agent: input.agent, ...(input.endpoint ? { endpoint: input.endpoint } : {}), ...(input.notes ? { notes: input.notes } : {}),
          ...(input.roadmapFile ? { roadmapFile: input.roadmapFile } : {}), ...(input.roadmapSection ? { roadmapSection: input.roadmapSection } : {}), ...(input.current ? { current: input.current } : {}) });
        return reply({ draft });
      }
      case 'preview': {
        const input = need(request.preview, 'a roadmap file');
        const repo = this.repositories.resolve(input.repository);
        return reply({ preview: await this.autopilots.preview(repo.path, input.roadmapFile, input.roadmapSection) });
      }
      case 'ping': {
        // A real round trip through your phone: a question with one button, answered by you.
        const pairing = this.bridge.pairing;
        if (!pairing || !this.connected) throw new Error('Telegram is not connected to this window. Open Connections and choose "Connect this chat" first.');
        const id = `ping-${randomBytes(4).toString('hex')}`; this.phone = { askedAt: Date.now(), id };
        await this.ask(`Jarvis Autopilot phone check from ${this.options.awayHost?.label ?? 'this host'}. Tap the button so Jarvis knows its questions reach you.`, 'autopilot-ping', [{ decision: id, option: 'continue' }], pairing);
        return reply({ notice: 'Test question sent. Answer it on your phone.' });
      }
      case 'allowAuto':
        await this.options.settings.update('remoteModeCeiling', 'auto');
        return reply({ notice: 'Phone requests and Autopilot may now edit without asking, within each repository. Change it back in settings ("Phone requests may").' });
    }
  }
  private async autopilotCommand(args: string): Promise<string> {
    const [action = 'list', target = ''] = args.trim().split(/\s+/).filter(Boolean);
    if (action === 'list') return this.autopilots.list().map(item => this.autopilotLine(item)).join('\n') || 'No Autopilots. /autopilot help explains how to start one; the Autopilot view in Jarvis has every option.';
    if (action === 'help') return ['Autopilot carries a repository through a roadmap to an endpoint while you are away.',
      'Let Jarvis suggest it: /autopilot draft <repository> -- <what you want done>. It is saved as a draft for you to review.',
      'Or write it: /autopilot new <name> <repository> -- <endpoint>, then one roadmap item per line ("- [ ] item", "- [ ] Gate: merge on GitLab"). It uses the Balanced rules, commits nothing, and asks before starting.',
      '/autopilot list | show <name> | start <name> | pause <name> | resume <name> | stop <name>',
      '/decisions shows what is waiting for you; /decide <id> <option> answers.',
      'Rules, gates, reviews, quota fallbacks, commits and the roadmap file are set in the Autopilot view on the desktop or in VS Code.'].join('\n');
    if (action === 'draft') {
      const match = /^draft\s+(\S+)\s+--\s+([\s\S]+)$/.exec(args.trim());
      if (!match) return 'Use /autopilot draft <repository> -- <what you want done>. Jarvis reads the repository and saves a suggestion for you to review.';
      const repo = this.repositories.resolve(match[1]!); const defaults = this.routineDefaults();
      const draft = await this.autopilots.draft({ repository: repo.name, repositoryPath: repo.path, agent: defaults.agent, endpoint: match[2]!.trim() });
      const spec = specFromDraft(draft, { repository: repo.name, agent: defaults.agent, autoAllowed: this.autoAllowed });
      while (this.autopilots.list().some(item => item.name === spec.name)) spec.name = `${spec.name.slice(0, 24)}-${randomBytes(1).toString('hex')}`;
      const autopilot = await this.autopilots.define(spec, repo.path);
      return [`Saved a suggested Autopilot "${autopilot.name}" as a draft (not started).`, `Endpoint: ${autopilot.endpoint}`,
        autopilot.roadmapFile ? `Roadmap: ${autopilot.roadmapFile}${autopilot.roadmapSection ? `, section "${autopilot.roadmapSection}"` : ''} (${autopilot.items.filter(item => item.state === 'todo').length} to do)` : `Roadmap: ${autopilot.items.length} item(s)`,
        ...(autopilot.doneWhen ? [`Done when: ${autopilot.doneWhen}`] : []), ...(draft.reasons?.length ? ['Why:', ...draft.reasons.map(reason => `- ${reason}`)] : []),
        ...(draft.questions.length ? ['Jarvis would ask you:', ...draft.questions.map(question => `- ${question}`)] : []),
        `Review and edit it in the Autopilot pane, or /autopilot show ${autopilot.name}, then /autopilot start ${autopilot.name}.`].join('\n');
    }
    if (action === 'new') {
      const match = /^new\s+([a-z0-9][a-z0-9-]{0,27})\s+(\S+)\s+--\s+([\s\S]+)$/.exec(args.trim());
      if (!match) return 'Use /autopilot new <name> <repository> -- <endpoint>, with roadmap items on the following lines.';
      const lines = match[3]!.split('\n'); const roadmap = lines.filter(line => /^\s*[-*+]\s+/.test(line)).join('\n');
      const repo = this.repositories.resolve(match[2]!); const defaults = this.routineDefaults();
      const spec: AutopilotSpec = { name: match[1]!, repository: repo.name, endpoint: lines.filter(line => !/^\s*[-*+]\s+/.test(line)).join('\n').trim(), acceptance: [], roadmap, playbook: '',
        agent: defaults.agent, fallbacks: [], mode: defaults.mode === 'auto' ? 'auto' : 'ask', rules: presetRules('balanced'), answerWithinHours: DEFAULT_ANSWER_HOURS, whileWaiting: 'hold', digestHours: 6,
        destinations: ['telegram'], commit: false, limits: { ...DEFAULT_LIMITS } };
      const autopilot = await this.autopilots.define(spec, repo.path);
      return `Autopilot ${autopilot.name} saved with ${autopilot.items.length} roadmap item(s). Check it with /autopilot show ${autopilot.name}, then /autopilot start ${autopilot.name}.`;
    }
    const autopilot = this.autopilots.find(target);
    if (action === 'show') return this.autopilots.summary(autopilot, 'digest');
    if (action === 'start') {
      const { checks } = await this.autopilots.start(autopilot.name);
      const warnings = checks.filter(check => check.level === 'warning');
      return [`${autopilot.name} started.`, ...warnings.map(check => `Note: ${check.label}: ${check.detail}`)].join('\n');
    }
    if (action === 'pause') { await this.autopilots.pause(autopilot.name); return `${autopilot.name}: paused. The current step finishes; nothing new starts.`; }
    if (action === 'resume') { await this.autopilots.resume(autopilot.name); return `${autopilot.name}: resumed.`; }
    if (action === 'stop') { await this.autopilots.stop(autopilot.name); return `${autopilot.name}: stopped. Changes already made stay in the repository.`; }
    return 'Unknown Autopilot action. Use /autopilot help.';
  }

  async awayAction(action: 'status' | 'start' | 'stop' | 'summary', reviewed = false) {
    if (action === 'stop') this.away.stop();
    if (action === 'start') {
      await this.away.start(reviewed);
      for (const event of this.workspace?.pendingLocal?.() ?? []) await this.bridge.turn(event);
      await this.away.publish();
    }
    const snapshot = await this.away.refresh(action !== 'start');
    if (action === 'summary') {
      const pairing = this.bridge.pairing;
      if (!pairing || !this.connected) throw new Error('Connect and pair Telegram before sending a summary.');
      await this.report(awaySummary(snapshot), pairing);
    }
    return snapshot;
  }

  /** One line per event, metadata only, in the app's user data folder. */
  private audit(event: AuditEvent) {
    void appendFile(join(this.options.userData, 'remote.log'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { mode: 0o600 }).catch(() => {});
  }
}
