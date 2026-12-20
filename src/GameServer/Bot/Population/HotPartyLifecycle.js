const LiveCasts = require('../CombatAI/input/LiveCasts');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const InventorySummary = require('./InventorySummary');
const SavedStats = require('../SavedStats');
const World = invoke('GameServer/World/World');
const RaidEntityIndex = invoke('GameServer/World/RaidEntityIndex');
const Database = invoke('Database');
const pending = new Set();
const raidFailures = new Set();
const RAID_FAILURE_RETREAT_MS = 15000;
const id = session => Number(session?.actor?.fetchId?.());

function raidObjective(party) {
    return Parties.raidBossKey(party) ? party.stats.objective : null;
}

function raidBossForParty(party) {
    const bossKey = Parties.raidBossKey(party);
    const boss = bossKey ? RaidEntityIndex.bossByTemplateId(World, bossKey) : null;
    const expected = raidInstance(party);
    return expected && expected !== invoke('GameServer/RaidBoss/RaidEncounterScope').instanceId(boss) ? null : boss;
}

function raidInstance(party) {
    const objective = raidObjective(party);
    return objective?.fullRoster?.raidInstanceId || objective?.raidInstanceId
        || party.stats?.raidEncounter?.raidInstanceId || party.stats?.hotRaidBoss?.instanceId;
}

function captureHotRaidHp(party, timestamp = Date.now()) {
    const bossTemplateId = Parties.raidBossKey(party);
    if (!bossTemplateId) return party;
    const Roster = require('../../Clan/ClanRaidRoster');
    if (Roster.markerFor(party) && !Roster.held(party)) {
        if (!Roster.nativeHotStarted(party)) return party;
        party = { ...party, stats: { ...party.stats, raidAdmission: { ...party.stats.raidAdmission, startedAt: timestamp } } };
    }
    const previous = party.stats?.raidEncounter || {};
    if (['failed', 'defeated'].includes(previous.status)) return party;
    const boss = raidBossForParty(party);
    const hp = Math.max(0, Number(boss?.fetchHp?.() || 0));
    const maxHp = Math.max(1, Number(boss?.fetchMaxHp?.() || previous.maxHp
        || party.stats?.hotRaidBoss?.maxHp || previous.encounter?.mob?.maxHp || hp || 1));
    const instance = invoke('GameServer/RaidBoss/RaidEncounterScope').instanceId(boss) || raidInstance(party);
    const outcome = require('../../Clan/ClanRaidControl').outcomeFor(bossTemplateId, party.startedAt, instance);
    const defeated = !!outcome || !!boss && (boss.isDead?.() || boss.state?.fetchDead?.() || hp <= 0);
    const key = previous.key || `raid:${bossTemplateId}`;
    const encounter = !boss || defeated ? null : {
        ...(previous.encounter || {}),
        version: 1,
        key,
        hp,
        at: timestamp,
        slices: Number(previous.encounter?.slices || 0)
    };
    return { ...party, stats: { ...(party.stats || {}), raidEncounter: {
        ...previous,
        version: 1,
        key,
        bossTemplateId,
        raidInstanceId: instance || outcome?.instance || null,
        status: defeated ? 'defeated' : boss ? 'active' : 'unavailable',
        hp,
        maxHp,
        encounter,
        revision: Number(previous.revision || 0) + 1,
        updatedAt: timestamp,
        winnerPartyId: outcome?.partyId || null,
        defeatedAt: defeated ? timestamp : previous.defeatedAt || null
    } } };
}

function raidFailureReady(party, timestamp = Date.now()) {
    const encounter = party?.stats?.raidEncounter;
    return party?.status === 'hot' && encounter?.status === 'failed'
        && Number(encounter.failedAt || 0) > 0
        && Number(timestamp) - Number(encounter.failedAt) >= RAID_FAILURE_RETREAT_MS;
}

