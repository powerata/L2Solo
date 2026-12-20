'use strict';
const Config = require('./ClanWarConfig');
const Policy = require('./ClanWarPolicy');
const Alliance = require('./BotAlliance');
const Raids = require('./ClanRaidControl');

// Keep the FIFO per clan. At each pulse its head is the next independent
// task for which the clan has an uncommitted roster.
function tasks(d, clan, plan, at) {
    const sightings = (plan.intel || []).filter(i => at - i.at < Config.intelTtlMs
        && d.war.view.between(clan.id, i.enemyClanId).mutual);
    sightings.push(...Alliance.aidSightings(d, clan, at));
    const war = sightings.map(i => ({ ...i, priority: plan.lossResponse?.action === 'counterattack'
        && plan.lossResponse.until > at && i.enemyClanId === plan.lossResponse.enemyClanId ? 90 : 70 }));
    return [...war, ...d.territory.orders(clan.id, at), ...Raids.orders(clan, d, at)]
        .sort((a, b) => b.priority - a.priority || (b.score || 0) - (a.score || 0));
}

function blocked(intel, own, plan, at) {
    const key = Policy.assignmentKey(intel);
    const same = own.filter(p => Policy.assignmentKey(p.stats.warOperation) === key);
    // Reinforce a major attack in waves. A party that has reached the spot
    // already contributes to the local observer's estimate of our strength.
    if (same.length && intel.kind === 'guard_spot' && intel.need > 1) {
        const incoming = same.filter(p => ['assembling', 'searching'].includes(p.stats.warOperation.status))
            .reduce((n, p) => n + p.memberIds.length, 0);
        if (incoming < intel.need && same.some(p => p.stats.warOperation.status !== 'returning')) return null;
    }
    if (same.length) return 'operation_active';
    const until = plan.operationCooldowns ? plan.operationCooldowns[key] : plan.nextOperationAt;
    return at < until ? 'operation_cooldown' : null;
}

function teams(d, clan, at, operations) {
    const taken = new Set(operations.flatMap(p => p.memberIds));
    const World = invoke('GameServer/World/World');
    const available = d.ownMembers(clan, at).filter(s => {
        if (taken.has(s.characterId) || invoke('GameServer/Bot/AI/BotServiceIdentity').isStaticService(s)) return false;
        // Check the live owner as well as the last published life state.
        // PopulationService validates the sessions again at commit time.
        const { session, actor } = World.registeredActorById(s.characterId) || {};
        if (!actor || session?.actor !== actor || !actor.fetchIsOnline() || actor.isDead()
            || actor.fetchClanId() !== clan.id || (session.hotBackgroundPartyId || null) !== (s.party?.partyId || s.partyId || null)) return false;
        return !(session.pvpDefense || session.pvpRevenge || session.pvpEncounter || session.pendingPvpProvocation
            || session.spotRelocation || session.pendingActorTeleport || session.partyCompanion || session.followPlayerSession
            || session.hotCompetitionCommit || session.clanCommandParty || session.activeTrade || session.trade
            || session.supplyErrandPhase || session.characterLeaving || session.hotHuntReview || session.staticService
            || session.botSiegeParty || session.siegeSupply || session.clanAllianceQuest || session.clanAmbitionActive);
    });
    const members = new Map(available.map(s => [s.characterId, s]));
    const roster = [];
    for (const party of d.parties.active()) {
        for (const id of party.memberIds) taken.add(id);
        if (!Policy.redirectable(party) || party.memberIds.length < Config.minMembers
            || !party.memberIds.every(id => members.has(id))) continue;
        if (require('../Bot/Population/HotPartyGuests').members(party).length) continue;
        roster.push({ party, members: party.memberIds.map(id => members.get(id)) });
    }
    const ranks = new Map((d.territory.interests.get(clan.id) || []).map(r => [r.spotId, r.score]));
    const observed = new Map(), defending = new Set();
    for (const camp of d.territory.summaries(clan.id, at)) {
        for (const id of camp.memberIds) observed.set(id, camp.spotId);
        if (camp.rivals) defending.add(camp.spotId);
    }
    const ground = s => observed.get(s.characterId) || s.spotId;
    const value = spotId => ranks.get(spotId) || 0;
    roster.sort((a, b) => value(a.party.spotId) - value(b.party.spotId));
    const free = available.filter(s => !taken.has(s.characterId) && !s.party?.partyId && !s.partyId);
    return { available, free, roster, value, ground, defending };
}

function select(intel, pool) {
    const role = s => invoke('GameServer/Bot/AI/BotRoles').inferRole(s);
    const scout = intel.kind === 'raid_scout', farm = Policy.farmOrder(intel);
    const max = scout ? Config.minMembers : farm ? Math.min(Config.maxMembers, intel.capacity)
        : intel.kind === 'guard_spot' && intel.need ? Math.min(Config.maxMembers, Math.max(Config.minMembers, intel.need))
            : Config.maxMembers;
    if (max < Config.minMembers) return null;
    const fits = s => (!intel.minLevel || s.level >= intel.minLevel - (farm ? 5 : 0))
        && (!intel.maxLevel || s.level <= intel.maxLevel + (farm ? 7 : 0));
    // Already present hunters fight locally; they cannot count as their own
    // reinforcements. A profitable farm is never traded for a poorer one.
    const move = spot => intel.enemyClanId || Policy.raidOrder(intel) || spot !== intel.spotId
        && (intel.disruptedSpotId === spot && intel.kind === 'relocate_farm'
            || !pool.defending.has(spot) && (!intel.score || pool.value(spot) < intel.score));
    const free = pool.free.filter(s => fits(s) && move(pool.ground(s)));
    const selected = scout ? free.sort((a, b) => pool.value(a.spotId) - pool.value(b.spotId)).slice(0, max)
        : Policy.roster(free, role, Config.minMembers, max);
    if (selected.length >= Config.minMembers) return { selected, existing: null };
    // Never split an existing roster. A larger relief party is acceptable
    // when the clan cannot form a small mobile group from reserves.
    const team = pool.roster.find(({ party, members }) => move(party.spotId)
        && members.length <= (intel.kind === 'guard_spot' ? Config.maxMembers : max)
        && members.every(s => fits(s) && move(pool.ground(s))) && (scout || members.some(s => role(s) === 'healer')
            && members.filter(s => !['healer', 'buffer'].includes(role(s))).length >= 2));
    return team ? { selected: team.members, existing: team.party } : null;
}

function prepare(d, clan, plan, at, operations) {
    if (operations.length >= Config.maxActiveOperations) return { reason: 'operation_capacity' };
    const own = operations.filter(p => p.stats.warOperation.clanId === clan.id);
    let pool, reason = 'no_fresh_intel';
    for (const intel of tasks(d, clan, plan, at)) {
        const skip = blocked(intel, own, plan, at);
        if (skip) { reason = skip; continue; }
        pool ??= teams(d, clan, at, operations);
        const team = select(intel, pool);
        if (team) return { ...team, intel, available: pool.available };
        reason = 'roster_not_ready';
    }
    return { reason };
}

module.exports = { prepare };
