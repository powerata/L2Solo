const DiagnosticConfig = require('./PopulationConfig');
const { collectionPagesWithBytes, PAGE_BYTES } = require('./ColdMessagePages');
const StateWire = require('./ColdStateWire');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { Worker } = require('worker_threads');
const { performance } = require('perf_hooks');

const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const FailureLog = invoke('FailureLog');
const Metrics = invoke('GameServer/Bot/Population/PopulationMetrics');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const DataCache = invoke('GameServer/DataCache');
const NpcShopBuyLists = invoke('GameServer/World/Generics/NpcShopBuyLists');
const BotMarketPricing = invoke('GameServer/Bot/Economy/BotMarketPricing');
const SpotProfiles = invoke('GameServer/Bot/Population/SpotProfiles');
const ClanSocial = invoke('GameServer/Clan/ClanSocialRuntime');
const BackgroundPartyState = invoke('GameServer/Bot/Population/BackgroundPartyState');
const RaidEncounterScope = invoke('GameServer/RaidBoss/RaidEncounterScope');
const CraftShopService = invoke('GameServer/Bot/Economy/CraftShopService');
const CraftWorkshopService = invoke('GameServer/Bot/Economy/CraftWorkshopService');
const AfkMarket = invoke('GameServer/Bot/Economy/BotAfkMarketService');
const World = invoke('GameServer/World/World');
const EconomyContext = invoke('GameServer/Bot/Economy/EconomyContext');
const Protocol = require('./EconomyProtocol');
const { ColdEconomyDecisions } = require('./ColdEconomyDecision');
const RestartBackoff = require('../../../WorkerRestartBackoff');
const { ColdSnapshotQueue } = require('./ColdSnapshotQueue');
const ColdNpcPlanningCatalog = require('./ColdNpcPlanningCatalog');
const TableChannel = require('./ColdTableChannel');
const TownNpcCatalog = require('../Economy/TownNpcCatalog');
const Trace = require('../DecisionTrace');
const EconomyCommit = require('../Economy/EconomyCommit');
const DecisionEvents = require('../AI/DecisionEvents');
// An own lines' look refused for its authority: the row moved since the look (stale) or
// the body was handed over (fenced).
const STALE_LOOK = new Set(['stale_market_review', 'hot_handoff_fenced']);
const RecomputeGeneration = require('./RecomputeGeneration');

const GeodataEngine = require('../../Geodata/GeodataEngine');
const SpotValueTable = require('../AI/SpotValueTable');
// Private main-thread provenance survives the queue's shallow clone but is
function within(promise, ms, timedOut = undefined) {
    let timer = null;
    return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), ms); })])
        .finally(() => clearTimeout(timer));
}

// Longest stretch the initial full snapshot builds rows without yielding.
const SNAPSHOT_SLICE_MS = 50;
function snapshotRefreshMs() {
    return Math.max(2000, Number(Config.coldWorkerSnapshotRefreshMs) || 10000);
}

const yieldToLoop = require('../../EventLoopTurn');

// The worker's npc_offers catalogue: the town offers the gear planner buys from
// (ColdNpcPlanningCatalog) and main's NPC price table (BotMarketPricing.npcPriceRows,
// rows without a town), from which the worker prices every NPC-sold item as main
// does: a craft input's cost (FirstPrice) as much as gear. An offer never undercuts
// the table (same sellers, same rows), so the worker's cheapest is main's.
function npcPlanningCatalogRows() {
    return Object.freeze([...ColdNpcPlanningCatalog.buildRows({
        items: DataCache.items || [],
        townNpcSellers: TownNpcCatalog.sellersByTown(),
        fetchForNpc: (npcSelfId) => NpcShopBuyLists.fetchForNpc(npcSelfId)
    }), ...BotMarketPricing.npcPriceRows()]);
}

// Main's copy of the worker's planning lookup: the catalogue rows the worker was last
// sent (sendPlanningCatalog rebuilds it from them) over main's board, the table the
// worker's mirrors. A read main takes for a near bot (a party's funded-bridge read,
// PartyStay.joins) prices from the offers the worker's does for a far one. Built on
// first read only while no worker was sent a catalogue.
let npcLookup = null;
function npcLookupOver(rows) {
    return ColdNpcPlanningCatalog.createLookup(rows, () => {
        const AfkTrade = invoke('GameServer/AfkTrade/AfkTradeService');
        return AfkTrade.isBoardReady() ? AfkTrade.boardIndex() : null;
    });
}
function npcPlanningLookup() {
    return npcLookup ||= npcLookupOver(npcPlanningCatalogRows());
}

const HEAP_SNAPSHOT_DIR = path.join(__dirname, '..', '..', '..', '..', 'tmp', 'heap');

// Diagnostics (coldWorkerHeapSnapshot): Node writes one snapshot of the worker's heap as it nears
// its cap (Heap.<date>.<time>.<pid>.<thread>.<seq>.heapsnapshot). Armed until this process has
// written one, so a restarted worker does not write another. The worker's execArgv carries only
// these flags: the server's own --openssl-legacy-provider is process-wide and a worker rejects it.
function heapSnapshotOptions() {
    if (Config.coldWorkerHeapSnapshot !== true) return {};
    try {
        fs.mkdirSync(HEAP_SNAPSHOT_DIR, { recursive: true });
        const own = `.${process.pid}.`;
        if (fs.readdirSync(HEAP_SNAPSHOT_DIR).some(name => name.includes(own) && name.endsWith('.heapsnapshot'))) return {};
    } catch (error) {
        utils.infoWarn('EconomyWorker', 'heap snapshot disabled: %s', error.message);
        return {};
    }
    return { execArgv: ['--heapsnapshot-near-heap-limit=1', `--diagnostic-dir=${HEAP_SNAPSHOT_DIR}`] };
}

const emptyBusyWindow = () => ({ activeMs: 0, idleMs: 0, maxElu: 0, lagMs: 0, lateMax: null });

class EconomyCoordinator {
    constructor(options = {}) {
        this.WorkerClass = options.WorkerClass || Worker;
        this.workerPath = options.workerPath || path.join(__dirname, 'EconomyWorker.js');
        this.tableChannel = options.tableChannel || TableChannel.shared;
        this.worker = null;
        this.workerEpoch = null;
        this.population = null;
        this.started = false;
        this.stopping = false;
        this.stopPromise = null;
        this.ready = false;
        this.snapshotsLoaded = false;
        this.lastHeartbeatAt = 0;
        this.busyWindow = emptyBusyWindow();
        // The worker's cumulative step lateness counts at the last health line, and that
        // line's window (StepLateness.summary plus its counts): the perf report reads it.
        this.lastWorkerMessage = null;
        this.terminateCause = null;
        this.lastWatchdogAt = 0;
        this.lastWorkerSnapshot = {};
        this.workerDiagnostics = null;
        this.workerDiagnosticsSeq = 0;
        this.diagnosticsResyncAt = 0;
        // Always on (PopulationStatus.nearText): the near decisions the bodies
        // took, refused as older than the held one, or dropped (the bot cooled
        // or has no body before its decision arrived).
        this.nearDecisions = { accepted: 0, refused: 0, dropped: 0, linesStale: 0 };
        this.restartCount = 0;
        this.loadedAt = 0;
        this.restartTimer = null;
        this.watchdogTimer = null;
        this.reconcileTimer = null;
        this.snapshotContinuationTimer = null;
        this.historyCleanupTimer = null;
        this.historyCleanupInFlight = null;
        this.seen = new Set();
        this.economyDecisions = new ColdEconomyDecisions();
        this.unsubscribeWishRemovals = LifeState.subscribePublications(packet => {
            if (packet.kind !== 'remove') return;
            this.economyDecisions.forget(packet.characterId);
            EconomyContext.forget(packet.characterId);
        });
        this.seenOrder = [];
        this.waiters = new Map();
        this.partyGoalRequests = 0;
        this.commandInflight = new Map();
        this.liveOrders = new Map();
        this.fencedBots = new Set();
        this.snapshotQueue = new ColdSnapshotQueue({
            pageSize: Config.coldWorkerSnapshotPageSize || 48,
            playerPageSize: Config.coldWorkerSnapshotPlayerPageSize || 32,
            maxDeferralMs: Config.coldWorkerSnapshotMaxDeferralMs || 5000,
            lagThrottleMs: Config.coldWorkerSnapshotLagThrottleMs || Config.schedulerLagThrottleMs || 40,
            lagAbortMs: Config.coldWorkerSnapshotLagAbortMs || Config.schedulerLagAbortMs || 120
        });
        this.snapshotInFlight = null;
        this.snapshotInFlightInitial = false;
        this.snapshotRefreshPending = false;
        this.snapshotBootstrapPending = false;
        this.criticalSnapshotInFlight = null;
        this.snapshotLast = {
            mode: 'none',
            rows: 0,
            pages: 0,
            durationMs: 0,
            deferred: false,
            error: null
        };
        this.counters = {
            workersStarted: 0,
            workerExits: 0,
            workerErrors: 0,
            workerRestarts: 0,
            invalidMessages: 0,
            invalidReasons: {},
            duplicateMessages: 0,
            messagesIn: 0,
            messagesOut: 0,
            bytesIn: 0,
            bytesOut: 0,
            snapshotsSent: 0,
            snapshotPages: 0,
            snapshotFullRuns: 0,
            snapshotDirtyRuns: 0,
            snapshotCriticalRuns: 0,
            snapshotYields: 0,
            snapshotDeferrals: 0,
        };
        // Worker faults main sees itself, counted always (cheap): protocol/size faults (no bot or party
        // in the message) and the last fault of any kind. A bot's own faults are counted in the worker
        // and merged with transport errors in snapshot().
        this.failures = { protocolFaults: 0, faultsByStage: {}, lastFault: null };
    }