function stopRaidSessions(sessions, timestamp) {
    const AI = invoke('GameServer/Bot/BotAI');
    for (const member of sessions) {
        member.raidFailurePendingAt = timestamp;
        member.backgroundHuntTarget = null;
        member.currentTargetId = undefined;
        AI.stop(member);
        invoke('GameServer/Bot/AI/BotPvpTactics').stop(member, member.actor);
        member.actor?.attack?.abortCast?.(member, member.actor);
        member.actor?.attack?.clearTimers?.();
        member.actor?.automation?.abortAll?.(member.actor);
        member.actor?.unselect?.();
    }
}

function pauseRaidWorld(party, sourceSession) {
    const boss = raidBossForParty(party);
    if (!boss) return null;
    if (invoke('GameServer/RaidBoss/RaidEncounterScope').otherParticipants(World, boss, party.memberIds)) return boss;
    for (const entity of RaidEntityIndex.entitiesForRaid(World, {
        bossId: Number(boss.fetchId?.() || 0),
        bossTemplateId: Number(boss.fetchSelfId?.() || 0)
    })) {
        entity.abortCombatState?.(sourceSession);
    }
    return boss;
}

function resetRaidWorld(party, boss, maxHp, sourceSession) {
    if (!boss) return;
    if (invoke('GameServer/RaidBoss/RaidEncounterScope').otherParticipants(World, boss, party.memberIds)) return;
    if (require('../../RaidBoss/GrandBossRules').isGrandBoss(boss)) {
        // A failed expedition leaves the scripted encounter alive. Its native
        // regeneration and individual minion respawns continue after a wipe.
        boss.abortCombatState?.(sourceSession);
        return;
    }
    const minions = invoke('GameServer/World/RaidBossMinionManager');
    minions.removeMinions(World, boss, sourceSession);
    boss.abortCombatState?.(sourceSession);
    boss.setHp?.(maxHp);
    boss.statusUpdateVitals?.(boss);
    minions.attachBoss(World, boss);
}

function retreatRaidSessions(sessions, boss, timestamp) {
    const RaidSafety = invoke('GameServer/Bot/AI/BotRaidSafety');
    for (const member of sessions) {
        member.raidFailurePendingAt = undefined;
        member.hotRaidFailureAt = timestamp;
        if (!member.actor || member.actor.isDead?.() || member.actor.state?.fetchDead?.()) continue;
        RaidSafety.retreat(member, member.actor, boss, { distance: 2200 });
    }
}

function resumeRaidSessions(sessions) {
    const AI = invoke('GameServer/Bot/BotAI');
    for (const member of sessions) {
        if (member.actor) AI.init(member);
    }
}

function criticalRaidCasualty(value) {
    return require('./RaidCasualtyPolicy').critical(value);
}

function raidDeathDisposition(value, options = {}) {
    return require('./RaidCasualtyPolicy').disposition(value, options);
}

