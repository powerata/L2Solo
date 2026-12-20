const { DiagnosticMetricMap } = require('../Population/DiagnosticMetricMap');
const Config = require('../Population/PopulationConfig');
const { hasPlayerClient } = require('../Population/PlayerActivitySignal');
const { CLIENT_VISIBILITY_RADIUS, inClientView } = invoke('GameServer/World/WorldConstants');
const ActorQueries = require('../../World/ActorSpatialQueries');
const PROMOTION_HOLD_MS = 8000;
const PLAYER_THREAT_HOLD_MS = 10000;
const FULL_AMBIENT_TICK_MS = 3000;
const FULL_STATUS_MS = 3000;

function isRealPlayerSession(session) {
    return !!(
        session?.actor?.fetchIsOnline?.() === true &&
        hasPlayerClient(session)
    );
}

function actorId(actor) {
    return Number(actor?.fetchId?.() || 0);
}

function distance2d(first, second) {
    if (!first || !second) return Infinity;
    const dx = Number(first.fetchLocX?.()) - Number(second.fetchLocX?.());
    const dy = Number(first.fetchLocY?.()) - Number(second.fetchLocY?.());
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return Infinity;
    return Math.sqrt((dx * dx) + (dy * dy));
}

function stateFor(session) {
    session.hotActorLod ||= {
        tier: 'full',
        reason: 'initial',
        promotedUntil: 0,
        lastPromotionReason: null,
        lastStatusAt: 0
    };
    return session.hotActorLod;
}

function stats(values) {
    if (!values.length) return { count: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const sum = sorted.reduce((total, value) => total + value, 0);
    return {
        count: sorted.length,
        avgMs: Math.round(sum / sorted.length),
        p95Ms: Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]),
        maxMs: Math.round(sorted[sorted.length - 1])
    };
}

const telemetry = {
    counters: {
        fullTicks: 0,
        promotions: 0,
        statusRefreshes: 0,
        packetBroadcasts: 0,
        packetSkips: 0,
        packetRecipients: 0,
        packetBytes: 0
    },
    last: {},
    tickDurations: [],
    statusDurations: [],
    subsystems: new DiagnosticMetricMap()
};

function increment(name, count = 1) {
    if (!Config.developerDiagnostics) return { enabled: false };
    telemetry.counters[name] = Number(telemetry.counters[name] || 0) + Math.max(0, Number(count) || 0);
}

function promote(session, reason = 'player_interaction', now = Date.now()) {
    if (!session) return false;
    const state = stateFor(session);
    const wasPromoted = Number(state.promotedUntil || 0) > now;
    const changedReason = state.lastPromotionReason !== reason;
    state.promotedUntil = Math.max(Number(state.promotedUntil || 0), now + PROMOTION_HOLD_MS);
    state.lastPromotionReason = reason;
    state.reason = reason;
    if (!wasPromoted || changedReason) increment('promotions');
    return true;
}

function playerContext(session, realPlayers, now, World = null) {
    const bot = session?.actor;
    if (!bot) return null;
    if (session.clanAllianceQuest) return 'player_clan_quest';
    if (session.clanAmbitionActive) return 'clan_ambition';
    if (session.partyCompanion === true && session.followPlayerSession) return 'player_party';
    if (session.hotBackgroundPartyId) {
        const group = invoke('GameServer/Bot/AI/HotBackgroundParty').roster(session);
        if (group.some(member => member.playerAutopilot)) return 'autopilot_party';
        // A party shares player proximity. Test only connected players, not all
        // actors in each party member's neighbourhood.
        if (World) realPlayers = ActorQueries.humans(World, isRealPlayerSession, true);
        if (group.some(member => member.actor?.state?.fetchHits?.() || member.actor?.state?.fetchCasts?.()
            || now - Number(member.incomingThreatAt || 0) < PLAYER_THREAT_HOLD_MS
            || realPlayers.some(player => inClientView(member.actor?.fetchLocX?.(), member.actor?.fetchLocY?.(),
                player.actor?.fetchLocX?.(), player.actor?.fetchLocY?.())))) return 'hot_party';
    }
    if (session.chatArrivalActive || session.inConversation || session.activeTrade || session.pendingPartyInvite) return 'player_interaction';

    const botId = actorId(bot);
    const currentTargetId = Number(session.currentTargetId || bot.fetchDestId?.() || 0);
    const incomingThreatId = Number(session.incomingThreatId || 0);
    const incomingRecent = now - Number(session.incomingThreatAt || 0) <= PLAYER_THREAT_HOLD_MS;
    if (World) {
        // Current target, incoming actor and reverse selection are addressed;
        // preserve registration order for the original reason precedence.
        const candidates = new Set(World.actorPresenceSessions('onlineHuman', botId));
        for (const id of [currentTargetId, incomingRecent ? incomingThreatId : 0]) {
            const candidate = ActorQueries.byId(World, id);
            if (candidate && isRealPlayerSession(candidate)) candidates.add(candidate);
        }
        realPlayers = [...candidates].sort((a, b) => World.registeredActorById(actorId(a.actor)).order
            - World.registeredActorById(actorId(b.actor)).order);
    }
    for (const playerSession of realPlayers) {
        const player = playerSession.actor;
        const playerId = actorId(player);
        if (playerId && currentTargetId === playerId) return 'player_target';
        if (playerId && incomingRecent && incomingThreatId === playerId) return 'player_damage';
        if (botId && Number(player.fetchDestId?.() || 0) === botId) return 'player_selected';
    }
    return null;
}