    start(population = null) {
        if (this.stopPromise) return Promise.resolve(false);
        if (this.started || Config.enabled === false) return Promise.resolve(false);
        this.population = population || this.population;
        this.started = true;
        this.stopping = false;
        return Promise.all([LifeState.init(), BackgroundPartyState.init()]).then(async ([lifeReady, partyReady]) => {
            if (this.stopping) {
                this.started = false;
                return false;
            }
            if (!lifeReady || !partyReady) {
                this.started = false;
                this.recordError(new Error(`cold_population_startup_unavailable:life=${lifeReady ? 'ready' : 'failed'}:party=${partyReady ? 'ready' : 'failed'}`));
                return false;
            }
            // LifeState startup has already released members of historical
            // dissolved parties. Only then is it safe to trim the rows.
            await BackgroundPartyState.purgeHistory();
            await invoke('GameServer/Bot/Population/ColdRaidAuthority').init();
            await ClanSocial.refresh(true);
            await invoke('GameServer/Clan/ClanWarRuntime').refresh(true);
            invoke('GameServer/Bot/Population/ColdOccupationSources').initialise();
            if (this.stopping) return false;
            this.startWorker();
            this.watchdogTimer = setInterval(() => this.watchdog(), 1000);
            this.reconcileTimer = setInterval(() => {
                // The hunted bosses' rows: players engaging or the boss dying.
                RaidEncounterScope.reviewBosses(BackgroundPartyState.raidBossKeys());
                this.tableChannel.flush();
                this.sendSnapshots(false).catch((error) => this.recordError(error));
            }, snapshotRefreshMs());
            this.historyCleanupTimer = setInterval(() => {
                if (this.stopping || this.historyCleanupInFlight) return;
                this.historyCleanupInFlight = BackgroundPartyState.purgeHistory()
                    .catch((error) => this.recordError(error))
                    .finally(() => {
                        this.historyCleanupInFlight = null;
                    });
            }, Math.max(30000, Number(Config.partyHistoryCleanupIntervalMs) || 60 * 60 * 1000));
            this.watchdogTimer.unref?.();
            this.reconcileTimer.unref?.();
            this.historyCleanupTimer.unref?.();
            return true;
        }).catch((error) => {
            this.started = false;
            this.recordError(error);
            return false;
        });
    }

    startWorker() {
        if (this.worker || this.stopping) return;
        this.workerEpoch = `economy-worker:${process.pid}:${randomUUID()}`;
        this.workerDiagnostics = null;
        this.workerDiagnosticsSeq = 0;
        this.diagnosticsResyncAt = 0;
        this.ready = false;
        this.snapshotsLoaded = false;
        this.lastHeartbeatAt = Date.now();
        this.lastWorkerMessage = null;
        this.terminateCause = null;
        const worker = new this.WorkerClass(this.workerPath, {
            workerData: { workerEpoch: this.workerEpoch, developerDiagnostics: Config.developerDiagnostics === true,
                sharedGeodata: GeodataEngine.sharedDescriptor(), spotTable: SpotValueTable.sharedDescriptor() },
            name: 'l2node-economy',
            resourceLimits: Config.workerResourceLimits('coldWorkerHeapMb', 'coldWorkerYoungMb'),
            ...heapSnapshotOptions()
        });
        this.worker = worker;
        DiagnosticConfig.developerDiagnostics && (this.counters.workersStarted += 1);
        const epoch = this.workerEpoch;
        worker.on('message', (message) => { this.onMessage(message, worker, epoch); });
        worker.on('error', (error) => {
            if (this.worker === worker && this.workerEpoch === epoch) this.onWorkerError(error);
        });
        worker.on('exit', (code) => this.onWorkerExit(code, worker, epoch));
    }

    remember(msgId) {
        if (this.seen.has(msgId)) return false;
        this.seen.add(msgId);
        this.seenOrder.push(msgId);
        if (this.seenOrder.length > 4096) this.seen.delete(this.seenOrder.shift());
        return true;
    }

    recordInvalid(reason = 'unknown') {
        DiagnosticConfig.developerDiagnostics && (this.counters.invalidMessages += 1);
        DiagnosticConfig.developerDiagnostics && (this.counters.invalidReasons[reason] = Number(this.counters.invalidReasons[reason] || 0) + 1);
    }

    // The worker's heartbeat carries only the counters changed since its last sent delta. This keeps the
    // table metrics() would give; readers take it from lastWorkerSnapshot.developerDiagnostics and must not modify it.
    mergeDiagnostics(delta) {
        if (delta?.enabled !== true) return;
        if (delta.full === true) {
            const { enabled, thread, counts, durations, detail } = delta;
            this.workerDiagnostics = { enabled, thread, counts: { ...counts }, durations: { ...durations }, detail };
        } else if (this.workerDiagnostics && delta.seq === this.workerDiagnosticsSeq + 1) {
            const table = this.workerDiagnostics;
            Object.assign(table.counts, delta.counts);
            Object.assign(table.durations, delta.durations);
            table.detail = delta.detail;
        } else {
            // A gap, a repeat, or a delta before any full table: ask for a full one, at most once per 5 s.
            if (Date.now() - this.diagnosticsResyncAt > 5000) {
                this.diagnosticsResyncAt = Date.now();
                this.post('diagnostics_resync', {});
            }
            return;
        }
        this.workerDiagnosticsSeq = delta.seq;
    }

    // The health line's worker numbers since its last line (PopulationStatus.goalText takes them):
    // the busy share as summed active / idle ms, the busiest beat and the longest loop delay.
    noteBusy(payload) {
        const window = this.busyWindow;
        window.activeMs += Number(payload.eluActiveMs) || 0;
        window.idleMs += Number(payload.eluIdleMs) || 0;
        window.maxElu = Math.max(window.maxElu, Number(payload.eventLoopUtilization) || 0);
        window.lagMs = Math.max(window.lagMs, Number(payload.eventLoopLagMaxMs) || 0);
    }

    // Also closes the window of step lateness (stepLateWindow): the steps committed since the last line,
    // the latest one's bot (maxBot) and main's event wait that came off its lateness.
    takeBusyWindow() {
        const window = this.busyWindow;
        this.busyWindow = emptyBusyWindow();
        return window;
    }

    // With diagnostics off the payload is stored as sent; with them on the kept table stands in for the delta,
    // also on a trimmed beat and on the "snapshots loaded" payload, which carry none.
    storeWorkerSnapshot(payload, heartbeat) {
        if (!DiagnosticConfig.developerDiagnostics) {
            this.lastWorkerSnapshot = payload;
            return;
        }
        if (heartbeat) this.mergeDiagnostics(payload.developerDiagnostics);
        this.lastWorkerSnapshot = { ...payload, developerDiagnostics: this.workerDiagnostics };
    }