async function failRaidOnDeath(session, timestamp = Date.now(), options = {}) {
    const partyId = session?.hotBackgroundPartyId;
    if (!partyId || raidFailures.has(partyId)) return { ok: false, reason: 'not_hot_raid_or_pending' };
    const current = Parties.find(partyId);
    if (current?.status !== 'hot' || !raidObjective(current)
        || ['defeated', 'failed'].includes(current.stats?.raidEncounter?.status)) {
        return { ok: false, reason: 'not_hot_raid_or_pending' };
    }
    const Roles = invoke('GameServer/Bot/AI/BotRoles');
    const role = Roles.inferRole(session.actor || session.coldLifeState);
    const sessions = invoke('GameServer/Bot/AI/HotBackgroundParty').roster(session);
    const bossAtDeath = raidBossForParty(current);
    const hpAtDeath = Math.max(0, Number(bossAtDeath?.fetchHp?.()
        ?? current.stats?.raidEncounter?.hp ?? 0));
    const maxHpAtDeath = Math.max(1, Number(bossAtDeath?.fetchMaxHp?.()
        ?? current.stats?.raidEncounter?.maxHp ?? 1));
    const remainingHpRatio = Math.max(0, Math.min(1, hpAtDeath / maxHpAtDeath));
    const previousDamageCasualties = sessions.filter((member) => (
        member !== session && member.hotRaidCasualtyAt && !require('../../Clan/ClanRaidExpedition').helper(current, member)
    )).length;
    const disposition = options.reason ? 'abort' : raidDeathDisposition(session.actor || session.coldLifeState, {
        previousDamageCasualties,
        remainingHpRatio
    });
    if (disposition === 'continue') {
        session.hotRaidCasualtyAt = timestamp;
        session.hotRaidCasualtyRole = Roles.isPartyMusicFighter(session.actor || session.coldLifeState)
            ? 'damage' : role;
        session.backgroundHuntTarget = null;
        session.currentTargetId = undefined;
        return { ok: true, continued: true, reason: 'raid_continues_after_damage_death',
            role: session.hotRaidCasualtyRole, remainingHpRatio };
    }
    raidFailures.add(partyId);
    let resumed = false;
    try {
        const raidMemory = require('../AI/BotRaidMemory').hotFailure(bossAtDeath, partyId, sessions, timestamp);
        stopRaidSessions(sessions, timestamp);
        let saved = null;
        let boss = null;
        let maxHp = 1;
        let lastReason = 'raid_failure_persist_failed';
        for (let attempt = 0; attempt < 3 && !saved; attempt++) {
            await Life.settleWrites(current.memberIds);
            const latest = Parties.find(partyId);
            const states = members(latest);
            if (latest?.status !== 'hot' || !states) {
                lastReason = 'raid_party_changed';
                break;
            }
            const captured = captureHotRaidHp(latest, timestamp);
            const snapshot = captured.stats?.raidEncounter || {};
            maxHp = Math.max(1, Number(snapshot.maxHp || snapshot.encounter?.mob?.maxHp || snapshot.hp || 1));
            boss = pauseRaidWorld(captured, session) || boss;
            const failed = {
                ...captured,
                stats: { ...(captured.stats || {}), raidEncounter: {
                    ...snapshot,
                    status: 'failed',
                    remainingHpRatio: Math.max(0, Math.min(1, Number(snapshot.hp || 0) / maxHp)),
                    failureReason: options.reason || (disposition === 'fail_attrition'
                        ? 'damage_attrition' : 'critical_role_death'),
                    failedAt: timestamp,
                    failedPartyId: partyId,
                    updatedAt: timestamp,
                    revision: Number(snapshot.revision || 0) + 1
                } }
            };
            try {
                const memory = raidMemory?.instanceId === snapshot.raidInstanceId && snapshot.status !== 'defeated'
                    ? raidMemory : null;
                ({ party: saved } = await transition(failed, states, states, 'hot', 'raid_failed', memory));
            } catch (error) {
                lastReason = error?.message || lastReason;
            }
        }
        if (!saved) throw Error(lastReason);

        // The durable failed state is authoritative before the live boss is
        // restored. A crash can therefore never leave a healed boss attached
        // to a party that still believes its raid is active.
        if (raidMemory && raidMemory.instanceId === saved.stats?.raidEncounter?.raidInstanceId) {
            for (const participant of raidMemory.participants) bossAtDeath.raidMemoryAttackers?.delete(participant);
        }
        resetRaidWorld(saved, boss, maxHp, session);
        retreatRaidSessions(sessions, boss, timestamp);
        resumeRaidSessions(sessions);
        resumed = true;
        return { ok: true, party: saved };
    } finally {
        if (!resumed) {
            sessions.forEach((member) => { member.raidFailurePendingAt = undefined; });
            resumeRaidSessions(sessions);
        }
        raidFailures.delete(partyId);
    }
}

function members(party) {
    const ids = party?.memberIds || [];
    if (ids.length < 2 || ids.length > require('../../Clan/ClanRaidExpedition').capacity(party)
        || new Set(ids).size !== ids.length || !ids.includes(party.leaderId)) return null;
    const states = ids.map(id => Life.cachedState(id));
    return states.every(s => s?.party?.partyId === party.partyId) ? states : null;
}