function evaluate(session, sessions = [], now = Date.now()) {
    const bot = session?.actor;
    const state = stateFor(session);
    const World = ActorQueries.native(sessions) ? sessions : null;
    const realPlayers = World ? [] : (Array.isArray(sessions) ? sessions : []).filter(isRealPlayerSession);
    const nearest = World ? ActorQueries.nearestPlayer(World, bot) : null;
    const nearestDistance = nearest ? nearest.distance : realPlayers.reduce((nearest, playerSession) => (
        Math.min(nearest, distance2d(bot, playerSession.actor))
    ), Infinity);
    const context = playerContext(session, realPlayers, now, World);
    if (context) promote(session, context, now);
    // Combat is full while it lasts and no longer, seen by a player or not: a body a mob
    // hits answers it (defends itself, drinks, retreats) as a C4 character does, or a hot
    // bot out of every player's view stands still and dies. The combat stance
    // (fetchCombats) stays on 15 s after the last landed blow, offensive cast or hit
    // taken (CombatStance, Lisvus), so its end is the event; no hold after it.
    const combat = !!(bot?.state?.fetchHits?.() || bot?.state?.fetchCasts?.() || bot?.state?.fetchCombats?.());

    const heldPromotion = Number(state.promotedUntil || 0) > now;
    // Player visibility determines packet recipients and local chat, never whether a bot lives.
    const tier = 'full';
    const reason = combat ? 'combat' : session.autopilotPermissions ? 'player_autopilot'
        : heldPromotion ? 'promotion_hold' : 'ambient';
    state.tier = tier;
    state.reason = reason;
    state.nearestPlayerDistance = Number.isFinite(nearestDistance) ? Math.round(nearestDistance) : null;
    state.evaluatedAt = now;
    // playerVisible: a real player is within the client's view of the bot (the
    // nearest one, from this same read); BotAI's local chat reads it.
    return { tier, reason, nearestPlayerDistance: nearestDistance, playerVisible: nearestDistance <= CLIENT_VISIBILITY_RADIUS,
        promotedUntil: Number(state.promotedUntil || 0), highRisk: heldPromotion || combat };
}

function nextTickDelay(session, context, random = Math.random) {
    if (!context) return FULL_AMBIENT_TICK_MS;
    if (context.highRisk || context.nearestPlayerDistance <= 1200) return 1000 + random() * 200;
    return FULL_AMBIENT_TICK_MS;
}

function shouldRefreshStatus(session, context, now = Date.now()) {
    if (!session) return false;
    const interval = FULL_STATUS_MS;
    const state = stateFor(session);
    return !session.botStatus || now - Number(state.lastStatusAt || 0) >= interval;
}

function recordStatusRefresh(session, durationMs, now = Date.now()) {
    stateFor(session).lastStatusAt = now;
    if (!Config.developerDiagnostics) return;
    increment('statusRefreshes');
    telemetry.statusDurations.push(Math.max(0, Number(durationMs) || 0));
    if (telemetry.statusDurations.length > 512) telemetry.statusDurations.shift();
}

function recordTick(tier, durationMs) {
    if (!Config.developerDiagnostics) return { enabled: false };
    increment('fullTicks');
    telemetry.tickDurations.push(Math.max(0, Number(durationMs) || 0));
    if (telemetry.tickDurations.length > 1024) telemetry.tickDurations.shift();
}

function recordPacketBroadcast(recipients, bytes) {
    if (!Config.developerDiagnostics) return { enabled: false };
    const count = Math.max(0, Number(recipients) || 0);
    if (!count) { increment('packetSkips'); return; }
    increment('packetBroadcasts');
    increment('packetRecipients', count);
    increment('packetBytes', Math.max(0, Number(bytes) || 0) * count);
}

function recordSubsystem(name, durationMs, items = 0) {
    if (!Config.developerDiagnostics) return { enabled: false };
    const key = String(name || 'unknown');
    const entry = telemetry.subsystems.get(key) || { durations: [], items: 0 };
    entry.durations.push(Math.max(0, Number(durationMs) || 0));
    if (entry.durations.length > 512) entry.durations.shift();
    entry.items += Math.max(0, Number(items) || 0);
    telemetry.subsystems.set(key, entry);
}

function snapshot(sessions = []) {
    if (!Config.developerDiagnostics) return { enabled: false };
    const population = { full: 0 };
    (Array.isArray(sessions) ? sessions : []).forEach((session) => {
        if (!String(session?.accountId || '').startsWith('bot_') || !session.actor) return;
        population.full++;
    });
    const delta = {};
    Object.keys(telemetry.counters).forEach((key) => { delta[key] = telemetry.counters[key] - Number(telemetry.last[key] || 0); });
    telemetry.last = { ...telemetry.counters };
    const subsystems = Object.fromEntries([...telemetry.subsystems.entries()].map(([name, entry]) => [name, {
        ...stats(entry.durations),
        items: entry.items
    }]));
    const result = {
        constants: { visibilityRadius: CLIENT_VISIBILITY_RADIUS, promotionHoldMs: PROMOTION_HOLD_MS,
            fullAmbientTickMs: FULL_AMBIENT_TICK_MS },
        population,
        counters: { ...telemetry.counters },
        delta,
        tick: stats(telemetry.tickDurations),
        status: stats(telemetry.statusDurations),
        subsystems
    };
    telemetry.tickDurations = [];
    telemetry.statusDurations = [];
    telemetry.subsystems = new DiagnosticMetricMap();
    return result;
}

module.exports = {
    VISIBILITY_RADIUS: CLIENT_VISIBILITY_RADIUS, PROMOTION_HOLD_MS, FULL_AMBIENT_TICK_MS,
    evaluate, nextTickDelay, promote, shouldRefreshStatus, recordStatusRefresh,
    recordTick, recordPacketBroadcast, recordSubsystem, snapshot, isRealPlayerSession
};
