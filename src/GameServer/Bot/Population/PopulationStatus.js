const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const Metrics = invoke('GameServer/Bot/Population/PopulationMetrics');
const DecisionEvents = invoke('GameServer/Bot/AI/DecisionEvents');
const Situations = invoke('GameServer/Bot/Situations');
// A count map as name:n, most first.
const top = rows => Object.entries(rows || {}).sort((a, b) => b[1] - a[1]).map(([why, count]) => `${why}:${count}`).join(',');
const MarketTelemetry = invoke('GameServer/Bot/Economy/MarketTelemetry');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const PartyState = invoke('GameServer/Bot/Population/BackgroundPartyState');
const MarketSnapshot = invoke('GameServer/Bot/Economy/MarketSnapshot');
const ClanSimulationService = invoke('GameServer/Clan/ClanSimulationService');
const ClanActionService = invoke('GameServer/Clan/ClanActionService');
const ClanEconomyService = invoke('GameServer/Clan/ClanEconomyService');
const ClanWarehouseService = invoke('GameServer/Clan/ClanWarehouseService');
const ClanGoalService = invoke('GameServer/Clan/ClanGoalService');
const ClanPartyService = invoke('GameServer/Clan/ClanPartyService');
const ClanMarketService = invoke('GameServer/Clan/ClanMarketService');
const ClanTitleService = invoke('GameServer/Clan/ClanTitleService');
const BackgroundWorkGovernor = invoke('GameServer/Bot/Population/BackgroundWorkGovernor');
const BackgroundJobRegistry = invoke('GameServer/Bot/Population/BackgroundJobRegistry');
const ColdCombatProfile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const NpcDecay = invoke('GameServer/World/Generics/NpcDecay');
const Npc = invoke('GameServer/Npc/Npc');
const NpcWander = invoke('GameServer/Npc/NpcWander');
const AttackRange = invoke('GameServer/Actor/AttackRange');
const SpoilSweep = invoke('GameServer/Npc/SpoilSweep');
const Attack = invoke('GameServer/Actor/Attack');
const { heapRecord, heapsLine } = require('./WorkerHeapTelemetry');
const { performance } = require('node:perf_hooks');
let mainEluMark = performance.eventLoopUtilization();
const ClanPlanningCoordinator = invoke('GameServer/Clan/ClanPlanningCoordinator');
const HistoryDatabase = invoke('HistoryDatabase');
const CheckpointCoordinator = invoke('DatabaseCheckpointCoordinator');
const MarketTradeOverviewReader = invoke('MarketTradeOverviewReader');
const PathfindingWorkerPool = invoke('GameServer/Geodata/PathfindingWorkerPool');
const PacketFrame = invoke('Packet/Frame');
const SpotProfiles = invoke('GameServer/Bot/Population/SpotProfiles');
const LevelingRoutes = invoke('GameServer/Bot/AI/LevelingRoutes');
const GeodataEngine = invoke('GameServer/Geodata/GeodataEngine');
let lastMoneyPacketMissing = 0;
// The body's fact posts (BotLifeState.notifyNearFacts reasons); any other
// near post reason is a named raise.
const NEAR_FACTS = Object.freeze(['bag', 'equip', 'level', 'death', 'revive', 'near_spot', 'near_left', 'activated']);

function isBotSession(session) {
    return session && session.accountId && String(session.accountId).startsWith('bot_');
}