function persistencePatch(state = {}, timestamp = Date.now(),
    inventorySummary = InventorySummary.saved(InventorySummary.canonicalize(state.inventory))) {
    return {
        level: Number(state.level || 1),
        exp: Number(state.exp || 0),
        sp: Number(state.sp || 0),
        adena: Number(state.adena || 0),
        homeRegion: state.homeRegion || null,
        currentRegion: state.currentRegion || null,
        spotId: state.spotId || null,
        activity: state.activity || 'hunting',
        phase: 'hot',
        activityStartedAt: state.timing?.activityStartedAt || null,
        lastResolvedAt: state.timing?.lastResolvedAt || null,
        lastHotAt: state.timing?.lastHotAt || null,
        locX: Number(state.loc?.locX || 0),
        locY: Number(state.loc?.locY || 0),
        locZ: Number(state.loc?.locZ || 0),
        hp: Number(state.vitals?.hp || 0),
        maxHp: Number(state.vitals?.maxHp || 0),
        mp: Number(state.vitals?.mp || 0),
        maxMp: Number(state.vitals?.maxMp || 0),
        targetLevelBand: state.levelBand || null,
        deathCount: Number(state.stats?.deaths || 0),
        partyId: state.party?.partyId || null,
        inventorySummary,
        ...SavedStats.statsColumns(state.stats),
        updatedAt: Number(state.updatedAt || timestamp)
    };
}

async function transition(party, states, next, phase, reason, raidMemory = null) {
    const at = Date.now();
    const stats = { ...party.stats, hotLifecycle: phase === 'hot'
        ? { startedAt: party.stats?.hotLifecycle?.startedAt || at, reason }
        : null };
    const nextStates = next.map(s => ({ ...s, phase, activity: 'grouped',
        timing: { ...s.timing, lastResolvedAt: at }, updatedAt: at }));
    const result = await Database.transitionBackgroundParty({ partyId: party.partyId,
        expectedStatus: party.status, expectedPartyRevision: party.revision, expectedPhase: states[0].phase,
        phase, statsJson: JSON.stringify(stats), ...(raidMemory ? { raidMemory } : {}),
        members: nextStates.map((s, index) => ({ characterId: s.characterId,
            expectedRevision: Number(states[index].simulation?.revision || 0),
            expectedUpdatedAt: states[index].updatedAt, patch: persistencePatch(s, at) })) });
    if (!result.ok) throw Error(result.reason);
    return { party: Parties.acceptRow(result.party), states: result.rows.map(row => Life.acceptLifecycleRow(row)) };
}