    post(type, payload = {}, msgId = null, bytes = null) {
        if (!this.worker || !this.workerEpoch) return null;
        // The worker has no kernel before it reports `running`: a snapshot page sent earlier only faults
        // (kernel_not_initialized). Every page sender funnels here, so this is the one gate; dropped, not queued.
        if (type === 'snapshot_page' && !this.ready) return null;
        const entries = type === 'snapshot_page' ? payload.rows
            : ['commit_ack', 'command_ack'].includes(type) ? payload.results : [];
        // Table changes reach the worker before the states that read them
        // (parties, memory, recipes, the board's escrow).
        if (entries?.length) this.tableChannel.flush();
        const packed = StateWire.packPayload(type, payload);
        if (packed !== payload) { payload = packed; bytes = null; }
        const message = Protocol.envelope(type, this.workerEpoch, payload, msgId);
        const valid = Protocol.validateEnvelope(message, 'main', { workerEpoch: this.workerEpoch, bytes });
        if (!valid.ok) {
            this.recordInvalid(`out_${type}_${valid.reason}`);
            return null;
        }
        DiagnosticConfig.developerDiagnostics && (this.counters.messagesOut += 1);
        DiagnosticConfig.developerDiagnostics && (this.counters.bytesOut += valid.bytes);
        if (!['command_request', 'command_ack'].includes(type)
            || !(payload.requests || payload.results || []).some(row => row.kind === 'meeting')) message.bytes = valid.bytes;
        this.worker.postMessage(message);
        return message.msgId;
    }

    meetingTermsDigest(input) {
        const request = invoke('GameServer/AfkTrade/TradeMeeting').canonical(input);
        const immutable = [request.token, request.actorA, request.actorB, request.seqA, request.seqB, request.town,
            [request.point.locX, request.point.locY, request.point.locZ],
            request.parties.map(party => [party.phase, party.hotAt, party.revision, party.sequence]),
            request.lines.map(line => [line.payer, line.itemId, line.selfId, line.enchant, line.count, line.price, line.adId, line.adRevision])];
        return require('node:crypto').createHash('sha256').update(JSON.stringify(immutable)).digest('hex');
    }