const PopulationStatus = {
    counts() {
        const BotManager = invoke('GameServer/Bot/BotManager');
        const sessions = BotManager.sessions || [];
        let hot = 0, merchants = 0;
        for (const session of sessions) {
            if (!isBotSession(session) || !session.actor || session.populationStaging || session.actor.fetchIsOnline?.() === false) continue;
            hot++;
            if (session.plan === 'merchant') merchants++;
        }
        const active = Math.max(0, hot - merchants);
        const lifeCounts = LifeState.counts();
        const partyCounts = PartyState.counts();
        const targetCombat = LifeState.targetCombatSummary();
        const partyRequests = LifeState.partyRequestSummary();

        return {
            hot,
            active,
            parties: partyCounts.active || 0,
            merchants,
            services: merchants,
            total: Math.max(hot, lifeCounts.total || 0),
            persisted: lifeCounts.total || 0,
            targetCombat,
            partyRequests,
            raidSearch: invoke('GameServer/Bot/Population/PopulationService').opportunisticRaids?.searchCounters.snapshot() || null,
            marketState: MarketSnapshot.snapshot()
        };
    },

    // The heap of every isolate of the server, each from the module that owns that thread (null: no report
    // yet). The caller passes the records it already holds: economyWorker is
    // EconomyCoordinator.snapshot().worker, history and checkpoint are Database.stats().history and
    // .checkpoint, pathWorkers is PathfindingWorkerPool.stats(); an omitted one is read from its owner.
    heaps({ economyWorker, history = HistoryDatabase.stats(), checkpoint = CheckpointCoordinator.snapshot(),
        pathWorkers = PathfindingWorkerPool.stats() } = {}) {
        const heaps = { main: heapRecord(), economy: economyWorker?.v8Heap || null, clan: ClanPlanningCoordinator.metrics().v8Heap || null,
            history: history.v8Heap || null, checkpoint: checkpoint.v8Heap || null,
            market: MarketTradeOverviewReader.stats().v8Heap || null };
        (pathWorkers.v8Heaps || []).forEach((heap, index) => { heaps[`path${index}`] = heap; });
        return heaps;
    },

    // The near bots' line, always on (logSummary prints it without
    // diagnostics), from the coordinator's snapshot: nearFacts=bag/equip/
    // level/death/revive/near_spot/near_left/activated, their fact posts queued since
    // start; nearRaises=, the posts a named raise made (DecisionEvents
    // raiseDecision: arrived_town, money, goal_failed, ...); nearDecisions=
    // accepted/refused/dropped/linesStale, the decisions their bodies took, refused as
    // older than the one held, or dropped as the bot cooled before they came; their own
    // lines' looks refused as the row moved before main applied them.
    // nearRaiseOver= (only when any): raises past a body's pending bag's cap
    // (DecisionEvents.NEAR_NAMES), dropped.
    nearText(coordinator) {
        const nearFacts = coordinator?.snapshots?.nearFacts || {}, decisions = coordinator?.nearDecisions || {};
        const raises = Object.entries(nearFacts).reduce((sum, [reason, count]) => NEAR_FACTS.includes(reason) ? sum : sum + count, 0);
        return `nearFacts=${NEAR_FACTS.map(reason => nearFacts[reason] || 0).join('/')} nearRaises=${raises}`
            + ` nearDecisions=${decisions.accepted || 0}/${decisions.refused || 0}/${decisions.dropped || 0}/${decisions.linesStale || 0}`
            + (DecisionEvents.nearOverflow() ? ` nearRaiseOver=${DecisionEvents.nearOverflow()}` : '');
    },

    workerBusyText() {
        const busy = invoke('GameServer/Bot/Population/EconomyCoordinator').takeBusyWindow();
        const ms = busy.activeMs + busy.idleMs;
        if (!(ms > 0)) return `workerElu=- workerEluMax=- workerLag=-`;
        return `workerElu=${(busy.activeMs / ms).toFixed(2)} workerEluMax=${busy.maxElu.toFixed(2)} workerLag=${Math.round(busy.lagMs)}ms`;
    },

    goalText(_queue, coordinator) {
        const worker = coordinator?.worker || {}, failures = coordinator?.failures || {}, mb = bytes => bytes ? Math.round(bytes / 1024 / 1024) : '-';
        const mainElu = performance.eventLoopUtilization(mainEluMark);
        mainEluMark = performance.eventLoopUtilization();
        const geodata = GeodataEngine.storageStats();
        const active = invoke('GameServer/Bot/BotManager').sessions.filter(s => s.actor && s.aiActive).length;
        return `liveAi=${active}`
            + ` botFaults=${failures.faultBackoff || 0}/${failures.faultQuarantined || 0}/${failures.workerFaults || 0}`
            + ` ${this.swallowedText(failures.swallowed)}`
            + ` commandDbErrors=${failures.commandDbErrors || 0} ${this.pathPoolText()} ${this.packetRefusedText()}`
            + ` clanRestarts=${ClanPlanningCoordinator.metrics().restarts || 0}`
            + ` ${this.workerBusyText()} mainElu=${mainElu.utilization.toFixed(2)} workerHeapGc=${mb(worker.heapAfterGc)}/${mb(worker.heapAfterGcMax10)}MB`
            + ` geo=${mb(geodata.loadedBytes)}MB/${geodata.loadedRegions} geoViews=${mb(geodata.attachedBytes)}+${mb(worker.geodata?.attachedBytes)}MB`
            + ` geoRaw=${geodata.rawRegions || 0} geoIndexOnly=${geodata.indexOnlyRegions || 0}`
            + ` geoHeightReads=${geodata.heightFileReads || 0}+${worker.geodata?.heightFileReads || 0} ${this.npcHateText()}`
            + this.decisionText(worker);
    },

    // The worker's decision counts (links, the build's node cap, doors, situations, solo
    // windows): on the goal line and on the full diagnostics line alike.
    decisionText(worker = {}) {
        return this.linksText(worker.links) + (worker.nodeCapBuilds === undefined ? '' : ` nodeCap=${worker.nodeCapBuilds} asksDeep=${worker.asksPastDepth} shotFlips=${worker.sourceShotFlips} quietGear=${worker.quietGearBuilds}`) + this.doorsText(worker.buildDoors) + this.situationsText(worker.situations, Situations.counts());
    },

    // swallowed=<failures>/<sites>: failures main and the economy worker survived since start (FailureLog:
    // a catch that kept its fallback, a lost write, an unhandled rejection), each site's first one
    // logged with its stack; 0/0 when healthy.
    swallowedText(swallowed = invoke('GameServer/Bot/Population/EconomyCoordinator').failureSnapshot().swallowed) {
        const counts = Object.values(swallowed || {});
        return `swallowed=${counts.reduce((sum, count) => sum + count, 0)}/${counts.length}`;
    },

    // pathPool=<slots up>/<size> ('-' before the first path request starts the pool);
    // pathCrashes=<crashes>/<respawns> since start (PathfindingWorkerPool: a crashed slot respawns at
    // once, then with the shared worker backoff); 0/0 when healthy.
    pathPoolText(paths = PathfindingWorkerPool.stats()) {
        return `pathPool=${paths.started ? paths.workers || 0 : '-'}/${paths.size || 0}`
            + ` pathCrashes=${paths.crashes || 0}/${paths.respawns || 0}`;
    },

    // packetRefused=<inbound frames>/<outbound packets>/<strings without a terminator> refused since
    // start (Packet/Frame: a bad inbound frame or string fails its packet, an outbound packet over
    // 65535 B is not sent); 0/0/0 when healthy.
    packetRefusedText() {
        const refused = PacketFrame.refusals();
        return `packetRefused=${refused.inbound}/${refused.outbound}/${refused.unterminated}`;
    },

    // doors=<caller>:<built>:<served>:<left to the step>:<read as held>:<moved down its agenda>: every door since the worker started.
    // raised=<link>@<place>:<n>: what woke a review (Reaction). rejected=<why>:<n>: what main refused at the act.
    doorsText(doors) {
        return doors ? ` doors=${Object.entries(doors).map(([caller, row]) => `${caller}:${row.join(':')}`).join(',')} rejected=${top(DecisionEvents.rejections())}` : '';
    },

    // situations=raised:<name@place>:<n>,...;woke:<decision><name>:<n>,...;decided:<decision>:<taken>/<served>,
    // <decision>:unwoken:<caller>:<n>,...[;search:<n>/<ms>ms][;over:<n>]: the worker's situation counts since it started
    // (Situations.counts), diagnostics off too, most first. decided build: taken (a situation woke it, the step
    // built) / served (the held card served the step). unwoken: a decision taken with no woken bit, by its
    // caller (0 for a solo step: the one gate); search: the earning spot's searches and their
    // time (EquipmentIncomeRoute.searchTotals); over: keys past the maps' cap. main: main's
    // own counts (its raises on far rows, BotLifeState.raiseOnRow), summed in.
    situationsText(worker, main) {
        if (!worker) return '';
        const sum = (a = {}, b = {}) => {
            const out = { ...a };
            for (const [key, n] of Object.entries(b)) out[key] = Array.isArray(n) ? n.map((v, at) => v + (out[key]?.[at] || 0)) : n + (out[key] || 0);
            return out;
        };
        const c = { raised: sum(worker.raised, main?.raised), woke: sum(worker.woke, main?.woke), decided: sum(worker.decided, main?.decided),
            unwoken: sum(worker.unwoken, main?.unwoken), overflow: (worker.overflow || 0) + (main?.overflow || 0) };
        const decided = Object.entries(c.decided || {}).map(([name, row]) => `${name}:${row[0]}/${row[1]}`);
        const unwoken = Object.entries(c.unwoken || {}).sort((a, b) => b[1] - a[1])
            .map(([key, n]) => `${key.slice(0, key.indexOf(':'))}:unwoken:${key.slice(key.indexOf(':') + 1)}:${n}`);
        return ` situations=raised:${top(c.raised)};woke:${top(c.woke)};decided:${[...decided, ...unwoken].join(',')}`
            + (worker.search ? `;search:${worker.search.count}/${Math.round(worker.search.ms)}ms` : '')
            + (c.overflow ? `;over:${c.overflow}` : '');
    },

    // links=<link>:<rebuilt>/<kept>[,mask<n>,key<n>],new<n>;...: the decision links since the
    // worker started (EconomyContext buildShadow; developerDiagnostics only): rebuilt/kept as the
    // link's key decides (a link still on masks: as it would decide); mask (those only): today's mask rebuilt what the
    // key keeps; key: the key would rebuild what the mask keeps (a possibly stale answer); new: answers with nothing
    // to compare.
    linksText(links) {
        if (!links) return '';
        const rows = Object.entries(links).map(([link, r]) =>
            `${link}:${r.rebuilt}/${r.kept}${r.maskOnly === undefined ? '' : `,mask${r.maskOnly},key${r.keyOnly}`},new${r.unjudged}`);
        return ` links=${rows.join(';')}`;
    },

    // Mobs that forgot a chase (out of reach / no path / 2 min without an attack), mobs left out of
    // combat still hating, mobs sent home unseen or with a blocked way, melee swings kept on a target
    // that stepped away, started attacks dropped because the target left the view, and Spoil casts
    // bots left out on monsters with no list.
    npcHateText() {
        const hate = Npc.hateStats();
        const home = NpcWander.homeTeleportStats();
        return `npcHate=${hate.outOfReach}o/${hate.noPath}n/${hate.idleWithHate}i/${hate.attackTimeout}t/${home.unseen}h/${home.blocked}b`
            + ` keptSwings=${Attack.keptSwings()} lostView=${AttackRange.lostFromViewCount()}`
            + ` spoilNoList=${SpoilSweep.sparedSpoils()}`;
    },

    // What a long recording needs every 30 s, diagnostics on or off, each from its owner (the same
    // readings the status line prints): bots, players, main's lag, the database queue and checkpoint,
    // the path pool, geodata, main's heap (after GC once WorkerHeapTelemetry observes), repairs and
    // background jobs. src/Perf/LiveRecorder stores it (PopulationService.logSummary).
    vitals() {
        const database = invoke('Database').stats();
        const paths = PathfindingWorkerPool.stats();
        const jobs = BackgroundJobRegistry.snapshot();
        const pick = (object, keys) => Object.fromEntries(keys.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
        return {
            bots: { hot: invoke('GameServer/Bot/BotManager').sessions.filter(session =>
                isBotSession(session) && session.actor && !session.populationStaging && session.actor.fetchIsOnline?.() !== false).length },
            players: invoke('GameServer/Bot/Population/PopulationService').realPlayerSessions().length,
            lag: { nowMs: Math.round(Metrics.currentEventLoopLag()), sustainedMs: Math.round(Metrics.sustainedEventLoopLag()) },
            database: { ...pick(database, ['path', 'historyPath', 'pending', 'maxPending', 'failures', 'avgWaitMs', 'avgRunMs', 'operations', 'overBudgetJobs']),
                checkpoint: pick(database.checkpoint, ['inFlight', 'last', 'lastReset', 'lastResetAttempt']),
                maintenance: database.maintenance || null },
            pathWorkers: pick(paths, ['workers', 'size', 'busy', 'queue', 'companionBusy', 'companionQueue', 'inFlight', 'crashes', 'respawns']),
            geodata: GeodataEngine.storageStats(),
            mainHeap: heapRecord(),
            jobs: jobs.enabled === false ? null : { ...pick(jobs, ['registered', 'inFlight']), jobs: Object.fromEntries(Object.entries(jobs.jobs || {})
                .map(([name, job]) => [name, pick(job, ['inFlight', 'started', 'completed', 'deferred', 'errors', 'lastStartedAt', 'lastCompletedAt'])])) }
        };
    },

    summary() {
        if (!Config.developerDiagnostics) return { enabled: false };
        const counts = this.counts();
        const metrics = Metrics.snapshot();
        const lag = Math.round(metrics.eventLoop.lagMs);
        const maxLag = Math.round(metrics.eventLoop.maxLagMs);
        const heapMb = metrics.memory?.heapUsed ? Math.round(metrics.memory.heapUsed / 1024 / 1024) : 0;
        const scheduler = metrics.scheduler || {};
        const partyFormation = metrics.partyFormation || {};
        const assembly = invoke('GameServer/Bot/Population/PopulationService').partyAssemblyEvents?.metrics || {};
        const actorPath = metrics.pathfinding?.actor || {};
        const companionPath = metrics.pathfinding?.companion || {};
        const stateRetention = metrics.stateRetention || {};
        const partyFormationStages = metrics.partyFormationStages || {};
        const skipReasons = Object.entries(metrics.skippedResolveReasons || {})
            .map(([reason, count]) => `${reason}:${count}`)
            .join('|') || 'none';
        const market = MarketTelemetry.snapshot();
        const pathWorkers = PathfindingWorkerPool.stats();
        const raidAggro = invoke('GameServer/World/RaidBossMinionManager').stats();
        const raidIndex = invoke('GameServer/World/RaidEntityIndex').stats(invoke('GameServer/World/World'));
        const npcDecay = NpcDecay.stats();
        const hotLod = invoke('GameServer/Bot/AI/HotActorLodPolicy').snapshot(invoke('GameServer/Bot/BotManager').sessions || []);
        const hotDispatch = invoke('GameServer/Bot/AI/HotAiDispatcher').snapshot();
        const governor = BackgroundWorkGovernor.snapshot();
        const backgroundJobs = BackgroundJobRegistry.snapshot();
        const clanSimulation = {
            founder: ClanSimulationService.metrics(),
            actions: ClanActionService.metrics(),
            economy: ClanEconomyService.metrics(),
            warehouse: ClanWarehouseService.metrics(),
            goals: ClanGoalService.metrics(),
            titles: ClanTitleService.metrics(),
            market: ClanMarketService.metrics(),
            party: ClanPartyService.metrics()
        };
        const stageP95 = (stages, names) => names
            .map((name) => `${name}:${stages?.[name]?.p95Ms || 0}`)
            .join('|');
        const clanActionStages = stageP95(clanSimulation.actions.stages, ['claim', 'projection', 'execute', 'settle', 'follow_up', 'total']);
        const clanActionTypeStages = ['goal_plan', 'contribution', 'warehouse', 'market', 'party']
            .map((type) => `${type}:${clanSimulation.actions.stages?.[`execute:${type}`]?.p95Ms || 0}`)
            .join('|');
        const clanActionDeferP95 = clanSimulation.actions.stages?.defer?.p95Ms || 0;
        const clanWorker = clanSimulation.goals.equipment?.worker || {};
        const clanFounderStages = stageP95(clanSimulation.founder.stages, ['candidate_projection', 'clan_projection', 'resolve_candidate', 'scan_loop', 'total']);
        const governorDeferrals = Object.entries(governor.deferralReasons || {})
            .map(([reason, count]) => `${reason}:${count}`)
            .join('|') || 'none';
        const governorJobs = Object.entries(governor.jobs || {})
            .map(([job, value]) => {
                const grantedAvg = Math.round(Number(value.grantedMs || 0) / Math.max(1, Number(value.admitted || 0)));
                const actualAvg = Math.round(Number(value.actualMs || 0) / Math.max(1, Number(value.completed || 0)));
                return `${job}:${value.admitted || 0}/${value.deferred || 0}/${value.completed || 0}/${value.overruns || 0}:${grantedAvg}>${actualAvg}ms`;
            })
            .join('|') || 'none';
        const partyRequiredReasons = Object.entries(counts.partyRequests.requiredReasons || {})
            .map(([reason, count]) => `${reason}:${count}`)
            .join('|') || 'none';
        const stateRetentionPolicyRows = Object.entries(stateRetention.policyRows || {})
            .map(([policy, count]) => `${policy}:${count}`)
            .join('|') || 'none';
        const database = invoke('Database').stats();
        // Maintenance tries refused since start (state retention, WAL truncate), job:reason.
        const maintenanceRefusals = Object.entries(database.maintenance?.refusals || {})
            .map(([reason, count]) => `${reason}:${count}`)
            .join('|') || 'none';
        // DB jobs that ran past the queue's drain slice since start, the three most frequent: op:count:maxMs.
        const databaseOverBudget = Object.entries(database.overBudgetJobs || {})
            .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0])).slice(0, 3)
            .map(([operation, entry]) => `${operation}:${entry.count}:${entry.maxMs}ms`)
            .join('|') || 'none';
        // Failed and refused (a named refusal: an outcome) operations by name, most first.
        const databaseOps = field => Object.entries(database.operations || {})
            .filter(([, value]) => Number(value[field] || 0) > 0)
            .sort((left, right) => Number(right[1][field] || 0) - Number(left[1][field] || 0)
                || left[0].localeCompare(right[0]))
            .map(([operation, value]) => `${operation}:${value[field]}`)
            .join('|') || 'none';
        const databaseFailureOps = databaseOps('failures'), databaseRefusalOps = databaseOps('refusals');
        const checkpoint = database.checkpoint || {};
        const checkpointLast = checkpoint.last || {};
        const checkpointDebt = Math.max(0,
            Number(checkpointLast.logFrames || 0) - Number(checkpointLast.checkpointedFrames || 0));
        const lodSubsystems = Object.entries(hotLod.subsystems || {})
            .map(([name, value]) => `${name}:${value.count || 0}/${value.p95Ms || 0}/${value.items || 0}`)
            .join('|') || 'none';
        // Per occupied spot of the world index: the bots standing or
        // travelling there against the spot's capacity.
        const farmIndex = LifeState.occupancyIndex();
        const farmCapacity = {
            spots: 0,
            violations: 0,
            maxReserved: 0,
            maxExcess: 0,
            worstSpot: 'none',
            worstReserved: 0,
            worstCapacity: 0,
            worstExcess: 0
        };
        for (const spotId of farmIndex.spotIds()) {
            const spot = SpotProfiles.findById(spotId);
            const present = spot ? farmIndex.physicalCount(spotId) : 0;
            if (!present) continue;
            const capacity = LevelingRoutes.roomForSpot(spot);
            farmCapacity.spots += 1;
            farmCapacity.maxReserved = Math.max(farmCapacity.maxReserved, present);
            if (present > capacity) {
                farmCapacity.violations += 1;
                farmCapacity.maxExcess = Math.max(farmCapacity.maxExcess, present - capacity);
                if (present - capacity > farmCapacity.worstExcess) {
                    farmCapacity.worstSpot = spotId;
                    farmCapacity.worstReserved = present;
                    farmCapacity.worstCapacity = capacity;
                    farmCapacity.worstExcess = present - capacity;
                }
            }
        }

        const summary = {
            ...counts,
            metrics,
            governor,
            backgroundJobs,
            opportunisticRaids: invoke('GameServer/Bot/Population/PopulationService').opportunisticRaids?.snapshot() || null,
            clanSimulation,
            market,
            hotLod,
            hotDispatch,
            line: `hot=${counts.hot} parties=${counts.parties} persisted=${counts.persisted} merchants=${counts.merchants} partyRequests=${counts.partyRequests.total} partyRequired=${counts.partyRequests.required} partyPreferred=${counts.partyRequests.preferred} partyBlocked=${counts.partyRequests.blocked} partyMaxAge=${Math.round(counts.partyRequests.maxAgeMs / 1000)}s partyRequiredReasons=${partyRequiredReasons} marketListings=${market.delta.listingsOpened} marketSpeculative=${market.delta.speculativeListings} marketBuyStores=${market.delta.buyStoresOpened} marketBuys=${market.delta.purchases} marketItems=${market.delta.itemsSold} marketAdena=${market.delta.adenaTraded} dynamicBuyerSales=${market.delta.dynamicBuyerSales} dynamicBuyerItems=${market.delta.dynamicBuyerItems} dynamicBuyerAdena=${market.delta.dynamicBuyerAdena} staticBuyerSales=${market.delta.staticBuyerSales} staticBuyerItems=${market.delta.staticBuyerItems} staticBuyerAdena=${market.delta.staticBuyerAdena} marketNoOffer=${market.delta.noOffer} marketFundingShort=${market.delta.fundingShort} marketSoldOut=${market.delta.soldOut} marketExpired=${market.delta.expired} marketDemandClosed=${market.delta.demandClosed} marketDemandPruned=${market.delta.demandPrunedItems} ticks=${metrics.delta.hotTicks} combatActions=${metrics.delta.combatActions} skillUses=${metrics.delta.skillUses} heals=${metrics.delta.heals} skipped=${metrics.delta.skippedResolves} skipReasons=${skipReasons} partyForms=${metrics.delta.partyFormations} partyRecruits=${metrics.delta.partyRecruits} partyDissolves=${metrics.delta.partyDissolutions} partyFormP95=${partyFormation.p95Ms || 0}ms partyAssembly=${assembly.events || 0}/${assembly.attempts || 0} partyMeetingCut=${assembly.meetingCut || 0} partyFormBudgetStops=${metrics.delta.partyFormationBudgetStops || 0} partyFormDeferrals=${metrics.delta.partyFormationDeferrals || 0} partyFormStages=${Object.entries(partyFormationStages).map(([stage, value]) => `${stage}:${value.p95Ms || 0}`).join('|') || 'none'} dbFlushes=${metrics.delta.dbFlushes} schedulerMode=${scheduler.mode || 'unknown'} playerMode=${scheduler.playerMode || 'idle'} realPlayers=${scheduler.realPlayers || 0} connectingPlayers=${scheduler.connectingPlayers || 0} companions=${scheduler.companions || 0} schedulerLag=${scheduler.lagMs || 0}ms backgroundDeferrals=${metrics.delta.backgroundDeferrals || 0} slowResolves=${metrics.delta.slowResolves || 0} actorPath=${actorPath.count || 0}/${actorPath.p95Ms || 0}/${actorPath.maxMs || 0}ms companionPath=${companionPath.count || 0}/${companionPath.p95Ms || 0}/${companionPath.maxMs || 0}ms pathWorkers=${pathWorkers.workers || 0}w/${pathWorkers.busy || 0}b/${pathWorkers.queue || 0}q/${pathWorkers.maxQueue || 0}mq/${pathWorkers.completed || 0}ok/${pathWorkers.errors || 0}err/${pathWorkers.rejected || 0}rej/${pathWorkers.stale || 0}stale ${this.pathPoolText(pathWorkers)} ${this.packetRefusedText()} ${this.swallowedText()} raidAggro=${raidAggro.engagements || 0}/${raidAggro.minionsAlerted || 0} raidMinions=${raidAggro.refills || 0}/${raidAggro.groupVisits || 0}/${raidAggro.removalFeeds || 0} raidIndex=${raidIndex.bosses || 0}b/${raidIndex.minions || 0}m/${raidIndex.rebuilds || 0}r/${raidIndex.objectsScanned || 0}s npcDecay=${npcDecay.scheduled || 0}s/${npcDecay.expired || 0}e/${npcDecay.retries || 0}r/${npcDecay.discarded || 0}d ${this.npcHateText()} heap=${heapMb}MB lag=${lag}ms lagSustained=${Metrics.sustainedEventLoopLag()}ms maxLag=${maxLag}ms`
        };
        const missingTotal = require('../Economy/PurchaseFunding').summary().moneyPacketMissing;
        summary.moneyPacketMissing = Math.max(0, missingTotal - lastMoneyPacketMissing);
        summary.moneyPacketMissingTotal = missingTotal;
        lastMoneyPacketMissing = missingTotal;
        summary.line += ` moneyPacketMissing=${summary.moneyPacketMissing}`;
        const improvements = invoke('GameServer/Bot/Economy/BotImprovementService').summary();
        summary.improvementDeferred = improvements.improvementDeferred;
        summary.improvementRetired = improvements.improvementRetired;
        summary.planDeferred = Number(invoke('GameServer/Bot/Population/PopulationService').planDeferred || 0);
        summary.line += ` improvementDeferred=${summary.improvementDeferred} improvementRetired=${summary.improvementRetired} planDeferred=${summary.planDeferred}`;
        summary.clanFinanceMs = invoke('GameServer/ClanHall/Runtime').financeSummary().p95Ms;
        summary.line += ` clanFinanceMs=${summary.clanFinanceMs}`;
        summary.boardReviewWakeups = metrics.delta.boardReviewWakeups || 0;
        summary.line += ` boardReviewWakeups=${summary.boardReviewWakeups}`;
        summary.line += ` hotDispatch=${hotDispatch.depth || 0}/${hotDispatch.urgentDepth || 0}/${hotDispatch.maxDepth || 0} hotDispatchFlow=${hotDispatch.enqueued || 0}/${hotDispatch.completed || 0}/${hotDispatch.coalesced || 0}/${hotDispatch.canceled || 0}/${hotDispatch.errors || 0} hotDispatchWait=${hotDispatch.waitP95Ms || 0}/${hotDispatch.waitMaxMs || 0}ms hotDispatchRun=${hotDispatch.runP95Ms || 0}/${hotDispatch.runMaxMs || 0}ms`;
        summary.line += ` stateRetention=${metrics.delta.stateRetentionRuns || 0}/${metrics.delta.stateRetentionRows || 0}/${stateRetention.policy || 'none'} stateRetentionNext=${stateRetention.nextPolicy || 'none'} stateRetentionP95=${stateRetention.p95Ms || 0}ms stateRetentionRows=${stateRetentionPolicyRows} maintenanceRefusals=${maintenanceRefusals} stateRetentionErrors=${metrics.delta.stateRetentionErrors || 0} stateRetentionOverruns=${metrics.delta.stateRetentionOverruns || 0}`;
        summary.line += ` clanSim=${clanSimulation.founder.founderCreated || 0}/${clanSimulation.founder.existingClanJoins || 0}/${clanSimulation.founder.founderBlocked || 0} clanActions=${clanSimulation.actions.claimed || 0}/${clanSimulation.actions.succeeded || 0}/${clanSimulation.actions.failed || 0}/${clanSimulation.actions.queueAgeAvgMs || 0}ms clanActionFlow=${clanSimulation.actions.claimed || 0}/${clanSimulation.actions.resolved || 0}/${clanSimulation.actions.releasedUnstarted || 0}/${clanSimulation.actions.deferred || 0} clanActionQueue=${clanSimulation.actions.queuePending || 0}/${clanSimulation.actions.queueReady || 0}/${clanSimulation.actions.queueRunning || 0}/${Math.round(Number(clanSimulation.actions.queueOldestReadyAgeMs || 0) / 1000)}s clanActionLease=${clanSimulation.actions.leaseRecoveries || 0}/${clanSimulation.actions.releaseConflicts || 0}/${clanSimulation.actions.budgetOverruns || 0} clanActionP95=${clanActionStages} clanActionTypeP95=${clanActionTypeStages} clanActionDeferP95=${clanActionDeferP95}ms clanFounderP95=${clanFounderStages} clanFounderBudget=${clanSimulation.founder.budgetStops || 0}/${clanSimulation.founder.budgetOverruns || 0} clanLevels=${clanSimulation.economy.levelUps || 0} clanDeposits=${clanSimulation.warehouse.depositsApplied || 0} clanGoals=${clanSimulation.goals.activeGoals || 0}/${clanSimulation.goals.replans || 0} clanLlm=${clanSimulation.goals.llm?.requested || 0}/${clanSimulation.goals.llm?.selected || 0}/${clanSimulation.goals.llm?.fallback || 0}/${clanSimulation.goals.llm?.pendingEntries || 0} clanLlmTokens=${clanSimulation.goals.llm?.promptTokensActual || clanSimulation.goals.llm?.promptTokensEstimated || 0}/${clanSimulation.goals.llm?.completionTokens || 0} clanContext=${clanSimulation.goals.context?.builds || 0}/${Math.round(clanSimulation.goals.context?.tokenAvg || 0)}/${clanSimulation.goals.candidates?.cacheHits || 0} clanTitles=${clanSimulation.titles.appliedClans || 0}/${clanSimulation.titles.appliedTitles || 0}/${clanSimulation.titles.llm?.requested || 0}/${clanSimulation.titles.llm?.pendingEntries || 0} clanTitleTokens=${clanSimulation.titles.llm?.promptTokensActual || clanSimulation.titles.llm?.promptTokensEstimated || 0}/${clanSimulation.titles.llm?.completionTokens || 0} clanMarket=${clanSimulation.market.purchases || 0}/${clanSimulation.market.deposited || 0} clanParty=${clanSimulation.party.operationsStarted || 0}/${clanSimulation.party.operationsSucceeded || 0}/${clanSimulation.party.operationsFailed || 0}`;
        summary.line += ` bgGovernor=${governor.mode || 'idle'}/${governor.usedMs || 0}/${governor.capMs || 0}/${Object.keys(governor.resources || {}).length} bgGovernorFlow=${governor.admitted || 0}/${governor.deferred || 0}/${governor.completed || 0}/${governor.overruns || 0} bgGovernorDeferrals=${governorDeferrals}`;
        const delay = metrics.eventLoop.delay || {};
        summary.line += ` clanPlannerWorker=${clanWorker.running ? 'ready' : 'idle'}/${clanWorker.pending || 0}/${clanWorker.completed || 0}/${clanWorker.failures || 0} clanPlannerRunMax=${Math.round(clanWorker.maxRunMs || 0)}ms`;
        summary.line += ` loopDelay=${delay.p95Ms || 0}/${delay.p99Ms || 0}/${delay.maxMs || 0}ms:${delay.windowMs || 0}ms`;
        summary.line += ` bgGovernorJobs=${governorJobs} bgJobs=${backgroundJobs.registered || 0}/${backgroundJobs.inFlight || 0}/${backgroundJobs.tickMs || 0}ms bgJobFlow=${backgroundJobs.due || 0}/${backgroundJobs.started || 0}/${backgroundJobs.completed || 0}/${backgroundJobs.skipped || 0}/${backgroundJobs.deferred || 0}/${backgroundJobs.coalesced || 0}/${backgroundJobs.errors || 0}`;
        const economyWorker = invoke('GameServer/Bot/Population/EconomyCoordinator').snapshot();
        const worker = economyWorker.worker || {};
        summary.economyWorker = economyWorker;
        summary.line += ' heaps=' + heapsLine(PopulationStatus.heaps({ economyWorker: worker }));
        const invalidIpcReasons = Object.entries(economyWorker.invalidReasons || {}).map(([reason, count]) => `${reason}:${count}`).join('|') || 'none';
        const snapshots = economyWorker.snapshots || {}, lastSnapshot = snapshots.last || {};
        summary.line += ` dbOverBudget=${databaseOverBudget} dbFailures=${databaseFailureOps} dbRefusals=${databaseRefusalOps}`
            + ` checkpointDebt=${checkpointDebt} aiSubsystems=${lodSubsystems}`;
        summary.line += ' ' + this.goalText({}, economyWorker);
        summary.line += ' economyWorker=' + (economyWorker.ready ? 'ready' : 'starting') + ' invalid=' + invalidIpcReasons;
        if (worker.caches) {
            const s = worker.caches.spotValue || {};
            summary.line += ` workerCaches=s:${s.memo || 0}/${s.best || 0}/${s.income || 0}/${s.bases || 0}/${s.cells || 0}:${s.memoHits || 0}/${s.memoMisses || 0}:${s.memoEvictions || 0}/${s.incomeEvictions || 0}/${s.baseEvictions || 0}/${s.resets || 0}:${s.bestHits || 0}/${s.bestMisses || 0}:${s.incomeHits || 0}/${s.incomeMisses || 0},k:${worker.caches.kitProfiles || 0}`;
        }
        summary.line += ` mainKits=${ColdCombatProfile.kitStoreSize()}`;
        summary.line += ' snapshot=' + (snapshots.dirty || 0) + '/' + (lastSnapshot.rows || 0);
        summary.line += ` ${this.nearText(economyWorker)}${this.decisionText(worker)}`;
        return summary;
    }
};

module.exports = PopulationStatus;