// Release an incapable material roster in place. Its native actors, wallet,
// HP and XP remain authoritative; only the fenced party membership changes.
async function releaseUnsafeHunt(partyId, finishReason = null, departure = null) {
    if (pending.has(partyId)) return { ok: false, reason: 'party_transition_pending' };
    const Material = require('./CraftMaterialParty');
    const party = Parties.find(partyId);
    if (departure && (party?.revision !== departure.revision || !party?.memberIds.includes(departure.id))) {
        return { ok: false, reason: 'party_roster_changed' };
    }
    const retained = departure?.retained;
    if (party?.status !== 'hot' || !finishReason && (!Material.isObjective(party.stats?.objective)
        || party.stats?.warOperation || party.stats?.raidAdmission)) return { ok: false, reason: 'not_material_hunt' };
    const sessions = party.memberIds.map(memberId => World.registeredActorById(memberId)?.session);
    const Awareness = invoke('GameServer/Bot/AI/PartyAwareness');
    const reclaim = ['clan_priority', 'clan_operation_reclaimed', 'player_clan_order_reclaimed'].includes(finishReason);
    const ready = () => Parties.find(partyId)?.status === 'hot'
        && Parties.find(partyId)?.revision === party.revision && sessions.every(s => s?.actor
        && s.hotBackgroundPartyId === partyId && !s.partyCompanion && (finishReason && !reclaim || s.plan === 'hunting'
        && Math.hypot(s.actor.fetchLocX() - sessions[0].actor.fetchLocX(), s.actor.fetchLocY() - sessions[0].actor.fetchLocY()) <= 700
        && !s.actor.state.fetchDead?.() && !s.actor.state.fetchHits?.() && !s.actor.state.fetchCasts?.()
        && !LiveCasts.pending(s.actor, Date.now()) && !s.spotRelocation && !s.pvpDefense && !s.pvpEncounter
        && !s.trade && !s.activeTrade && !s.activeNegotiation && !Awareness.npcThreateningActor(s)));
    if (!ready()) return { ok: false, reason: 'party_member_busy' };
    pending.add(partyId);
    sessions.forEach(s => { s.hotHuntReview = true; invoke('GameServer/Bot/AI/BotPvpTactics').stop(s, s.actor); });
    try {
        await Life.settleWrites(party.memberIds);
        if (!ready()) return { ok: false, reason: 'party_member_changed' };
        const states = members(party);
        if (!states) return { ok: false, reason: 'party_membership_changed' };
        if (!finishReason) {
            const spot = invoke('GameServer/Bot/Population/SpotProfiles').findById(party.spotId);
            const profiles = invoke('GameServer/Bot/AI/BotTargetMatchup').actorProfiles(sessions.map(s => s.actor));
            const npcIds = [...new Set([party.stats.objective.npcId,
                ...(party.stats.agreement?.materialNeeds || []).map(need => need.npcId)].map(Number).filter(Boolean))];
            if (!spot || Material.canHunt(states, spot, profiles, npcIds)) return { ok: false, reason: 'party_hunt_capable' };
        }
        const timestamp = Date.now(), reason = finishReason || 'party_material_route_unavailable';
        const Rule = require('./BackgroundPartyLifecycle');
        const releases = sessions.map(s => {
            const state = states.find(row => row.characterId === id(s));
            const live = Life.partySessionSnapshot(s, state, 'hot', reason);
            if (retained && id(s) !== departure.id) {
                const entry = Life.preparePartyAssignment(live, partyId, state.party.role, retained.leaderId);
                entry.expectedUpdatedAt = state.updatedAt;
                entry.expectedSimulationRevision = Number(state.simulation?.revision || 0);
                return entry;
            }
            const next = Rule.releaseMember(live, timestamp, reason, finishReason ? null : Material.departureRequest(party, live));
            next.spotId = s.currentSpot?.id || next.spotId;
            const review = Life.preparePartyReview(state, next);
            if (review) review.expectedSimulationRevision = Number(state.simulation?.revision || 0);
            return review;
        });
        const roster = Parties.prepareCommit(retained || { ...party, status: 'dissolved', memberIds: [],
            stats: { ...party.stats, hotLifecycle: null, raidAdmission: null, partyBreakReason: reason } });
        if (!roster || releases.some(row => !row)) return { ok: false, reason: 'invalid_party_review' };
        const result = await Database.commitBackgroundPartyMembership({ party: roster.row, members: releases,
            departingId: retained ? departure.id : null,
            review: true, finishReason, expectedPhase: 'hot', expectedPartyRevision: party.revision, canCommitHot: ready,
            event: { characterId: party.leaderId, eventType: 'party', createdAt: timestamp,
                summary: retained ? 'Member left the party' : 'Party disbanded in the field', meta: { partyId, reason } } });
        if (!result.ok) return result;
        Parties.acceptRow(result.partyRow);
        const saved = Life.acceptPartyAssignments(releases, result.lifeRows);
        for (const s of sessions) {
            s.coldLifeState = saved.find(state => state.characterId === id(s));
            if (retained && id(s) !== departure.id) continue;
            s.hotBackgroundPartyId = null;
            delete s.backgroundPartyReturn;
            s.backgroundHuntTarget = null;
            s.backgroundSearchDestination = null;
            s.currentTargetId = undefined;
            s.actor.unselect?.();
            s.lastDecision = { action: 'party_left', reason, at: timestamp };
            require('../AI/DecisionEvents').raiseDecision(s, 'party_left');
            s.raidPreparationComplete = undefined;
            s.hotRaidFailureAt = undefined;
            invoke('GameServer/Bot/BotAI').wakeup(s);
        }
        require('../../World/PartyMembershipPublication')(sessions, invoke);
        if (!retained) invoke('GameServer/Bot/Population/PopulationMetrics').recordPartyDissolution();
        if (reason === 'raid_failed') await invoke('GameServer/Clan/ClanEquipmentService').recordRaidFailure(party);
        return { ok: true, partyId, released: retained ? 1 : sessions.length };
    } catch (error) {
        utils.infoWarn('BotParty', 'unsafe hunt review %s: %s', partyId, error.message);
        return { ok: false, reason: error.message };
    } finally {
        pending.delete(partyId);
        sessions.forEach(s => { delete s.hotHuntReview; World.notifyUserStateChanged(s); });
    }
}

