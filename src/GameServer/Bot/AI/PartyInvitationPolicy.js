'use strict';

const Roles = () => invoke('GameServer/Bot/AI/BotRoles');
const Life = () => invoke('GameServer/Bot/Population/BotLifeState');

function position(subject, now = Date.now()) {
    const actor = subject?.actor;
    if (actor) return { locX: actor.fetchLocX?.(), locY: actor.fetchLocY?.(), locZ: actor.fetchLocZ?.() };
    const trip = subject?.stats?.travel;
    return subject?.activity === 'traveling' && trip && (!trip.run || (trip.run.from && trip.run.to))
        ? invoke('GameServer/Bot/Population/ColdTrip').positionAt(subject, now) : subject?.loc;
}

function stateOf(session) {
    return Life().cachedState(session.actor.fetchId()) || session.coldLifeState;
}

function request(state) {
    const ask = state?.stats?.partyRequest;
    return ask?.status === 'open' && !ask.clanGoalKey ? ask : null;
}

function busy(state, session) {
    const activity = session?.plan || state?.activity;
    if (session?.actor?.isDead?.() || (!session && (state?.vitals?.hp <= 0 || activity === 'dead'))) return 'bot_dead';
    if (session?.actor?.fetchPrivateStoreType?.() || session?.activeTrade || session?.activeNegotiation || session?.trade || state?.stats?.tradeMeeting
        || ['merchant', 'shopping', 'crafting', 'trading'].includes(activity)) return 'working';
    if (session?.pendingActorTeleport || session?.townTravel || session?.supplyErrandPhase || activity === 'traveling') return 'in_transit';
    if (session?.pvpDefense || session?.pvpEncounter || session?.currentTargetId || session?.actor?.state?.fetchHits?.()
        || session?.actor?.state?.fetchCasts?.() || activity === 'pk_hunting' || state?.stats?.pvpEncounter) return 'hunting_target';
    if (state?.stats?.clanPartyObjective?.status === 'open' || state?.stats?.partyRequest?.clanGoalKey
        || session?.clanAllianceQuest || session?.constActivityPaused) return 'clan_duty';
    return null;
}

function lookingForParty(state) {
    return !!request(state) || (state?.activity === 'party_wait' && !state.stats?.partyRequest);
}

function seeking(state, session) {
    return lookingForParty(state) && !busy(state, session)
        && !session?.partyCompanion && !session?.followPlayerSession && !session?.hotCompetitionCommit
        && !session?.hotBackgroundPartyId && !state?.party?.partyId && !state?.partyId
        && !state?.stats?.backgroundPartyId && !state?.stats?.playerPartyTakeover;
}

function willing(player, state, session, result, options) {
    const occupied = busy(state, session);
    if (occupied) return occupied;
    const id = session?.actor.fetchId() || state?.characterId;
    if (id && !invoke('GameServer/AfkTrade/TradeMeetingService').canJoinParty(id, state, session)) return 'working';
    const memory = result.memory;
    if (invoke('GameServer/Bot/AI/BotSocialMemory').recentlyAbandoned(memory, options.timestamp ?? Date.now())) return 'recently_abandoned';
    if (memory.wipesTogether >= 2 && memory.trust < 1 && memory.groupRuns <= memory.wipesTogether) return 'bad_hunt';
    const familiar = result.clanmate || options.friend === true || memory.trust >= 3 || memory.helpedInCombat > 0;
    const ask = request(state);
    const looking = lookingForParty(state);
    const persona = invoke('GameServer/Bot/AI/BotPersona').of(session) || invoke('GameServer/Bot/AI/BotPersona').of(state);
    const sociability = persona?.traits?.sociability ?? 0.5;
    if (!looking && !familiar) {
        const plan = state?.stats?.equipmentPlan;
        if (plan?.status === 'active' && plan.next?.spotId) return 'personal_goal';
        if (sociability < 0.4) return 'prefers_solo';
        const role = Roles().presentation(session?.actor || state).role;
        const playerRole = Roles().presentation(player.actor).role;
        const usefulPair = [role, playerRole].some(r => ['healer', 'buffer'].includes(r)) && role !== playerRole;
        if (!usefulPair && sociability < 0.7) return 'prefers_solo';
    }
    // A listing never spends money or triggers a population-wide forecast.
    if (options.confirm) {
        const reason = require('./PartyTravel').willingness(position(session || state, options.timestamp),
            position(player), state, session?.actor, { familiar, looking, required: ask?.priority === 'required',
                commitment: persona?.traits?.commitment });
        if (reason) return reason;
    }
    const spotId = ask?.spotId || session?.currentSpot?.id || state?.spotId;
    if (options.confirm && spotId && state && !familiar && ask?.priority !== 'required'
        && invoke('GameServer/Bot/Population/SpotProfiles').findById(spotId)) {
        const Economy = invoke('GameServer/Bot/Economy/EconomyContext');
        const peers = [player, ...invoke('GameServer/Bot/AI/PartyCompanionService').membersForLeader(player)];
        const verdict = invoke('GameServer/Bot/Population/PartyProgressComparison').compare(
            { ...state, spotId }, peers.map(peer => Economy.stateForActor(peer.actor, peer)),
            { objective: ask || { spotId }, timestamp: options.timestamp ?? Date.now() });
        if (verdict && !verdict.accept) return 'solo_sooner';
    }
    return null;
}

module.exports = { position, stateOf, request, seeking, willing };