    requestMeetingPreparation(characterId, request) {
        const id = Number(characterId), token = request?.token;
        if (!this.worker || !this.ready || this.stopping || !request || ![request.actorA, request.actorB].includes(id))
            return Promise.reject(Error('trade_meeting_worker_unavailable'));
        const held = this.commandInflight.get(id);
        if (held?.meetingToken === token) return held;
        if (held?.meetingPending?.meetingToken === token) return held.meetingPending;
        if (held?.meetingToken || held?.meetingPending) return Promise.reject(Error('trade_meeting_preparation_busy'));
        const worker = this.worker, epoch = this.workerEpoch;
        let resolve, reject;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        Object.assign(promise, { meetingToken: token, epoch, worker, termsDigest: this.meetingTermsDigest(request), resolve, reject, frames: [], reservedPages: 0, reservedBytes: 0 });
        promise.timer = setTimeout(() => {
            this.post('command_ack', { results: [{ kind: 'meeting', characterId: id, commandId: token,
                pageIndex: -1, ok: false, reason: 'preparation_timeout' }] });
            this.finishMeetingPreparation(id, promise, null, Error('trade_meeting_preparation_timeout'));
        }, 15000);
        promise.timer.unref?.();
        if (held) held.meetingPending = promise; else this.commandInflight.set(id, promise);
        Promise.resolve().then(async () => {
            if (promise.settled) return;
            // Shopping can raise its arrival and request consent on the same turn.
            // Let the body's coalesced post finish building before selecting the source.
            if (LifeState.cachedState(id)?.phase === 'hot' && World.registeredActorById(id)?.session?.nearPost) {
                await yieldToLoop();
                if (promise.settled) return;
            }
            if (!this.commandInflight.has(id)) this.commandInflight.set(id, promise);
            if (this.commandInflight.get(id) !== promise || this.worker !== worker || this.workerEpoch !== epoch || this.stopping)
                throw Error('trade_meeting_source_retired');
            const state = LifeState.cachedState(id);
            if (!state) throw Error('trade_meeting_missing_state');
            const queued = this.snapshotQueue.dirty.get(id)?.state;
            // An arrival post may still be waiting in the critical publisher. Put it
            // on this worker's FIFO before consent. The publisher still owns its queue
            // entry and any recipe or memory publications associated with delivery.
            const source = state.phase === 'hot' && queued?.nearSeq > (state.nearSeq || 0)
                && EconomyCommit.sameAuthority(EconomyCommit.authority(state), EconomyCommit.authority(queued)) ? queued : state;
            if (!this.post('snapshot_page', { rows: [StateWire.packEntry({ state: source })] }))
                throw Error('trade_meeting_send_failed');
            const codec = invoke('GameServer/AfkTrade/TradeMeetingCodec');
            const msgId = `meeting:${id}:${token}`;
            const envelope = frame => Protocol.envelope('command_request', epoch,
                { requests: [{ kind: 'meeting', characterId: id, commandId: token, frame }] }, `${msgId}:3`);
            const frames = codec.commandPages(request, envelope, null, { incoming: request.incoming || request.parties.map(party => party.acceptedIncoming || {}) });
            const bytes = frames.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(envelope(frame))), 0);
            // Reserve response headroom in the same global staging budget.
            invoke('GameServer/AfkTrade/TradeMeetingService').adjustTransportPages(4, Math.max(bytes, 4 * 768));
            promise.reservedPages = 4; promise.reservedBytes = Math.max(bytes, 4 * 768);
            for (const frame of frames) if (!this.post('command_request', { requests: [
                { kind: 'meeting', characterId: id, commandId: token, frame }] }, `${msgId}:${frame[2]}`))
                throw Error('trade_meeting_send_failed');
        }).catch(error => this.finishMeetingPreparation(id, promise, null, error));
        return promise;
    }

    finishMeetingPreparation(id, promise, proof, error) {
        const held = this.commandInflight.get(Number(id));
        if (promise.settled) return;
        promise.settled = true;
        clearTimeout(promise.timer);
        if (held === promise) this.commandInflight.delete(Number(id)); else if (held?.meetingPending === promise) delete held.meetingPending;
        if (promise.reservedPages) invoke('GameServer/AfkTrade/TradeMeetingService')
            .adjustTransportPages(-promise.reservedPages, -promise.reservedBytes);
        promise.frames = null;
        if (error) promise.reject(error); else promise.resolve(proof);
    }

    cancelMeetingPreparation(token) {
        for (const [id, held] of this.commandInflight) {
            const promise = held.meetingToken === token ? held : held.meetingPending?.meetingToken === token ? held.meetingPending : null;
            if (!promise) continue;
            this.post('command_ack', { results: [{ kind: 'meeting', characterId: id, commandId: token,
                pageIndex: -1, ok: false, reason: 'preparation_discarded' }] });
            this.finishMeetingPreparation(id, promise, null, Error('trade_meeting_preparation_discarded'));
        }
    }

    // payer: the proof's side pays in the terms. A non-paying side's proof (its route and
    // standing offer) holds through its own steps while it keeps its phase; a payer's
    // holds only at the decision and board reads it was made on.
    meetingPreparationCurrent(proof, request, { payer = true } = {}) {
        if (!proof || proof.epoch !== this.workerEpoch || proof.worker !== this.worker || this.stopping) return false;
        const state = LifeState.cachedState(proof.characterId), now = state && EconomyCommit.authority(state);
        if (!now || !proof.authority || now.phase !== proof.authority.phase || now.hotAt !== proof.authority.hotAt) return false;
        if (!payer) return proof.token === request.token;
        if (now.revision !== proof.authority.revision) return false;
        const board = invoke('GameServer/AfkTrade/AfkTradeService').boardIndex();
        const Counters = invoke('GameServer/Bot/Economy/MarketCounters');
        if (!proof.dependencies?.every(([id, boardToken, marketToken, workshopToken]) => {
            const scope = Counters.counterOf(id), grouped = boardToken.startsWith('g:');
            return (grouped ? `g:${board.groupFingerprint(scope)}` : board.itemFingerprint(id)) === boardToken
                && Counters.meetingRevisionOf(scope) === marketToken
                && (grouped ? `g:${CraftWorkshopService.publicScopeDigest(scope)}` : String(CraftWorkshopService.publicRecipeDigest(id))) === workshopToken;
        })) return false;
        return proof.sources.every(([recordId, revision]) => {
            const rows = board.records.get(recordId);
            return rows?.length && rows.every(row => row.revision === revision);
        }) && proof.token === request.token;
    }

    handleMeetingRequest(message, worker, epoch) {
        for (const request of message.payload.requests || []) {
            const identity = Protocol.meetingIdentity(request);
            if (!identity || !request.frame) continue;
            const held = this.commandInflight.get(identity.characterId);
            if (!held || held.meetingToken !== identity.commandId || held.worker !== worker || held.epoch !== epoch) {
                this.post('command_ack', { results: [{ ...identity, pageIndex: request.frame[2], ok: true }] }, message.msgId);
                continue;
            }
            let ok = true, error;
            try {
                const previous = held.frames[request.frame[2]];
                if (previous && JSON.stringify(previous) !== JSON.stringify(request.frame)) throw Error('trade_meeting_consent_changed');
                held.frames[request.frame[2]] = request.frame;
                if (held.frames.filter(Boolean).length === request.frame[3]) {
                    const result = invoke('GameServer/AfkTrade/TradeMeetingCodec').fromPages(held.frames);
                    if (this.meetingTermsDigest(result) !== held.termsDigest) throw Error('trade_meeting_consent_changed');
                    const side = result.actorA === identity.characterId ? 0 : 1;
                    const own = result.parties[side];
                    const proof = { token: result.token, characterId: identity.characterId, sequence: own.sequence,
                        authority: { phase: own.phase, hotAt: own.hotAt, revision: own.revision },
                        route: own.route, survivalCost: own.survivalCost,
                        certificates: result.lines.map(line => line.payer === side ? line.certificate : null),
                        dependencies: result.dependencies || [], sources: result.lines.map(line => [line.adId, line.adRevision]), epoch, worker, approved: true };
                    this.finishMeetingPreparation(identity.characterId, held, proof);
                }
            } catch (caught) { ok = false; error = caught; this.finishMeetingPreparation(identity.characterId, held, null, caught); }
            this.post('command_ack', { results: [{ ...identity, pageIndex: request.frame[2], ok,
                ...(error ? { reason: error.message } : {}) }] }, message.msgId);
        }
    }

    requestEconomyLook(characterId) {
        const id = Number(characterId);
        if (this.stopping || !Number.isSafeInteger(id) || id <= 0
            || LifeState.cachedState(id)?.phase !== 'hot') return false;
        // A natural owner event requests its existing canonical worker row.
        // Empty rows retain neither an owner copy nor a snapshot/ACK cursor.
        return !!this.post('snapshot_page', { rows: [], economyOwnerId: id });
    }

    postCollections(type, collections = {}, msgId = null) {
        collections = StateWire.packPayload(type, collections);
        const pages = collectionPagesWithBytes(type, this.workerEpoch, collections, msgId, (value) => {
            this.recordInvalid(`out_${type}_single_item_too_large`);
            return value?.state ? {
                ...value, state: null,
                retryAfterMs: Math.max(1000, Number(value.retryAfterMs) || 10000),
                reason: value.reason || 'state_snapshot_too_large'
            } : null;
        });
        if (!Object.values(collections).some((values) => values?.length)) {
            return this.post(type, Object.fromEntries(Object.keys(collections).map((field) => [field, []])), msgId) ? 1 : 0;
        }
        let sent = 0;
        for (const page of pages) if (this.post(type, page.payload, msgId, page.bytes)) sent++;
        return sent;
    }

    async onMessage(message, worker = this.worker, epoch = this.workerEpoch) {
        if (this.worker !== worker || this.workerEpoch !== epoch) return;
        if (message?.type === 'decision_trace' && Trace.on() && message.epoch === epoch) {
            if (!Number.isSafeInteger(message.id) || message.id <= 0) return;
            const accepted = Trace.accept(message.records);
            if (this.traceEpoch !== epoch) { this.traceEpoch = epoch; this.traceDropped = 0; }
            const dropped = Number(message.dropped);
            if (Number.isSafeInteger(dropped) && dropped >= this.traceDropped) {
                Trace.noteDropped(dropped - this.traceDropped); this.traceDropped = dropped;
            }
            worker.postMessage({ type: 'decision_trace_ack', epoch, id: message.id,
                accepted: Number.isSafeInteger(accepted) ? accepted : 0 }); return;
        }
        const valid = Protocol.validateEnvelope(message, 'worker', { workerEpoch: this.workerEpoch, bytes: message?.bytes });
        if (!valid.ok) {
            this.recordInvalid(`in_${valid.reason}`);
            return;
        }
        try {
            const payload = StateWire.unpackPayload(message.type, message.payload);
            if (payload !== message.payload) message = { ...message, payload };
            this.lastWorkerMessage = message.type === 'ready' ? `ready:${payload?.phase}` : message.type;
        } catch (error) {
            this.recordInvalid(`in_${message.type}_${error.message}`);
            return;
        }
        // A restarted worker numbers its messages from 1 again: a duplicate
        // is the same id from the same worker epoch.
        if (!this.remember(`${epoch}:${message.msgId}`)) {
            DiagnosticConfig.developerDiagnostics && (this.counters.duplicateMessages += 1);
            if (message.type === 'command_request' && message.payload.requests?.some(row => row.kind === 'meeting'))
                this.handleMeetingRequest(message, worker, epoch);
            return;
        }
        DiagnosticConfig.developerDiagnostics && (this.counters.messagesIn += 1);
        DiagnosticConfig.developerDiagnostics && (this.counters.bytesIn += valid.bytes);
        const payload = message.payload || {};
        switch (message.type) {
        case 'command_ack':
            for (const result of payload.results || []) {
                const held = this.commandInflight.get(result.characterId);
                if (held?.meetingToken === result.commandId && result.ok === false) {
                    const error = Error(result.reason || 'trade_meeting_preparation_refused');
                    if (result.reason === 'trade_meeting_purchase_price_changed') error.priceEvidence = result.priceEvidence;
                    if (result.reason === 'trade_meeting_sale_changed') error.saleFingerprint = result.saleFingerprint;
                    if (result.reason === 'trade_meeting_owner_changed') error.ownerChange = { ...result.ownerChange, actorId: result.characterId };
                    this.finishMeetingPreparation(result.characterId, held, null, error);
                }
            }
            break;
        case 'ready':
            if (payload.phase === 'loaded') {
                this.sendPlanningCatalog();
                this.post('init', { config: this.workerConfig(), catalogVersion: utils.buildNumber(),
                    recomputeGeneration: RecomputeGeneration.metadata() });
                try {
                    this.attachTableChannel();
                } catch (error) {
                    // Native source setup failed; use the existing Worker exit
                    // path rather than leave a running child without its feed.
                    this.onWorkerError(error);
                    this.terminateWorker('table_channel_setup_failed');
                }
            } else if (payload.phase === 'running') {
                this.ready = true;
                utils.infoSuccess('EconomyWorker', 'running after a %d ms boot', Date.now() - this.lastHeartbeatAt);
                this.lastHeartbeatAt = Date.now();
                await this.sendSnapshots(true);
            } else if (payload.phase === 'snapshots_loaded') {
                this.snapshotsLoaded = true;
                this.loadedAt = Date.now();
                this.storeWorkerSnapshot(payload, false);
                utils.infoSuccess('EconomyWorker', 'ready states=%d', Number(payload.states || 0));
            } else if (payload.phase === 'state_loaded') {
                const waiter = this.waiters.get(message.msgId);
                if (waiter) {
                    this.waiters.delete(message.msgId);
                    waiter.resolve(payload);
                }
            } else if (payload.phase === 'economy_decided' && !this.stopping) {
                // A near bot's decision, taken on its post (payload.near.nearSeq).
                // The body keeps the newest one it got: an older post's decision
                // arriving after it is refused. It never authorizes native spending.
                const id = Number(payload.characterId), state = LifeState.cachedState(id);
                const session = World.registeredActorById(id)?.session;
                if (state?.phase !== 'hot' || !payload.economyDecision || !payload.near || !session?.actor) {
                    this.nearDecisions.dropped++; this.relookOwnLines(id, payload.near?.market); break;
                }
                // A newer decision held: its own lines look again at their next situation.
                if (Number(payload.near.nearSeq || 0) < Number(session.heldNearSeq || 0)) {
                    this.nearDecisions.refused++; break;
                }
                this.nearDecisions.accepted++;
                // The held card is the one compact (accept) the body's view reads.
                const decision = this.economyDecisions.acceptNear(id, payload.economyDecision,
                    Number(session.actor.fetchClanId?.()) > 0 ? state : null);
                DecisionEvents.receive(session, decision, payload.near);
                // Its own lines' look (own_lines, taken on this post): applied on the hot row
                // as it stands now (the look's lines carry their own revisions); a row moved
                // during the write looks again.
                if (payload.near.market) {
                    const hotAuthority = { revision: Number(state.simulation?.revision || 0) };
                    AfkMarket.applyReview(id, payload.near.market, { hotAuthority, canCommitReview: () => {
                        const current = LifeState.cachedState(id);
                        return current?.phase === 'hot' && Number(current.simulation?.revision || 0) === hotAuthority.revision;
                    } }).catch(error => {
                        if (STALE_LOOK.has(error.message)) { this.nearDecisions.linesStale++; this.relookOwnLines(id, payload.near.market); }
                        else FailureLog.note('situations.own_lines_hot', error);
                    });
                }
                if (payload.orders) {
                    const { plan, authority } = payload.orders;
                    const actor = session.actor;
                    const current = () => this.worker === worker && this.workerEpoch === epoch && !this.stopping
                        && World.registeredActorById(id)?.session === session && session.actor === actor
                        && !session.populationStaging && !actor.isDead() && !session.characterLeaving
                        && !session.trade && !session.activeNegotiation && !session.partyCompanion
                        && Number(session.nearSeq) === Number(payload.near.nearSeq);
                    if (current() && !this.liveOrders.has(id) && EconomyCommit.sameAuthority(EconomyCommit.authority(state), authority)) {
                        const beforeWrite = () => { if (!current()) throw Error('economy_refresh_source_retired'); };
                        const observed = LifeState.marketSnapshot(session, state);
                        const orders = AfkMarket.executePlan(observed, plan, { beforeWrite, preparedState: observed })
                            .catch(error => {
                                if (STALE_LOOK.has(error.message) || FailureLog.refusal(error)
                                    || error.message === 'economy_refresh_source_retired') return;
                                FailureLog.note('economy.live_orders', error);
                            }).finally(() => this.liveOrders.delete(id));
                        this.liveOrders.set(id, orders);
                    }
                }
                // The body acts on its new decision at its next turn, not at its next tick.
                invoke('GameServer/Bot/BotAI').wakeup(session);
            }
            break;
        case 'autopilot_plan_result':
        case 'party_goal_result': {
            const waiter = this.waiters.get(message.msgId);
            if (waiter && (!waiter.expectedType || waiter.expectedType === message.type)) {
                this.waiters.delete(message.msgId);
                waiter.resolve(payload);
            }
            break;
        }
        case 'command_request':
            this.handleMeetingRequest(message, worker, epoch);
            break;
        case 'heartbeat':
            this.lastHeartbeatAt = Date.now();
            this.noteBusy(payload);
            this.storeWorkerSnapshot(payload, true);
            break;
        case 'drained': {
            const waiter = this.waiters.get(message.msgId);
            if (waiter) {
                this.waiters.delete(message.msgId);
                waiter.resolve(payload);
            }
            break;
        }
        case 'table_resync':
            this.tableChannel.resync(this, message.workerEpoch, payload.names || []);
            break;
        case 'fault':
            DiagnosticConfig.developerDiagnostics && (this.counters.workerErrors += 1);
            // A bot's fault comes once per message (with its stack) and once on
            // entering quarantine (ColdSimulationKernel.fault); repeats are counted there.
            if (payload.quarantined) {
                utils.infoWarn('EconomyWorker', '%s quarantined for %d min after %d faults in a row (%s): %s',
                    payload.partyId ? `party ${payload.partyId}` : `bot ${payload.characterId}`, Math.round(Number(payload.holdMs || 0) / 60000), payload.faults, payload.stage, payload.reason);
            } else {
                utils.infoWarn('EconomyWorker', 'worker fault%s: %s%s',
                    payload.partyId ? ` party ${payload.partyId} ${payload.stage}`
                        : payload.characterId ? ` bot ${payload.characterId} ${payload.stage}` : '',
                    payload.reason || 'unknown', payload.stack ? `\n${payload.stack}` : '');
            }
            this.failures.lastFault = { reason: payload.reason || 'unknown', stage: payload.stage || null,
                characterId: payload.characterId ?? null, partyId: payload.partyId ?? null, at: Date.now() };
            if (payload.characterId == null && payload.partyId == null) {
                this.failures.protocolFaults += 1;
                this.failures.faultsByStage[payload.stage || 'unknown'] = (this.failures.faultsByStage[payload.stage || 'unknown'] || 0) + 1;
            }
            // The worker will not answer this request (its reply refused by the worker's own
            // validator, or the request refused or failed there): its waiter ends now, as at its timeout.
            if (typeof payload.msgId === 'string' && this.waiters.has(payload.msgId)) {
                const waiter = this.waiters.get(payload.msgId);
                this.waiters.delete(payload.msgId);
                waiter.reject(new Error(String(payload.reason || 'worker_reply_refused')));
            }
            break;
        default:
            break;
        }
    }

    // A new worker epoch gets every table in full; later flushes send changes.
    attachTableChannel() {
        if (this.stopping) return;
        // ARCH-NOTE: no cold worker code reads hot actors. Keep its actor
        // recipient detached until a concrete worker reader needs this stream.
        const worker = this.worker;
        const epoch = this.workerEpoch;
        this.tableChannel.attach(this, epoch, (payload, payloadBytes) => {
            if (this.stopping || this.worker !== worker || this.workerEpoch !== epoch) return false;
            const bytes = Protocol.envelopeBytes(Protocol.envelope('table_page', epoch, {}), payloadBytes) + 256;
            return !!this.post('table_page', payload, null, bytes);
        });
    }

    workerConfig() {
        return {
            developerDiagnostics: Config.developerDiagnostics === true,
            decisionTrace: Trace.on(),
            pvpAggression: Config.pvpAggression,
            heartbeatMs: Math.max(250, Number(Config.coldWorkerHeartbeatMs) || 1000),
        };
    }

    async requestAutopilotPlan(state, permissions) {
        if (!this.worker || !this.ready || !this.snapshotsLoaded || this.stopping) return null;
        const msgId = randomUUID();
        let timer;
        try {
            return await new Promise((resolve, reject) => {
                this.waiters.set(msgId, { resolve, reject, expectedType: 'autopilot_plan_result' });
                timer = setTimeout(() => resolve(null), 10000).unref();
                if (!this.post('autopilot_plan_request', { state, permissions }, msgId)) resolve(null);
            });
        } finally {
            clearTimeout(timer);
            this.waiters.delete(msgId);
        }
    }

    async requestPartyGoals(party, members, options = {}) {
        const Calculation = invoke('GameServer/Bot/Population/PartyGoalCalculation');
        if (!Calculation.validMembers(party, members)) return { ok: false, reason: 'invalid_party_members' };
        if (!this.worker || !this.ready || !this.snapshotsLoaded || this.stopping)
            return { ok: false, reason: 'worker_not_ready' };
        if (this.partyGoalRequests >= 2) return { ok: false, reason: 'party_goal_busy' };
        const worker = this.worker, epoch = this.workerEpoch;
        const timestamp = Number(options.timestamp || Date.now());
        const replyBy = Date.now() + Math.max(50, Math.min(5000, Number(options.timeoutMs) || 5000));
        const expected = Calculation.sources(members);
        const escrowFor = member => AfkMarket.buyOrderEscrow(member.characterId);
        const escrows = members.map(escrowFor);
        const msgId = randomUUID();
        let timer, waitStarted;
        this.partyGoalRequests++;
        try {
            const result = await new Promise((resolve, reject) => {
                this.waiters.set(msgId, { resolve, reject, expectedType: 'party_goal_result' });
                timer = setTimeout(() => reject(new Error('party_goal_timeout')), Math.max(1, replyBy - Date.now()));
                const payload = { party, members, escrows, timestamp, replyBy };
                const bytes = Protocol.byteLength(Protocol.envelope('party_goal_request', epoch, payload, msgId));
                const pages = bytes <= Protocol.MAX_MESSAGE_BYTES ? [{ payload, bytes }]
                    : members.map((member, pageIndex) => {
                        const page = { ...(pageIndex === 0 ? { party } : { partyId: party.partyId }),
                            members: [member], escrows: [escrows[pageIndex]], timestamp, replyBy,
                            pageIndex, pageCount: members.length };
                        return { payload: page, bytes: Protocol.byteLength(Protocol.envelope('party_goal_request', epoch, page, msgId)) };
                    });
                if (pages.some(page => page.bytes > Protocol.MAX_MESSAGE_BYTES)
                    || pages.some(page => !this.post('party_goal_request', page.payload, msgId, page.bytes)))
                    reject(new Error('party_goal_send_failed'));
                waitStarted = performance.now();
            });
            if (options.onWorkerWait && waitStarted !== undefined) options.onWorkerWait(performance.now() - waitStarted);
            if (this.worker !== worker || this.workerEpoch !== epoch || this.stopping || Date.now() >= replyBy) {
                FailureLog.note('cold.party_goal_stale_worker', new Error('party_goal_stale_worker'));
                return { ok: false, reason: 'party_goal_stale_worker' };
            }
            if (!result.ok) return result;
            if (JSON.stringify(result.sources) !== JSON.stringify(expected)
                || JSON.stringify(members.map(escrowFor)) !== JSON.stringify(escrows))
                return { ok: false, reason: 'party_goal_source_changed' };
            return result;
        } catch (error) {
            // No answer by the deadline, or a request the channel refused: the party
            // survives it (it waits and asks again), so each is counted.
            if (error.message === 'party_goal_timeout' || error.message === 'party_goal_send_failed')
                FailureLog.note(`cold.${error.message}`, error);
            return { ok: false, reason: error.message };
        } finally {
            clearTimeout(timer);
            this.waiters.delete(msgId);
            this.partyGoalRequests--;
        }
    }

    sendPlanningCatalog() {
        const npcRows = npcPlanningCatalogRows();
        npcLookup = npcLookupOver(npcRows);
        const catalogs = [
            { catalog: 'spots', rows: SpotProfiles.ensure() || [] },
            { catalog: 'npc_offers', rows: npcRows }
        ];
        catalogs.forEach(({ catalog, rows }) => {
            // Count each row once, as sendIncrementalEntries does, instead of
            // serialising every growing page prefix; post() trusts the count.
            const baseBytes = Protocol.byteLength(Protocol.envelope('catalog_page', this.workerEpoch, {
                catalog, rows: [], done: false
            })) + 256;
            let page = [];
            let pageBytes = baseBytes;
            const flush = (done = false) => {
                if (!page.length && !done) return;
                this.post('catalog_page', { catalog, rows: page, done }, null, pageBytes);
                page = [];
                pageBytes = baseBytes;
            };
            for (const row of rows) {
                const rowBytes = Protocol.byteLength([row]) - 2;
                if (page.length && pageBytes + rowBytes + 1 > PAGE_BYTES) flush(false);
                pageBytes += rowBytes + (page.length ? 1 : 0);
                page.push(row);
                if (page.length >= Protocol.MAX_BATCH) flush(false);
            }
            flush(true);
        });
    }

    // Loads a service crafter's recipes into main's cache; the first load
    // publishes its 'recipes' row (CraftWorkshopService), which the worker
    // plans the crafter from.
    async ensureCraftRecipes(state) {
        if (CraftShopService.isServiceCrafter(state)) {
            await CraftWorkshopService.knownFor(state.characterId);
        }
    }

    projectedEntryFor(characterId) {
        if (!this.worker || !this.ready || this.stopping || !this.snapshotsLoaded) {
            return { ok: false, reason: 'worker_not_ready' };
        }
        if (this.fencedBots.has(characterId) || this.commandInflight.has(characterId)) {
            return { ok: false, reason: 'projection_owner_busy' };
        }
        const state = LifeState.cachedState(characterId);
        return state ? { ok: true, entry: { state } } : { ok: false, reason: 'missing_state' };
    }

    snapshotPressure() {
        const scheduler = Metrics.schedulerState || {};
        return {
            lagMs: Math.max(
                Number(Metrics.currentEventLoopLag?.() || 0),
                Number(scheduler.lagMs || 0)
            ),
            player: Number(scheduler.realPlayers || 0) > 0 || scheduler.mode === 'player'
        };
    }

    markDirty(state, options = {}) {
        // Deferred inventory/memory notifications can still carry the object
        // from before a native paid leg. Coalescing that object over the new
        // leg leaves the worker waiting at the old meeting state indefinitely.
        const current = LifeState.cachedState(Number(state?.characterId));
        if (current && (Number(current.simulation?.revision || 0) > Number(state?.simulation?.revision || 0)
            || Number(current.simulation?.revision || 0) === Number(state?.simulation?.revision || 0)
                && Number(current.updatedAt || 0) > Number(state?.updatedAt || 0))) state = current;
        if (!state?.characterId || !this.worker || !this.ready) {
            return { ok: false, reason: 'worker_not_ready' };
        }
        // A full snapshot carries the rows it read at its start; a row saved
        // after that (a bot seeded beside the worker's boot) is queued like any
        // other and goes out after the snapshot (startSnapshotJob drains it).
        const result = this.snapshotQueue.mark(state, options);
        if (result.ok && result.entry.critical && !this.snapshotInFlightInitial) {
            this.flushCriticalSnapshots().catch((error) => this.recordError(error));
        }
        if (this.snapshotQueue.size() >= this.snapshotQueue.pageSize) this.scheduleSnapshotContinuation();
        return result;
    }

    async sendSnapshotPage(rows, options = {}) {
        const payload = {
            rows,
            done: options.done === true,
            initial: options.initial === true,
            ...(options.priority ? { priority: options.priority } : {})
        };
        if (!this.post('snapshot_page', payload, null, options.bytes)) return false;
        DiagnosticConfig.developerDiagnostics && (this.counters.snapshotsSent += rows.length);
        DiagnosticConfig.developerDiagnostics && (this.counters.snapshotPages += 1);
        return true;
    }

    async sendIncrementalEntries(entries, pageSize, priority = null, deadlineAt = Infinity) {
        await invoke('GameServer/Social/InteractionMemoryRuntime').ensureMany(entries.map(entry => Number((entry.state || entry).characterId)));
        // Count each row once instead of serializing every growing page prefix.
        // post() checks the counted upper bound of the envelope against the limit.
        const baseBytes = Protocol.byteLength(Protocol.envelope('snapshot_page', this.workerEpoch, {
            rows: [], done: false, initial: false, ...(priority ? { priority } : {})
        })) + 256;
        let pageBytes = baseBytes;
        let page = [];
        let rowsSent = 0;
        let pagesSent = 0;
        const flush = async () => {
            if (!page.length) return true;
            const rows = page;
            const bytes = pageBytes;
            page = [];
            pageBytes = baseBytes;
            if (!await this.sendSnapshotPage(rows, { initial: false, priority, bytes })) return false;
            rowsSent += rows.length;
            pagesSent += 1;
            DiagnosticConfig.developerDiagnostics && (this.counters.snapshotYields += 1);
            await yieldToLoop();
            return true;
        };

        for (const entry of entries) {
            if (rowsSent + page.length > 0 && Date.now() >= deadlineAt) break;
            await this.ensureCraftRecipes(entry.state || entry);
            const row = StateWire.packEntry({ state: entry.state || entry });
            const rowBytes = Protocol.byteLength([row]) - 2;
            const tooLarge = page.length > 0 && pageBytes + rowBytes + 1 > PAGE_BYTES;
            if (tooLarge || page.length >= pageSize) {
                if (!await flush()) return { ok: false, rowsSent, pagesSent };
            }
            pageBytes += rowBytes + (page.length ? 1 : 0);
            page.push(row);
        }
        if (!await flush()) return { ok: false, rowsSent, pagesSent };
        return { ok: true, rowsSent, pagesSent };
    }

    async sendFullSnapshot() {
        ClanSocial.send(this);
        // Re-read after reconciliation: releasing an invalid party updates
        // cached member ownership and membership. Sending the pre-repair
        // array would immediately seed the worker with the stale party again.
        const states = LifeState.everyState();
        const pageSize = this.snapshotQueue.pageSize;
        const baseBytes = Protocol.byteLength(Protocol.envelope('snapshot_page', this.workerEpoch, {
            rows: [], done: false, initial: true
        })) + 256;
        let pageBytes = baseBytes;
        let page = [];
        let pendingPage = null;
        let pendingBytes = baseBytes;
        let rowsSent = 0;
        let pagesSent = 0;

        const emit = async (rows, done, bytes) => {
            if (!await this.sendSnapshotPage(rows, { done, initial: true, bytes })) return false;
            rowsSent += rows.length;
            pagesSent += 1;
            DiagnosticConfig.developerDiagnostics && (this.counters.snapshotYields += 1);
            await yieldToLoop();
            return true;
        };

        // A page of fresh recipe loads can take most of a second on cold caches;
        // hand the loop back inside a page too, not only between pages.
        let sliceStartedAt = Date.now();
        for (let stateIndex = 0; stateIndex < states.length; stateIndex++) {
            if (Date.now() - sliceStartedAt >= SNAPSHOT_SLICE_MS) {
                DiagnosticConfig.developerDiagnostics && (this.counters.snapshotYields += 1);
                await yieldToLoop();
                sliceStartedAt = Date.now();
            }
            if (stateIndex % pageSize === 0) {
                await invoke('GameServer/Social/InteractionMemoryRuntime').ensureMany(
                    states.slice(stateIndex, stateIndex + pageSize).map(state => Number(state.characterId)));
            }
            const state = states[stateIndex];
            await this.ensureCraftRecipes(state);
            const row = StateWire.packEntry({ state });
            const rowBytes = Protocol.byteLength([row]) - 2;
            const tooLarge = page.length > 0 && pageBytes + rowBytes + 1 > PAGE_BYTES;
            if (tooLarge || page.length >= pageSize) {
                if (pendingPage && !await emit(pendingPage, false, pendingBytes)) return { ok: false, rowsSent, pagesSent };
                pendingPage = page;
                pendingBytes = pageBytes;
                page = [];
                pageBytes = baseBytes;
            }
            pageBytes += rowBytes + (page.length ? 1 : 0);
            page.push(row);
        }
        if (page.length) {
            if (pendingPage && !await emit(pendingPage, false, pendingBytes)) return { ok: false, rowsSent, pagesSent };
            pendingPage = page;
            pendingBytes = pageBytes;
        }
        if (!pendingPage) pendingPage = [];
        if (!await emit(pendingPage, true, pendingBytes)) return { ok: false, rowsSent, pagesSent };
        return { ok: true, rowsSent, pagesSent };
    }

    startSnapshotJob(mode, work, pressure = {}) {
        const startedAt = Config.developerDiagnostics ? Date.now() : 0;
        this.snapshotInFlightInitial = mode === 'full';
        const job = (async () => {
            try {
                const result = await work();
                if (Config.developerDiagnostics) this.snapshotLast = {
                    mode,
                    rows: Number(result?.rowsSent || 0),
                    pages: Number(result?.pagesSent || 0),
                    durationMs: Date.now() - startedAt,
                    deferred: false,
                    error: result?.ok === false ? 'send_failed' : null,
                    lagMs: Number(pressure.lagMs || 0),
                    player: pressure.player === true
                };
                return result;
            } catch (error) {
                if (Config.developerDiagnostics) this.snapshotLast = {
                    mode,
                    rows: 0,
                    pages: 0,
                    durationMs: Date.now() - startedAt,
                    deferred: false,
                    error: error?.message || String(error),
                    lagMs: Number(pressure.lagMs || 0),
                    player: pressure.player === true
                };
                throw error;
            } finally {
                this.snapshotInFlight = null;
                this.snapshotInFlightInitial = false;
                if (this.snapshotRefreshPending && this.started && !this.stopping) {
                    this.snapshotRefreshPending = false;
                    setImmediate(() => this.sendSnapshots(false).catch((error) => this.recordError(error)));
                }
                this.flushCriticalSnapshots().catch((error) => this.recordError(error));
                if (this.snapshotQueue.size()) this.scheduleSnapshotContinuation();
            }
        })();
        this.snapshotInFlight = job;
        return job;
    }

    async flushCriticalSnapshots() {
        if (!this.worker || !this.ready || this.snapshotInFlightInitial || this.snapshotBootstrapPending) return false;
        if (this.criticalSnapshotInFlight) return this.criticalSnapshotInFlight;

        const job = (async () => {
            while (this.worker && this.ready) {
                const entries = this.snapshotQueue.takeCritical(this.snapshotQueue.pageSize);
                if (!entries.length) break;
                const result = await this.sendIncrementalEntries(entries, this.snapshotQueue.pageSize, 'P0');
                if (!result.ok) {
                    entries.forEach((entry) => this.snapshotQueue.restoreCritical(entry));
                    break;
                }
                entries.forEach((entry) => this.snapshotQueue.complete(entry, true));
                DiagnosticConfig.developerDiagnostics && (this.counters.snapshotCriticalRuns += 1);
            }
            return true;
        })();
        this.criticalSnapshotInFlight = job;
        job.finally(() => {
            this.criticalSnapshotInFlight = null;
            if (this.snapshotRefreshPending && this.started && !this.stopping) {
                this.snapshotRefreshPending = false;
                setImmediate(() => this.sendSnapshots(false).catch(error => this.recordError(error)));
            }
        }).catch(() => null);
        return job;
    }

    scheduleSnapshotContinuation() {
        if (this.snapshotContinuationTimer || !this.started || this.stopping || !this.worker || !this.ready) return;
        this.snapshotContinuationTimer = setTimeout(() => {
            this.snapshotContinuationTimer = null;
            this.sendSnapshots(false, true).catch(error => this.recordError(error));
        }, 100);
        this.snapshotContinuationTimer.unref?.();
    }

    async sendSnapshots(initial = false, continuation = false) {
        if (!this.worker || !this.ready) return false;
        // Preserve bootstrap intent across a concurrent critical publication.
        // An incremental continuation has no final initial-ready marker.
        if (initial) this.snapshotBootstrapPending = true;
        await ClanSocial.refresh();
        await invoke('GameServer/Clan/ClanWarRuntime').refresh();
        await ClanSocial.enforceOne(this);
        ClanSocial.send(this);
        if (this.snapshotInFlight || this.criticalSnapshotInFlight) {
            this.snapshotRefreshPending = true;
            return false;
        }
        if (this.snapshotBootstrapPending) {
            this.snapshotBootstrapPending = false;
            DiagnosticConfig.developerDiagnostics && (this.counters.snapshotFullRuns += 1);
            return this.startSnapshotJob('full', async () => {
                const result = await this.sendFullSnapshot();
                if (!result?.ok) utils.infoWarn('EconomyWorker', 'initial snapshot failed after %d states in %d pages',
                    Number(result?.rowsSent || 0), Number(result?.pagesSent || 0));
                return result;
            });
        }

        if (!this.snapshotQueue.size()) return false;
        const pressure = this.snapshotPressure();
        const plan = this.snapshotQueue.takeNormal(pressure);
        if (plan.deferred) {
            DiagnosticConfig.developerDiagnostics && (this.counters.snapshotDeferrals += 1);
            if (Config.developerDiagnostics) this.snapshotLast = {
                mode: 'deferred',
                rows: 0,
                pages: 0,
                durationMs: 0,
                deferred: true,
                error: null,
                lagMs: pressure.lagMs,
                player: pressure.player
            };
            return false;
        }
        if (!plan.entries.length) return false;

        const governor = invoke('GameServer/Bot/Population/BackgroundWorkGovernor');
        let lease = null;
        if (continuation) {
            const admission = governor.admit({ job: 'cold_snapshots', resource: 'cold-snapshots',
                requestedBudgetMs: Math.max(1, Number(Config.schedulerSliceMs) || 12), minimumBudgetMs: 1,
                playerProtected: pressure.player, lagMs: pressure.lagMs });
            if (!admission.ok) { this.scheduleSnapshotContinuation(); return false; }
            lease = admission.lease;
        }

        DiagnosticConfig.developerDiagnostics && (this.counters.snapshotDirtyRuns += 1);
        return this.startSnapshotJob('dirty', async () => {
            const startedAt = Date.now();
            try {
                const result = await this.sendIncrementalEntries(plan.entries, plan.pageSize, null,
                    startedAt + (lease?.budgetMs || Math.max(1, Number(Config.schedulerSliceMs) || 12)));
                if (result.ok) plan.entries.slice(0, result.rowsSent).forEach(entry => this.snapshotQueue.complete(entry, true));
                return result;
            } finally {
                if (lease) governor.complete(lease, { durationMs: Date.now() - startedAt });
            }
        }, pressure);
    }

    notifyState(state, options = {}) {
        if (!state) return { ok: false, reason: 'missing_state' };
        return this.markDirty(state, { ...options, critical: options.critical !== false });
    }

    // A trade preparation ended (TradeMeetingService.discard: every end, the accept's too):
    // its far actors' rows go back to the worker. A bot whose command answered that it
    // waits on it is held unscheduled there; the row schedules it again (a bot that
    // still has its schedule keeps it). A fenced bot is the hot handoff's.
    preparationEnded(characterIds) {
        for (const id of characterIds) {
            const state = LifeState.cachedState(Number(id));
            if (state && !this.fencedBots.has(Number(id))) this.markDirty(state, { critical: true, reason: 'trade_preparation_end' });
        }
    }

    // An owner's release of the fence it took, by id: the fence goes even when
    // the bot has no cached row; a row there is goes back to the worker.
    // Serialize roster and inventory changes with an outstanding trade consent.
    // These are local reservations. Actors stay in the world and keep ticking.
    async fenceBot(characterId) {
        const id = Number(characterId);
        if (this.fencedBots.has(id) || this.commandInflight.has(id)) return { ok: false, reason: 'busy' };
        this.fencedBots.add(id);
        return { ok: true };
    }

    releaseFence(characterId, state = LifeState.cachedState(Number(characterId))) {
        this.fencedBots.delete(Number(characterId));
        if (state) return this.notifyState(state);
        return { ok: false, reason: 'missing_state' };
    }

    relookOwnLines(id, market) {
        if (market) DecisionEvents.raiseOn(id, 'goal_failed:line');
    }
    watchdog() {
        if (!this.worker || this.stopping) return;
        const now = Date.now();
        // While the main thread itself stood still (the Mac slept, a long pause)
        // it could receive no heartbeat, so that time is no evidence against the worker.
        const stalled = this.lastWatchdogAt ? now - this.lastWatchdogAt - 1000 : 0;
        this.lastWatchdogAt = now;
        if (stalled > 1000) this.lastHeartbeatAt = Math.min(now, this.lastHeartbeatAt + stalled);
        const age = now - this.lastHeartbeatAt;
        if (!this.ready) {
            // Boot (module load, datapack load, catalog transfer, init) sends no heartbeat and
            // slows with the Mac's load ('running after N ms boot'); a restart would only boot again.
            const bootLimit = Math.max(10000, Number(Config.coldWorkerBootMs) || 60000);
            if (age > bootLimit) this.terminateWorker('watchdog_boot', age, bootLimit);
            return;
        }
        const deadLimit = Math.max(10000, Number(Config.coldWorkerDeadMs) || 10000);
        if (age > deadLimit) this.terminateWorker('watchdog_dead', age, deadLimit);
    }

    // Every kill main decides is logged before it happens and named again by the exit line;
    // an exit with no cause set is the worker's own (crash, OOM, resourceLimits).
    terminateWorker(cause, ageMs = null, limitMs = null) {
        if (!this.worker || this.terminateCause) return;
        this.terminateCause = cause;
        utils.infoWarn('EconomyWorker', 'terminating the worker: %s, heartbeat age %s ms (limit %s ms), last message %s, restarts so far %d',
            cause, ageMs === null ? '-' : ageMs, limitMs === null ? '-' : limitMs, this.lastWorkerMessage || 'none', this.restartCount);
        this.worker.terminate().catch(() => null);
    }

    raidForecastPressure(now = Date.now()) {
        const sample = this.lastWorkerSnapshot;
        const heartbeatAgeMs = Math.max(0, now - this.lastHeartbeatAt);
        return { ready: !!this.worker && this.ready && this.snapshotsLoaded && !this.stopping
                && heartbeatAgeMs <= 3000
                && Number.isFinite(sample.eventLoopUtilization) && Number.isFinite(sample.eventLoopLagMaxMs),
            heartbeatAgeMs, utilization: Number(sample.eventLoopUtilization) || 0,
            lagMs: Number(sample.eventLoopLagMaxMs) || 0, pendingGoals: this.partyGoalRequests };
    }

    onWorkerError(error) {
        DiagnosticConfig.developerDiagnostics && (this.counters.workerErrors += 1);
        this.recordError(error);
    }

    onWorkerExit(code, worker = this.worker, epoch = this.workerEpoch) {
        if (this.worker !== worker || this.workerEpoch !== epoch) return;
        for (const [id, held] of this.commandInflight) {
            const preparation = held.meetingToken ? held : held.meetingPending;
            if (preparation) this.finishMeetingPreparation(id, preparation, null, Error('trade_meeting_worker_exited'));
        }
        this.economyDecisions.clear();
        DiagnosticConfig.developerDiagnostics && (this.counters.workerExits += 1);
        this.tableChannel.detach(this);
        this.worker = null;
        this.ready = false;
        this.snapshotsLoaded = false;
        this.waiters.forEach((waiter) => waiter.reject(new Error('cold_worker_exited')));
        this.waiters.clear();
        if (this.stopping) return;
        // Healthy means up 30 s after loading its world (the shared restart rule).
        const restart = RestartBackoff.next(this.restartCount, this.loadedAt, Date.now());
        this.loadedAt = 0;
        const restartDelay = restart.delayMs;
        this.restartCount = restart.crashes;
        DiagnosticConfig.developerDiagnostics && (this.counters.workerRestarts += 1);
        Trace.record({ kind: 'restart', worker: 'cold', reason: this.terminateCause || `exit_${Number(code || 0)}` });
        utils.infoWarn('EconomyWorker', 'worker exited code=%d cause=%s last message %s; restarting in %dms',
            Number(code || 0), this.terminateCause || 'worker_own_exit', this.lastWorkerMessage || 'none', restartDelay);
        this.restartTimer = setTimeout(() => this.startWorker(), restartDelay);
        this.restartTimer.unref?.();
    }

    recordError(error) {
        Metrics.recordColdOwnerError(error);
        utils.infoWarn('EconomyWorker', '%s', error?.message || String(error));
    }

    stop() {
        if (this.stopPromise) return this.stopPromise;
        const pending = this.stopCurrent(this.worker, this.workerEpoch).finally(() => {
            if (this.stopPromise === pending) this.stopPromise = null;
        });
        this.stopPromise = pending;
        return pending;
    }

    async stopCurrent(worker, epoch) {
        // Fence posted continuations before cancellation, early returns or any
        // drain await. A stopped same-epoch recipient cannot be rearmed.
        this.tableChannel.stopActorRecipient?.(this, epoch);
        this.economyDecisions.clear();
        if (!this.started) return { stopped: true };
        this.stopping = true;
        if (this.watchdogTimer) clearInterval(this.watchdogTimer);
        if (this.reconcileTimer) clearInterval(this.reconcileTimer);
        if (this.snapshotContinuationTimer) clearTimeout(this.snapshotContinuationTimer);
        if (this.historyCleanupTimer) clearInterval(this.historyCleanupTimer);
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.watchdogTimer = null;
        this.reconcileTimer = null;
        this.snapshotContinuationTimer = null;
        this.historyCleanupTimer = null;
        this.restartTimer = null;
        await within(this.snapshotInFlight || Promise.resolve(), 10000).catch(() => null);
        await within(this.criticalSnapshotInFlight || Promise.resolve(), 10000).catch(() => null);
        let drained = null;
        if (worker && this.worker === worker && this.workerEpoch === epoch) {
            const msgId = this.post('shutdown', { deadlineAt: Date.now() + 10000 });
            if (msgId) {
                drained = await within(new Promise((resolve, reject) => this.waiters.set(msgId, { resolve, reject })),
                    10000, null).catch(() => null);
            }
        }
        await Promise.allSettled([...this.liveOrders.values()]);
        await within(this.historyCleanupInFlight || Promise.resolve(), 10000).catch(() => null);
        this.historyCleanupInFlight = null;
        if (worker) await worker.terminate().catch(() => null);
        if (this.worker === worker) this.worker = null;
        if (this.workerEpoch !== epoch) return { stopped: true, drained };
        this.started = false;
        return { stopped: true, drained };
    }
    failureSnapshot() {
        const worker = this.lastWorkerSnapshot?.failures || {};
        const faultsByStage = { ...(worker.faultsByStage || {}) };
        for (const [stage, count] of Object.entries(this.failures.faultsByStage)) faultsByStage[stage] = (faultsByStage[stage] || 0) + count;
        return { workerFaults: Number(worker.workerFaults || 0) + this.failures.protocolFaults, faultsByStage,
            lastFault: this.failures.lastFault, faultBackoff: Number(worker.faultBackoff || 0),
            faultQuarantined: Number(worker.faultQuarantined || 0), commandDbErrors: 0,
            swallowed: FailureLog.merge(FailureLog.snapshot(), worker.swallowed) };
    }

    snapshot() {
        return {
            ...(Config.developerDiagnostics ? this.counters : { diagnosticsEnabled: false }),
            started: this.started,
            ready: this.ready,
            snapshotsLoaded: this.snapshotsLoaded,
            epoch: this.workerEpoch,
            heartbeatAgeMs: this.worker ? Math.max(0, Date.now() - this.lastHeartbeatAt) : null,
            worker: { ...this.lastWorkerSnapshot },
            refusals: { planBidRefused: AfkMarket.planBidRefused(), townTripRefused: AfkMarket.townTripRefused() },
            failures: this.failureSnapshot(),
            nearDecisions: { ...this.nearDecisions },
            economyDecisions: Config.developerDiagnostics ? { hits: this.economyDecisions.hits, misses: this.economyDecisions.misses, held: this.economyDecisions.byId.size } : null,
            snapshots: {
                ...this.snapshotQueue.snapshot(),
                inFlight: !!this.snapshotInFlight,
                inFlightInitial: this.snapshotInFlightInitial,
                refreshPending: this.snapshotRefreshPending,
                criticalInFlight: !!this.criticalSnapshotInFlight,
                ...(Config.developerDiagnostics ? {
                last: { ...this.snapshotLast },
                fullRuns: this.counters.snapshotFullRuns,
                dirtyRuns: this.counters.snapshotDirtyRuns,
                criticalRuns: this.counters.snapshotCriticalRuns,
                yields: this.counters.snapshotYields,
                deferrals: this.counters.snapshotDeferrals
                } : {})
            }
        };
    }
}

module.exports = new EconomyCoordinator();
module.exports.EconomyCoordinator = EconomyCoordinator;
module.exports.npcPlanningCatalogRows = npcPlanningCatalogRows;
module.exports.npcPlanningLookup = npcPlanningLookup;