async function activate(partyId) {
    const party = Parties.find(partyId);
    if (party?.status !== 'hot') return { ok: false, reason: 'party_unavailable' };
    const sessions = party.memberIds.map(n => World.registeredActorById(n)?.session);
    if (sessions.some(s => s?.hotBackgroundPartyId !== partyId)) return { ok: false, reason: 'party_starting' };
    return { ok: true, party, sessions, count: sessions.length };
}

function finish(partyId, reason, expectedRevision = null) {
    if (expectedRevision != null && Parties.find(partyId)?.revision !== expectedRevision) {
        return Promise.resolve({ ok: false, reason: 'party_roster_changed' });
    }
    return releaseUnsafeHunt(partyId, reason || 'party_finished');
}

function markedHotStates(party, sessions) {
    const states = sessions.map(session => {
        const current = Life.cachedState(id(session));
        if (!current) return null;
        const actor = session.actor;
        // Only native assessment inputs, no wallet, wish, inventory or full
        // stats serialization. Full lifecycle snapshots belong to its CAS.
        const shots = invoke('GameServer/Inventory/ShotStock').SHOT_IDS;
        const items = (actor.backpack?.fetchItems?.() || []).filter(item => (item.fetchEquipped?.() ?? item.equipped)
            || shots.includes(Number(item.fetchSelfId?.() ?? item.selfId)));
        return { ...current, classId: Number(actor.fetchClassId()), clanId: Number(actor.fetchClanId()), level: Number(actor.fetchLevel()),
            partyId: current.party?.partyId,
            loc: { locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() },
            vitals: { hp: actor.fetchHp(), maxHp: actor.fetchMaxHp(), mp: actor.fetchMp(), maxMp: actor.fetchMaxMp() },
            inventory: Life.inventorySummaryFromItems(items),
            stats: { ...current.stats, coldCombat: invoke('GameServer/Bot/Population/ColdCombatProfile').capture(actor), hennas: session.hennas || [] } };
    });
    return states.every(Boolean) ? states : [];
}

async function openMarkedRaid(party, sessions, timestamp = Date.now()) {
    const Roster = require('../../Clan/ClanRaidRoster');
    if (!Roster.markerFor(party) || Roster.held(party)) return { ok: true, party };
    if (pending.has(party.partyId)) return { ok: false, reason: 'party_transition_pending' };
    pending.add(party.partyId);
    let cancellation = null;
    try {
        const marker = Roster.markerFor(party);
        const spot = invoke('GameServer/RaidBoss/RaidEncounterScope').projectSource(
            invoke('GameServer/RaidBoss/RaidBossSourceCatalog').findById(marker.sourceId));
        const owner = Database.clanRaidOwner(marker);
        const current = await Life.statesByIds(marker.memberIds);
        if (current.length !== marker.memberIds.length || current.some(state => state.phase !== 'hot' || state.partyId !== party.partyId))
            return { ok: false, reason: 'raid_roster_member_changed' };
        const states = markedHotStates(party, sessions);
        const arrived = Roster.exact(sessions.map(id), marker.memberIds)
            && sessions.every(session => World.registeredActorById(id(session))?.session === session
                && session.hotBackgroundPartyId === party.partyId && !session.partyCompanion)
            && require('./PartyHuntingAssembly').gathered(states, spot)
            && states.every(state => !state.stats?.travel);
        // A compact eligibility pass is cheap. The native gear/power assessor
        // runs in the already admitted clan planning worker, once on opening.
        const early = Roster.admission(party, states, spot, { owner, arrived, timestamp, phase: 'hot',
            assessment: { ready: true, eligible: states } });
        if (!early.ok) { cancellation = early.reason; return early; }
        const Planning = require('../../Clan/ClanPlanningCoordinator');
        if (!Planning.enabled()) return { ok: false, reason: 'worker_not_ready' };
        const deadlineAt = Date.now() + 5000;
        const prepared = await Planning.withJob(deadlineAt, async jobKey => Planning.prepareRaids({ jobKey, deadlineAt,
            clan: { id: marker.clanId, level: owner.level, physicalMemberCount: 40, state: { mode: 'autonomous' },
                members: Roster.assessmentMembers(states).map(state => ({ ...state, clanId: marker.clanId })) },
            spots: [spot], prospects: [], previousGoal: { assignedMemberIds: marker.memberIds }, fundRaidSupplies: false,
            coreMemberIds: marker.coreMemberIds, unchargedHelperIds: marker.unchargedHelperIds }));
        const team = prepared.teams?.[spot.id];
        if (!team?.actualReady || !Roster.exact(team.memberIds, marker.memberIds)) return { ok: false, reason: 'raid_roster_composition' };
        const fresh = markedHotStates(party, sessions);
        if (fresh.some(state => Roster.inputFingerprint(state) !== Roster.inputFingerprint(states.find(before => before.characterId === state.characterId))))
            return { ok: false, reason: 'raid_roster_member_changed' };
        const Shots = invoke('GameServer/Inventory/ShotStock');
        if (!team.shotPlans?.length || team.shotPlans.some(plan => {
            const state = fresh.find(member => member.characterId === plan.id);
            const shot = state && Shots.planForState(state);
            return !shot || shot.selfId !== plan.selfId || shot.perAction !== plan.perAction
                || Number(state.inventory?.[plan.selfId]?.amount || 0) + Shots.beginnerAmount(state, shot) < plan.required;
        })) return { ok: false, reason: 'raid_shot_reserve' };
        const freshArrived = sessions.every(session => World.registeredActorById(id(session))?.session === session
            && session.hotBackgroundPartyId === party.partyId && !session.partyCompanion)
            && require('./PartyHuntingAssembly').gathered(fresh, spot)
            && fresh.every(state => !state.stats?.travel);
        const checked = Roster.admission(party, fresh, spot, { owner: Database.clanRaidOwner(marker), arrived: freshArrived, timestamp, phase: 'hot',
            assessment: { ready: true, eligible: fresh } });
        if (!checked.ok) { cancellation = checked.reason; return checked; }
        const next = { ...party, stats: { ...party.stats, raidAdmission: checked.proof } };
        const snapshots = sessions.map(session => Life.partySessionSnapshot(session,
            current.find(state => state.characterId === id(session)), 'hot', 'clan_equipment_goal'));
        return { ok: true, ...(await transition(next, current, snapshots, 'hot', 'clan_equipment_goal')) };
    } catch (error) { return { ok: false, reason: error.message }; }
    finally {
        pending.delete(party.partyId);
        if (['raid_roster_owner_changed', 'raid_roster_source_changed', 'raid_failure_blocked'].includes(cancellation)) {
            await finish(party.partyId, cancellation);
        }
    }
}

function markedAttackInputs(party, sessions, paidActorId = null, paidCost = null) {
    const Roster = require('../../Clan/ClanRaidRoster');
    if (!Roster.admitted(party)) return [];
    const marker = Roster.markerFor(party);
    const spot = invoke('GameServer/RaidBoss/RaidEncounterScope').projectSource(
        invoke('GameServer/RaidBoss/RaidBossSourceCatalog').findById(marker.sourceId));
    const states = markedHotStates(party, sessions);
    const payer = paidCost && states.find(state => state.characterId === paidActorId);
    if (payer) payer.openingPaidCost = paidCost;
    const arrived = Roster.exact(sessions.map(id), marker.memberIds)
        && sessions.every(session => World.registeredActorById(id(session))?.session === session
            && session.hotBackgroundPartyId === party.partyId && !session.partyCompanion)
        && require('./PartyHuntingAssembly').gathered(states, spot)
        && states.every(state => !state.stats?.travel);
    return arrived && states.length === marker.memberIds.length && states.every(state => state.phase === 'hot' && state.partyId === party.partyId
        && state.vitals.hp > 0 && !state.stats?.playerPartyTakeover && !state.stats?.tradeMeeting
        && invoke('GameServer/Bot/AI/RestPolicy').raidReady(state, state.vitals, state.openingPaidCost)
        && Roster.inputFingerprint(state) === party.stats.raidAdmission.members.find(row => row[0] === state.characterId)?.[3]) ? states : [];
}
function markedAttackReady(party, sessions) {
    const Roster = require('../../Clan/ClanRaidRoster');
    return !Roster.markerFor(party) || Roster.held(party) || markedAttackInputs(party, sessions).length === Roster.markerFor(party).memberIds.length;
}
function openMarkedRaidAtImpact(party, session, actor, target, boss, nativeImpact, paidCost = null) {
    const Roster = require('../../Clan/ClanRaidRoster');
    if (!Roster.isNativeImpact(nativeImpact) || pending.has(party.partyId) || party.status !== 'hot' || actor !== session.actor
        || !Roster.markerFor(party).memberIds.includes(id(session))) return false;
    const sessions = party.memberIds.map(memberId => World.registeredActorById(memberId)?.session).filter(Boolean);
    const members = markedAttackInputs(party, sessions, id(session), paidCost);
    if (members.length !== Roster.markerFor(party).memberIds.length) return false;
    const result = Database.openClanRaidPartyAtImpact({ partyId: party.partyId, expectedPartyRevision: party.revision,
        attackerId: id(session), targetId: Number(target.fetchId()), bossId: Number(boss.fetchId()),
        raidInstanceId: invoke('GameServer/RaidBoss/RaidEncounterScope').instanceId(boss), members, nativeImpact });
    if (!result.ok) return false;
    Parties.acceptRow(result.party);
    return true;
}
async function confirmMarkedRaidStart(party) {
    const Roster = require('../../Clan/ClanRaidRoster');
    // Compatibility reader: opening is now committed at the executor impact,
    // before the hit, rather than promoted asynchronously on a later AI tick.
    return Roster.nativeHotStarted(party);
}

module.exports = {
    pauseForPlayerInvite: pauseRaidWorld,
    snapshotForConstPause(party, session) {
        const snapshot = captureHotRaidHp(party);
        pauseRaidWorld(snapshot, session);
        return snapshot;
    },
    abandonRaid: (session, reason, timestamp) => failRaidOnDeath(session, timestamp, { reason }),
    openMarkedRaid,
    openMarkedRaidAtImpact,
    markedAttackReady,
    confirmMarkedRaidStart,
    RAID_FAILURE_RETREAT_MS,
    activate,
    finish,
    releaseMember(party, id, reason, retained) {
        return releaseUnsafeHunt(party.partyId, reason, { id, revision: party.revision, retained });
    },
    releaseUnsafeHunt,
    pending,
    members,
    criticalRaidCasualty,
    raidDeathDisposition,
    failRaidOnDeath,
    raidFailureReady
};
