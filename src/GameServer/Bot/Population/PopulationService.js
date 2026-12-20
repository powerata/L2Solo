const FailureLog = require('../../../FailureLog');
const PartyMarketBreak = require('./PartyMarketBreak');
const Situations = require('../Situations');
const { PartyAdmission, limit: partyLimit, priority: admissionPriority } = require('./PartyAdmission');
// A roster the party bound refuses is counted (situations party:cap:hit): a reservation, a
// competition pair, a formation group once per revision (PartyAssemblyEvents.waitSlot).
const partyAdmission = new PartyAdmission({ onCap: () => Situations.note('party:cap:hit') });
const Config  = invoke('GameServer/Bot/Population/PopulationConfig');
const Metrics = invoke('GameServer/Bot/Population/PopulationMetrics');
const Database = invoke('Database');
const Status  = invoke('GameServer/Bot/Population/PopulationStatus');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const LifeEvents = invoke('GameServer/Bot/Population/BotLifeEvents');
const SpotProfiles = invoke('GameServer/Bot/Population/SpotProfiles');
const SpotService = invoke('GameServer/Bot/AI/SpotService');
const BackgroundPartyState = invoke('GameServer/Bot/Population/BackgroundPartyState');
const HotActivation = invoke('GameServer/Bot/Population/HotActivation');
const ColdMarketService = invoke('GameServer/Bot/Economy/ColdMarketService');
const BotAfkMarketService = invoke('GameServer/Bot/Economy/BotAfkMarketService');
const PersistentStateRetention = invoke('GameServer/Bot/Population/PersistentStateRetention');
const PartyComposition = invoke('GameServer/Bot/Population/BackgroundPartyComposition');
const GearAcquisitionPlanner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const BotPersona = invoke('GameServer/Bot/AI/BotPersona');
const PersonaPartyPolicy = invoke('GameServer/Bot/Population/PersonaPartyPolicy');
const PlayerActivitySignal = invoke('GameServer/Bot/Population/PlayerActivitySignal');
const ActorQueries = require('../../World/ActorSpatialQueries');
const EconomyCoordinator = invoke('GameServer/Bot/Population/EconomyCoordinator');
const BackgroundWorkGovernor = invoke('GameServer/Bot/Population/BackgroundWorkGovernor');
const BackgroundJobRegistry = invoke('GameServer/Bot/Population/BackgroundJobRegistry');
const Diagnostics = invoke('GameServer/Bot/Economy/EconomyDiagnostics');
const STATE_RETENTION_KEY = Symbol('state-retention');
// The WAL truncate is one pause of main: with a player online it runs only when
// its estimate fits one turn (the 50 ms turn target), however much of the
// governor's per-second player budget is left.
const WAL_TRUNCATE_PLAYER_TURN_MS = 50;
// The WAL truncate's budget before one was measured: under that turn, so the
// first truncate (and its measurement) can happen in play.
const WAL_TRUNCATE_FIRST_ESTIMATE_MS = 40;
// A player stays online for hours: a truncate estimated over the player turn
// is tried again once per this period (its new measurement replaces the
// estimate), and past this WAL size it runs anyway (one bounded pause is
// better than an unbounded file). The size, not the period, bounds the file:
// at ~55 MB/min (hot run, 1731 bots) 10 min is ~550 MB, the ceiling holds it
// at 512 MB whatever the write rate, about one ~80 ms pause per 9 min there.
const WAL_TRUNCATE_ESTIMATE_RETRY_MS = 10 * 60 * 1000;
const WAL_TRUNCATE_FORCE_WAL_BYTES = 512 * 1024 * 1024;
const PartyRequestPlanner = invoke('GameServer/Bot/Population/PartyRequestPlanner');
const PartyGoalCalculation = invoke('GameServer/Bot/Population/PartyGoalCalculation');
const PartyGoalPolicy = invoke('GameServer/Bot/Population/PartyGoalPolicy');
const CraftMaterialParty = invoke('GameServer/Bot/Population/CraftMaterialParty');
const PartyAgreement = invoke('GameServer/Bot/Population/PartyAgreement');
const ClanPartyCapacity = invoke('GameServer/Bot/Population/ClanPartyCapacity');
const ClanEquipmentPartyPolicy = invoke('GameServer/Bot/Population/ClanEquipmentPartyPolicy');
const ClanSimulationConfig = invoke('GameServer/Clan/ClanSimulationConfig');
const ClanSimulationService = invoke('GameServer/Clan/ClanSimulationService');
const ClanActionService = invoke('GameServer/Clan/ClanActionService');

const { partyObjectiveForState } = PartyRequestPlanner;

const ClanRaidRoster = require('../../Clan/ClanRaidRoster');
const partyFailureLogAt = new Map();
// helpClanParty: a busy main tried no clan plea (no event ends that: a timed retry).
const BUSY_HELP = Symbol('busy_help');

// A party step's refusal (step: 'activation', 'goal' for the worker's party
// goal query), one line per party, step and reason in 30 s: the live read
// with diagnostics off.
function logPartyFailure(partyId, step, result, timestamp = Date.now()) {
    if (!partyId || result?.ok !== false) return;
    const reason = String(result.reason || 'unknown');
    const detail = String(result.detail || '');
    const key = `${partyId}:${step}:${reason}:${detail}`;
    if (timestamp - Number(partyFailureLogAt.get(key) || 0) < 30000) return;
    // Lapsed keys go once the map grows (a forming roster's id is its member set).
    if (partyFailureLogAt.size >= 256) for (const [old, loggedAt] of partyFailureLogAt) if (timestamp - loggedAt >= 30000) partyFailureLogAt.delete(old);
    partyFailureLogAt.set(key, timestamp);
    utils.infoWarn('BotPopulation', 'party %s deferred %s reason=%s%s',
        step, partyId, reason, detail ? ` detail=${detail}` : '');
}

// A player's scan made these bots bodies; each one placed already inside that player's view
// counts once (lateInViewActivations; `kind` 'walker': a walker on its road, also counted apart):
// the activation ring's lead past the view did not hold. Called only for a settled player
// (activationSettled): right after an arrival or a budget cut bodies land in the view by nature
// and say nothing of the lead.
function groupBySpot(states, options = {}) {
    const grouped = new Map();
    states.forEach((state) => {
        const planSpotId = !SpotProfiles.isProtectedStarterCohort(state)
            && state.stats?.equipmentPlan?.status === 'active'
            ? state.stats.equipmentPlan.next?.spotId
            : null;
        const spotId = planSpotId || state.spotId;
        if (!spotId) return;
        if (!grouped.has(spotId)) grouped.set(spotId, []);
        grouped.get(spotId).push(state);
    });

    const activePartiesBySpot = options.activePartiesBySpot || new Map();
    return Array.from(grouped.entries())
        .map(([spotId, group]) => ({
            spotId,
            states: group.sort((a, b) => Number(a.level || 1) - Number(b.level || 1)),
            partyWaiters: group.filter((state) => state.activity === 'party_wait'
                || state.stats?.partyRequest?.status === 'open').length,
            oldestPartyWaitAt: Math.min(...group
                .filter((state) => state.activity === 'party_wait'
                    || state.stats?.partyRequest?.status === 'open')
                .map((state) => Number(state.stats?.partyRequest?.requestedAt
                    || state.timing?.activityStartedAt
                    || state.updatedAt
                    || Date.now())))
        }))
        .sort((a, b) => {
            if (options.prioritizePartyWait) {
                const aDeficit = a.partyWaiters / (1 + Number(activePartiesBySpot.get(a.spotId) || 0));
                const bDeficit = b.partyWaiters / (1 + Number(activePartiesBySpot.get(b.spotId) || 0));
                if (aDeficit !== bDeficit) return bDeficit - aDeficit;
                if (a.oldestPartyWaitAt !== b.oldestPartyWaitAt) return a.oldestPartyWaitAt - b.oldestPartyWaitAt;
            }
            const aGroup = a.states;
            const bGroup = b.states;
            const aPlanned = aGroup.filter((state) => state.stats?.equipmentPlan?.status === 'active').length;
            const bPlanned = bGroup.filter((state) => state.stats?.equipmentPlan?.status === 'active').length;
            return bPlanned - aPlanned || bGroup.length - aGroup.length;
        })
        .map((group) => group.states);
}

function leaderIdForMembers(party, members = []) {
    const memberIds = new Set((members || [])
        .map((member) => Number(member?.characterId))
        .filter(Boolean));
    const currentLeaderId = Number(party?.leaderId || 0);
    if (memberIds.has(currentLeaderId)) return currentLeaderId;
    const selectedLeader = PartyComposition.chooseLeader(members);
    return Number(selectedLeader?.characterId || members[0]?.characterId || currentLeaderId || 0);
}

function partyCapacityLimit() {
    return partyLimit(Config);
}

function occupiedPartySlots() {
    return Math.max(0, Number(BackgroundPartyState.counts().active || 0)) + partyAdmission.pending;
}


function partyObjectivesShareRoute(left, right) {
    const leftClanGoal = String(left?.clanGoalKey || '');
    const rightClanGoal = String(right?.clanGoalKey || '');
    if (leftClanGoal || rightClanGoal) {
        return Boolean(leftClanGoal && leftClanGoal === rightClanGoal);
    }
    return Boolean(left && right
        && String(left.spotId || '') === String(right.spotId || '')
        && Number(left.npcId || 0) > 0
        && Number(left.npcId || 0) === Number(right.npcId || 0));
}


function partyObjectiveGroupingKey(objective) {
    if (CraftMaterialParty.isObjective(objective)) return `craft-material:${objective.spotId}`;
    const clanGoalKey = String(objective?.clanGoalKey || '');
    return clanGoalKey ? `clan-goal:${clanGoalKey}` : objective?.objectiveKey;
}

// objective: the state's partyObjectiveForState when the caller already has it.
function partyObjectiveKeyForState(state, objective = partyObjectiveForState(state)) {
    return partyObjectiveGroupingKey(objective)
        || `spot:${state?.spotId || 'unknown'}`;
}

function partyObjectiveSpotForState(state, objective = partyObjectiveForState(state)) {
    return PartyRequestPlanner.objectiveSpot(state, objective);
}

// Spot id -> active background parties there, as a Map-like get(). Counted on
// the first read only: a group sort reads it when two groups tie before it,
// and an event assembly usually has one group (no scan of all parties).
function activePartiesBySpotOnRead() {
    let counts = null;
    return {
        get(spotId) {
            if (!counts) {
                counts = new Map();
                for (const party of BackgroundPartyState.admitted()) {
                    const id = String(party.spotId || '');
                    if (id) counts.set(id, Number(counts.get(id) || 0) + 1);
                }
                Config.developerDiagnostics && Diagnostics.count('party_assembly', 'spot_counts', 'built');
            }
            return counts.get(spotId);
        }
    };
}

// One assembly pass reads each candidate's objective once (it was read up to
// ten times per candidate, also inside sort comparators).
function partyObjectiveMemo() {
    const objectives = new Map();
    return state => {
        if (!objectives.has(state)) objectives.set(state, partyObjectiveForState(state));
        return objectives.get(state);
    };
}

function dissolveBackgroundParty(party, reason, memberCount = 0) {
    if (party.status === 'hot') {
        return require('./HotPartyLifecycle').finish(party.partyId, reason)
            .then(result => ({ ok: false, reason, party, cleared: result.released || 0 }));
    }
    return BackgroundPartyState.setStatus(party.partyId, 'dissolved', reason)
        .then(() => LifeState.releaseDissolvedPartyMembers(party.partyId, reason))
        .then((cleared) => {
            Config.developerDiagnostics && Metrics.recordPartyDissolution();
            Config.developerDiagnostics && console.info(
                'BotPopulation :: dissolved background party %s reason=%s members=%d cleared=%d',
                party.partyId,
                reason,
                memberCount,
                cleared
            );
            return { ok: false, reason, party, cleared };
        });
}

function partyLimitsForObjective(objective = null) {
    return PartyRequestPlanner.limitsForObjective(objective);
}

function requiresClanEquipmentParty(state) {
    const objective = partyObjectiveForState(state);
    return objective?.status === 'open'
        && objective?.priority === 'required'
        && objective?.clanOperation === 'equipment'
        && Number(objective?.clanId || 0) > 0;
}

// A funded weapon or armour bridge a near bot would leave a party to buy (PartyStay.joins):
// the worker's read, on the worker's NPC offers and board (npcPlanningLookup) and main's escrow.
const bridgeReason = state => GearAcquisitionPlanner.equipmentBridgeReason(state, {
    ...EconomyCoordinator.npcPlanningLookup().plannerOptions, buyOrderEscrow: BotAfkMarketService.buyOrderEscrow(state.characterId) });

async function jointPartyGoals(party, members, timestamp, options = {}) {
    const Policy = invoke('GameServer/Bot/Population/PartyGoalPolicy');
    if (party.stats?.objective?.opportunisticRaid === true) return Policy.pending(party, members);
    if (!EconomyCoordinator.ready) return null;
    const result = await EconomyCoordinator.requestPartyGoals(party, members, { timestamp,
        onWorkerWait: ms => { options.workerWaitMs = Number(options.workerWaitMs || 0) + ms; } });
    // Two other parties hold the worker's goal slots: keep the current
    // objective now; the next party resolve reviews the goals again.
    if (result.reason === 'party_goal_busy' && !party.stats?.forming) return Policy.pending(party, members);
    // A member mid native step (party_goal_member_busy) is a designed race,
    // not a failure: no log; the next party resolve asks again.
    if (result.reason !== 'party_goal_member_busy') logPartyFailure(party.partyId, 'goal', result);
    return result.ok && PartyGoalCalculation.matches(members, result.sources) ? result.joint : null;
}
function hydratePartyCandidates(candidates = []) {
    const selected = (candidates || []).filter((state) => Number(state?.characterId || 0) > 0
        && invoke('GameServer/AfkTrade/TradeMeetingService').canJoinParty(state.characterId, state));
    if (!selected.length || !Database.isReady() || typeof LifeState.statesByIds !== 'function') {
        return Promise.resolve(selected);
    }
    const projectionById = new Map(selected.map((state) => [Number(state.characterId), state]));
    return LifeState.statesByIds(Array.from(projectionById.keys()), {
        unassigned: true, excludeReserved: true
    }).then((states) => {
        const hydratedById = new Map((states || []).map((state) => [Number(state.characterId), state]));
        return selected.map((projection) => {
            const hydrated = hydratedById.get(Number(projection.characterId));
            if (!hydrated) return null;
            const projectedAt = Number(projection.updatedAt || 0);
            if (projectedAt > 0 && Number(hydrated.updatedAt || 0) !== projectedAt) return null;
            const projectedRevision = Number(projection.simulation?.revision);
            if (Number.isFinite(projectedRevision)
                && Number(hydrated.simulation?.revision || 0) !== projectedRevision) return null;
            return hydrated;
        }).filter(Boolean);
    });
}

// Writes recruits into a party: the leader elected over the whole roster, the
// recruit check's answer (joint: member goals, progress reviews; null for a clan
// or raid objective, which joins without one), the pending join cleared, one
// fenced transaction with every member (commitPartyMembership). The updated
// party, or null when the fence refused it.
function joinPartyRecruits(party, members, recruits, joint) {
    const allMembers = [...members, ...recruits];
    const electedLeaderId = leaderIdForMembers(party, members) || Number(recruits[0]?.characterId || 0);
    const finalLeaderId = leaderIdForMembers({ ...party, leaderId: electedLeaderId }, allMembers);
    const objective = party.stats?.objective || null;
    const agreement = joint ? joint.agreement
        : CraftMaterialParty.isObjective(objective) ? CraftMaterialParty.agreement(allMembers, objective, party.stats.agreement)
            : party.stats?.agreement;
    const stats = {
        ...(party.stats || {}),
        memberGoals: joint?.memberGoals || allMembers.map(PartyGoalPolicy.declaration),
        agreement: agreement ? { ...agreement, memberIds: allMembers.map(member => member.characterId) } : null
    };
    delete stats.pendingRecruits;
    const nextParty = {
        ...party,
        leaderId: finalLeaderId,
        memberIds: allMembers.map((member) => member.characterId),
        roleCoverage: PartyComposition.roleCoverage(allMembers),
        stats
    };
    const recruitEvent = {
        characterId: finalLeaderId,
        eventType: 'party_recruit',
        summary: `${members[0].name} recruited ${recruits.map((recruit) => recruit.name).join(', ')} near ${party.spotId}`,
        meta: {
            partyId: party.partyId,
            recruitIds: recruits.map((recruit) => recruit.characterId),
            spotId: party.spotId
        },
        weight: 1,
        createdAt: Date.now()
    };
    // Validate and persist the complete resulting membership in one
    // transaction, including retained members, with the recruit event. This
    // makes recruitment resilient to a simultaneous party release.
    return commitPartyMembership(nextParty, allMembers, recruitEvent, { expectedPartyRevision: party.revision })
        .then(({ party: updatedParty, failed }) => {
            if (!updatedParty || failed.length) return null;
            Config.developerDiagnostics && Metrics.recordPartyRecruit(recruits.length);
            Config.developerDiagnostics && console.info('BotPopulation :: recruited %d bot(s) into %s near %s', recruits.length, party.partyId, party.spotId || 'none');
            return updatedParty;
        });
}

// Developer diagnostics: a healer or buffer without solo ground
// (PartyRequestPlanner.seeksParty) that a committed membership puts in a party.
function countSeekersFound(members) {
    const found = Config.developerDiagnostics ? members.filter(PartyRequestPlanner.seeksParty).length : 0;
    if (found) Diagnostics.count('party_seek', PartyRequestPlanner.NO_SOLO_GROUND, 'found_party', found);
}

function liveParticipant(id, partyId = null) {
    const session = invoke('GameServer/World/World').registeredActorById(Number(id))?.session;
    if (!session?.actor?.fetchIsOnline() || session.actor.isDead() || session.partyCompanion
        || session.followPlayerSession || session.hotCompetitionCommit || session.clanCommandParty
        || session.activeTrade || session.trade || session.supplyErrandPhase || session.characterLeaving
        || session.hotBackgroundPartyId && session.hotBackgroundPartyId !== partyId) return null;
    return session;
}

function commitPartyMembership(party, members = [], event = null, options = {}) {
    const selected = (members || []).filter(Boolean);
    if (!party || !selected.length) return Promise.resolve({ party: null, assigned: [], failed: selected });
    if (selected.some(member => {
        const held = require('./RaidSupplyPolicy').occupation(LifeState.cachedState(member.characterId) || member);
        return held && held.id !== party.stats?.objective?.preparationId;
    })) return Promise.resolve({ party: null, assigned: [], failed: selected, reason: 'raid_supply_reserved' });
    if (selected.some(member => !member.party?.partyId && !member.partyId
        && !invoke('GameServer/AfkTrade/TradeMeetingService').canJoinParty(member.characterId, member, undefined, party.partyId))) {
        return Promise.resolve({ party: null, assigned: [], failed: selected, reason: 'party_trade_busy' });
    }
    if (ClanEquipmentPartyPolicy.needsReview(party, selected)) {
        return Promise.resolve({ party: null, assigned: [], failed: selected, reason: 'clan_party_unsafe' });
    }

    // One SQLite queue item and one bounded transaction: party and members
    // commit together or not at all.
    const sessions = selected.map(member => liveParticipant(member.characterId, party.partyId));
    const canCommitHot = () => sessions.every((s, i) => s && s === liveParticipant(selected[i].characterId, party.partyId));
    if (!canCommitHot()) return Promise.resolve({ party: null, assigned: [], failed: selected, reason: 'members_changed' });
    const preparedParty = BackgroundPartyState.prepareCommit({ ...party, status: 'hot',
        stats: { ...party.stats, hotLifecycle: party.stats?.hotLifecycle || { startedAt: Date.now(), reason: 'assembly' } } });
    if (!preparedParty) return Promise.resolve({ party: null, assigned: [], failed: selected });
    const preparedMembers = selected.map((member) => {
        const prepared = LifeState.preparePartyAssignment(
            { ...member, activity: 'grouped' },
            preparedParty.snapshot.partyId,
            PartyComposition.roleForState(member),
            preparedParty.snapshot.leaderId
        );
        return prepared && { ...prepared, expectedSimulationRevision: Number(member.simulation?.revision || 0) };
    }).filter(Boolean);
    if (preparedMembers.length !== selected.length) {
        return Promise.resolve({ party: null, assigned: [], failed: selected });
    }

    return Database.commitBackgroundPartyMembership({
        party: preparedParty.row,
        members: preparedMembers,
        expectedPhase: 'hot', canCommitHot,
        event,
        expectedPartyRevision: options.expectedPartyRevision ?? null
    }).then((result) => {
        if (!result?.ok) return { party: null, assigned: [], failed: selected, reason: result?.reason || 'commit_failed' };
        const committedParty = BackgroundPartyState.acceptRow(result.partyRow);
        const assigned = LifeState.acceptPartyAssignments(preparedMembers, result.lifeRows);
        for (const session of sessions) {
            session.coldLifeState = assigned.find(member => member.characterId === session.actor.fetchId());
            if (session.hotBackgroundPartyId !== committedParty.partyId && committedParty.spotId && !committedParty.stats?.warOperation) {
                session.backgroundPartyReturn = { partyId: committedParty.partyId, spotId: committedParty.spotId };
            }
            session.hotBackgroundPartyId = committedParty.partyId;
            session.plan = 'hunting';
            invoke('GameServer/Bot/BotAI').wakeup(session);
        }
        require('../../World/PartyMembershipPublication')(sessions, invoke);
        assigned.forEach(() => Config.developerDiagnostics && Metrics.recordDbFlush());
        countSeekersFound(selected);
        invoke('GameServer/Bot/AI/BotClanChat').onClanTask?.(committedParty, assigned);
        return { party: committedParty, assigned, failed: [] };
    }).catch((error) => {
        if (error?.code !== 'BOT_PARTY_MEMBERSHIP_CONFLICT') {
            utils.infoWarn('BotPopulation', 'atomic party membership commit failed for %s: %s', party.partyId, error.message);
        }
        return { party: null, assigned: [], failed: selected, reason: error?.code || 'commit_failed' };
    });
}

async function releaseOrdinaryPartyMember(state, reason) {
    state = LifeState.cachedState(state.characterId) || state;
    const partyId = state.party?.partyId;
    if (!partyId) return state;
    const previous = BackgroundPartyState.find(partyId);
    if (!previous || previous.status !== 'hot' || previous.stats?.objective?.clanGoalKey) return null;
    if (reason === 'siege_supply' && previous.stats?.objective?.sourceKind === 'raid') return null;
    if (previous.stats?.warOperation || previous.stats?.raidAdmission) return null;
    const remaining = previous.memberIds.filter(id => id !== state.characterId).map(id => LifeState.cachedState(id));
    if (remaining.some(s => s?.party?.partyId !== partyId)) return null;
    const retained = remaining.length >= Config.partyMinSize ? partyWithRoster(previous, remaining) : null;
    const result = await require('./HotPartyLifecycle').releaseMember(previous, state.characterId, reason, retained);
    return result.ok ? LifeState.cachedState(state.characterId) : null;
}

const releaseForClanHelp = state => releaseOrdinaryPartyMember(state, 'clan_rescue');

// options (forming's): every roster dropped here says why, none silently: onRefused
// (forming's no: the roster cannot stand, its requests close), onDeferred (the verdict
// not given: its members' next rows ask again), onNoSlot (no party slot: a party's end
// asks again), onCommitRefused (a member's row moved or the commit failed).
async function createAndCommitBackgroundParty(members = [], objectiveOverride = null, options = {}) {
    const objective = objectiveOverride || members.map(partyObjectiveForState).find(ClanPartyCapacity.required);
    const refused = async () => { await options.onRefused?.(); return null; };
    if (objective?.fullRoster) {
        members = ClanRaidRoster.selectMembers(members, objective, partyLimitsForObjective(objective));
        if (members.length !== objective.fullRoster.memberIds.length) return refused();
    }
    if (ClanEquipmentPartyPolicy.applies(objective)) {
        members = members.filter(member => ClanEquipmentPartyPolicy.allowed(member, objective));
        if (members.length < partyLimitsForObjective(objective).minSize) return refused();
    }
    let release = partyAdmission.reserve(BackgroundPartyState.admitted(), Config);
    if (!release && ClanPartyCapacity.required(objective) && partyAdmission.canReclaim(BackgroundPartyState.admitted(), Config)) {
        const limits = partyLimitsForObjective(objective);
        if (ClanRaidRoster.selectMembers(members, objective, limits).length < limits.minSize) return refused();
        const reclaimed = await ClanPartyCapacity.reclaim(objective, {
            parties: BackgroundPartyState, life: LifeState, database: Database, metrics: Metrics
        });
        if (reclaimed) release = partyAdmission.reserve(BackgroundPartyState.admitted(), Config);
    }
    if (!release) { options.onNoSlot?.(); return null; }
    try { return await createBackgroundParty(members, objectiveOverride, options); }
    finally { release(); }
}

// The forming verdict of a roster (PartyGoalPolicy.formingVerdict) before main builds the party,
// asked like its goals (jointPartyGoals: main for an all-near roster, the worker otherwise). A busy
// or failed worker defers the roster to the next assembly: no main thought and no build for a far
// roster. The roster's id is its member set, so a refusal repeated per attempt logs once (logPartyFailure).
// Asked once per group event: a refused roster's requests close until their bots' next build.
async function formingVerdict(members, requested, options) {
    const memberIds = members.map(member => Number(member.characterId));
    const timestamp = Date.now();
    if (Config.developerDiagnostics) Diagnostics.count('party_forming', 'judged', requested ? 'requested' : 'open');
    const verdict = await jointPartyGoals({ partyId: `forming_${[...memberIds].sort((a, b) => a - b).join('_')}`,
        leaderId: memberIds[0], memberIds, stats: { forming: { requested: requested || null } } }, members, timestamp, options);
    return Array.isArray(verdict?.formingAccepted) ? verdict : null;
}

async function createBackgroundParty(members = [], objectiveOverride = null, options = {}) {
    const requested = objectiveOverride || members.map(partyObjectiveForState).find(objective => objective?.priority === 'required');
    if (members.length < Config.partyMinSize) return null;
    if (!PartyGoalPolicy.verdictFree(requested)) {
        // Judged where the party will hunt: its required objective, else the spot its members'
        // objective names (a preferred request's), never where its first member stands now.
        const ground = requested ? null : members.map(partyObjectiveForState).find(objective => objective?.spotId);
        const verdict = await formingVerdict(members, requested || (ground ? { spotId: ground.spotId } : null), options);
        const accepted = new Set(verdict?.formingAccepted || []);
        members = members.filter(member => accepted.has(Number(member.characterId)));
        // Forming's no (a verdict) closes the roster's requests; a busy or failed worker's none asks again.
        if (members.length < Config.partyMinSize) {
            if (verdict) await options.onRefused?.(); else options.onDeferred?.();
            return null;
        }
    }
    const marked = requested?.fullRoster;
    const leader = PartyComposition.chooseLeader(marked
        ? members.filter(member => require('../../Clan/ClanRaidExpedition').coreIds(marked).includes(member.characterId)) : members);
    if (!leader) { await options.onRefused?.(); return null; }
    const objectiveMember = members.find((member) => (
        member.stats?.partyRequest?.status === 'open'
        && member.stats?.partyRequest?.priority === 'required'
    )) || members.find((member) => partyObjectiveForState(member)) || leader;
    const objective = objectiveOverride || partyObjectiveForState(objectiveMember);
    if (objective?.preparationId) members = members.map(s => s.stats?.raidSupplyPreparation?.id === objective.preparationId
        ? { ...s, stats: { ...s.stats, raidSupplyPreparation: null } } : s);
    const timestamp = Date.now();
    const partyId = `bgp_${timestamp.toString(36)}_${leader.characterId}`;
    const coverage = PartyComposition.roleCoverage(members);
    const party = {
        partyId,
        leaderId: leader.characterId,
        memberIds: members.map((state) => state.characterId),
        // Its objective's ground, else where its leader stands: the party's first step
        // decides its spot (no answer held: party_spot reads woken).
        spotId: objective?.spotId || leader.spotId,
        startedAt: timestamp,
        status: 'hot',
        cohesion: 0.55 + Math.random() * 0.25,
        risk: 0.18 + Math.random() * 0.22,
        roleCoverage: coverage,
        stats: {
            formedAt: timestamp,
            objective: objective || null,
            acquisitionGoal: objective?.clanOperation !== 'farm' && objective?.reason !== 'clan_help' && objectiveMember.stats?.equipmentPlan?.status === 'active'
                ? objectiveMember.stats.equipmentPlan
                : null
        }
    };
    if (CraftMaterialParty.isObjective(objective)) party.stats.agreement = PartyAgreement
        .propose(leader, members, objective, { persona: BotPersona.of(leader) });
    const joint = await jointPartyGoals(party, members, timestamp, options);
    if (!joint) { options.onDeferred?.(); return null; }
    party.stats = { ...party.stats, ...joint,
        agreement: PartyAgreement.propose(leader, members, objective,
            { persona: BotPersona.of(leader), rng: invoke('GameServer/Bot/AI/TendencyRoll').seeded(`agreement:${partyId}`) }) };
    const partyEvent = {
        characterId: leader.characterId,
        eventType: 'party',
        summary: PartyAgreement.formationText(leader.name, party.spotId, party.stats.objective, party.stats.agreement),
        meta: {
            partyId,
            spotId: party.spotId,
            memberIds: party.memberIds
        },
        weight: 2,
        createdAt: timestamp
    };

    // The formation event commits in the same transaction as the party.
    return commitPartyMembership(party, members, partyEvent).then(({ party: savedParty, assigned, failed }) => {
        if (!savedParty || failed.length || assigned.length !== members.length) {
            options.onCommitRefused?.();
            return savedParty
                ? dissolveBackgroundParty(savedParty, 'party_assignment_failed', assigned.length).then(() => null)
                : null;
        }
        Config.developerDiagnostics && Metrics.recordPartyFormation();
        Config.developerDiagnostics && console.info(
            'BotPopulation :: formed background party %s spot=%s members=%d leader=%s',
            savedParty.partyId,
            savedParty.spotId || 'none',
            savedParty.memberIds.length,
            leader.name
        );
        return savedParty;
    });
}

// The party row with the members it keeps: the one roster of every path that
// drops a member or repairs the list. Each path keeps its own save: a clan
// release or a repair commits row and members in one transaction; the others
// write the members first.
function partyWithRoster(party, retained, stats = {}) {
    return { ...party, leaderId: leaderIdForMembers(party, retained),
        memberIds: retained.map(member => Number(member.characterId)),
        roleCoverage: PartyComposition.roleCoverage(retained),
        stats: { ...party.stats, ...stats } };
}

const PopulationService = {
    groupBySpot,
    initialized: false,
    started: false,
    lifeReadyPromise: null,
    summaryTimer: null,
    initialSummaryTimer: null,
    schedulerTimer: null,
    backgroundJobRegistry: null,
    partyAssemblyEvents: null,
    nextStateRetentionAt: 0,
    stateRetentionPassRows: 0,
    walResetUnsubscribe: null,
    walResetRunning: false,
    walResetEstimateRetryAt: 0,
    // The last completed truncate's hold on main's DB queue (ms, 0 = none yet).
    walTruncateEstimateMs: 0,
    nextWalResetAt: 0,
    resolving: false,
    stateRetentionRunning: false,
    partyFormationRunning: false,
    partyFormationPending: false,
    clanActionRunning: false,
    clanFounderRunning: false,
    nextClanActionAt: 0,
    nextClanFounderAt: 0,

    init() {
        if (Config.enabled === false) return;
        if (this.initialized) return this.lifeReadyPromise;

        Metrics.init();
        Metrics.startEventLoopMonitor();
        invoke('GameServer/Bot/Economy/CraftWorkshopService').init();
        this.lifeReadyPromise = Promise.resolve(LifeState.init()).then(async result => {
            await invoke('GameServer/Bot/Economy/PersonalWarehouseIndex').init();
            await invoke('GameServer/Clan/ClanGoalService').clanProjection();
            return result;
        });
        Promise.resolve(this.lifeReadyPromise).then(() => ClanActionService.startEvents(() => { this.nextClanActionAt = 0; }))
            .catch(error => utils.infoWarn('ClanReview', 'startup: %s', error.message));
        LifeEvents.init();
        BackgroundPartyState.init();
        this.initialized = true;
        utils.infoSuccess('BotPopulation', 'population service initialized');
        return this.lifeReadyPromise;
    },

    start() {
        if (this.started || Config.enabled === false) return;
        if (!this.initialized) this.init();

        this.started = true;
        Promise.resolve(this.lifeReadyPromise).then(() => ClanActionService.startEvents(() => { this.nextClanActionAt = 0; }))
            .catch(error => utils.infoWarn('ClanReview', 'startup: %s', error.message));
        // The summary timers run without diagnostics too: the overdue line
        // (logSummary) is the signal that a bot stopped stepping.
        this.initialSummaryTimer = setTimeout(() => {
            this.logSummary('start');
            this.initialSummaryTimer = null;
        }, 5000);

        if (typeof this.initialSummaryTimer?.unref === 'function') {
            this.initialSummaryTimer.unref();
        }

        this.summaryTimer = setInterval(() => {
            this.logSummary('summary');
        }, Config.summaryIntervalMs);

        if (typeof this.summaryTimer?.unref === 'function') {
            this.summaryTimer.unref();
        }


        this.refreshSchedulerTelemetry();
        this.schedulerTimer = setInterval(() => this.refreshSchedulerTelemetry(), Config.schedulerIntervalMs);
        this.schedulerTimer.unref?.();
        EconomyCoordinator.start(this);
        this.startBackgroundJobRegistry();
        this.startPartyAssemblyEvents();
        Promise.resolve(this.lifeReadyPromise).then(() => {
            if (this.started) require('./GrandBossRaidLifecycle').start();
        }).catch(error => utils.infoWarn('GrandBoss', 'startup: %s', error.message));
        Promise.resolve(this.lifeReadyPromise).then(() => this.startOpportunisticRaids())
            .catch(error => utils.infoWarn('BotRaid', 'startup failed: %s', error.message));
        Promise.resolve(this.lifeReadyPromise).then(() => this.startClanWars())
            .catch(error => utils.infoWarn('ClanWar', 'startup failed: %s', error.message));

        if (Config.stateRetentionEnabled !== false) {
            this.nextStateRetentionAt = Date.now() + Math.max(1000, Number(Config.stateRetentionStartDelayMs) || 90000);
            this.armBackgroundAlarm(STATE_RETENTION_KEY, 'state_retention',
                Math.max(250, Number(Config.stateRetentionIntervalMs) || 1000),
                () => this.nextStateRetentionAt, timestamp => this.runStateRetention(timestamp));
        }

        this.armWalReset();

        this.populationLoader = require('./PopulationLoader').start(this.lifeReadyPromise);

    },

    stop() {
        require('./GrandBossRaidLifecycle').stop();
        this.opportunisticRaids?.stop();
        const warStop = this.clanWars?.stop();
        this.clanWars = null;
        this.opportunisticRaids = null;
        ClanActionService.stopEvents();
        this.stopPartyAssemblyEvents();
        const loading = this.populationLoader?.stop();
        this.populationLoader = null;
        const economyStop = EconomyCoordinator.stop();
        const shutdown = require('./PopulationShutdown');
        shutdown.freeze();
        const stopped = Promise.allSettled([loading, economyStop, warStop]).then(async results => {
            shutdown.freeze(); // finish any in-flight spawn
            await shutdown.save();
            for (const result of results) if (result.status === 'rejected') throw result.reason;
        });
        if (this.initialSummaryTimer) {
            clearTimeout(this.initialSummaryTimer);
            this.initialSummaryTimer = null;
        }
        if (this.summaryTimer) {
            clearInterval(this.summaryTimer);
            this.summaryTimer = null;
        }
        if (this.schedulerTimer) {
            clearInterval(this.schedulerTimer);
            this.schedulerTimer = null;
        }
        if (this.backgroundJobRegistry) {
            this.backgroundJobRegistry.stop();
            this.backgroundJobRegistry = null;
        }
        this.clanActionRunning = false;
        this.clanFounderRunning = false;
        this.nextClanActionAt = 0;
        this.nextClanFounderAt = 0;
        this.stateRetentionRunning = false;
        this.stateRetentionPassRows = 0;
        this.nextStateRetentionAt = 0;
        this.walResetUnsubscribe?.();
        this.walResetUnsubscribe = null;
        this.walResetRunning = false;
        this.nextWalResetAt = 0;
        this.walResetEstimateRetryAt = 0;
        this.walTruncateEstimateMs = 0;
        PersistentStateRetention.reset();
        Metrics.stopEventLoopMonitor();
        this.started = false;
        return stopped;
    },

    recordHotTick(session) {
        if (Config.enabled === false) return;
        if (!session || !session.accountId || !String(session.accountId).startsWith('bot_')) return;
        Config.developerDiagnostics && Metrics.recordHotTick();
    },

    markHot(session, reason = 'hot') {
        if (Config.enabled === false) return Promise.resolve(null);
        return LifeState.markHot(session, reason);
    },

    releaseForSiegeSupply(state) {
        return releaseOrdinaryPartyMember(state, 'siege_supply');
    },

    requestActivation(stateOrName, reason = 'manual', options = {}) {
        if (Config.enabled === false) return Promise.resolve({ ok: false, reason: 'disabled' });
        return HotActivation.activate(stateOrName, reason, options);
    },

    realPlayerSessions() {
        const World = invoke('GameServer/World/World');
        return ActorQueries.humans(World, PlayerActivitySignal.isRealPlayerSession);
    },

    realPlayerSessionsNear(loc, radius) {
        return invoke('GameServer/World/World').realPlayerSessionsNear(loc, radius);
    },

    playerActivityProfile(timestamp = Date.now()) {
        let sessions = [];
        let realPlayers = [];
        try {
            sessions = invoke('GameServer/World/World').user?.sessions || [];
            realPlayers = this.realPlayerSessions();
        } catch (err) {
            sessions = [];
            realPlayers = [];
        }
        return PlayerActivitySignal.observe({
            sessions,
            realPlayers,
            now: timestamp,
            graceMs: Config.playerProtectionGraceMs
        });
    },

    refreshSchedulerTelemetry() {
        if (Config.enabled === false) return null;
        const activity = this.playerActivityProfile();
        activity.playerSiege = activity.realPlayers > 0 && this.realPlayerSessions().some(session =>
            require('../../Siege/Runtime').participant(session.actor));
        const profile = { idle: !activity.protected, activity, lagMs: Math.max(0, Number(Metrics.currentEventLoopLag()) || 0) };
        Metrics.recordSchedulerProfile(profile);
        return profile;
    },

    startBackgroundJobRegistry() {
        if (this.backgroundJobRegistry) return this.backgroundJobRegistry;
        const registry = BackgroundJobRegistry.create({
            tickMs: Math.max(50, Number(Config.backgroundJobTickMs) || 250),
            onError: (job, error) => {
                utils.infoWarn('BotPopulation', 'background job %s failed: %s', job, error?.message || error);
            }
        });

        registry.register({ name: 'opportunistic_raids', intervalMs: 5000, offsetMs: 45000,
            run: () => this.opportunisticRaids?.pulse() });
        registry.register({ name: 'opportunistic_raid_combat', intervalMs: 4000, offsetMs: 45000,
            run: () => this.opportunisticRaids?.maintain() });
        registry.register({ name: 'clan_wars', intervalMs: 5000, offsetMs: 60000,
            run: () => this.clanWars?.pulse() });

        if (ClanSimulationConfig.enabled !== false) {
            registry.register({ name: 'clan_raid_supplies', intervalMs: 4000, offsetMs: 15000,
                run: () => require('../../Clan/ClanRaidSupply').maintain(LifeState, () => this.started) });
            registry.register({ name: 'clan_alliances', intervalMs: 5000, offsetMs: 55000,
                run: () => this.started && require('../../Clan/BotAlliance').tick(Date.now()) });
            registry.register({ name: 'clan_invitations', intervalMs: 30000, offsetMs: 20000,
                run: () => this.started && require('../../Clan/PlayerClan').tick(Date.now()) });
            const clanIntervalMs = Math.max(1000, Number(ClanSimulationConfig.resolveIntervalMs) || 60000);
            const clanContinuationMs = Math.max(
                Math.max(50, Number(Config.backgroundJobTickMs) || 250),
                Math.max(100, Number(Config.backgroundGovernorWindowMs) || 1000)
            );
            registry.register({
                name: 'clan_actions',
                intervalMs: clanContinuationMs,
                offsetMs: 0,
                run: () => this.nextClanActionAt > Date.now()
                    ? { skipped: true, reason: 'not_due' }
                    : this.resolveClanActions()
            });
            registry.register({
                name: 'clan_founders',
                intervalMs: Math.max(50, Number(Config.backgroundJobTickMs) || 250),
                offsetMs: Math.max(250, Math.floor(clanIntervalMs / 2)),
                run: () => this.nextClanFounderAt > Date.now()
                    ? { skipped: true, reason: 'not_due' }
                    : this.resolveClanFounders()
            });
        }


        this.backgroundJobRegistry = registry;
        registry.start();
        return registry;
    },

    async startClanWars() {
        if (!this.started || this.clanWars || !require('../../Clan/ClanWarConfig').enabled
            || ClanSimulationConfig.enabled === false) return;
        const service = new (require('../../Clan/ClanWarDirector').ClanWarDirector)({
            database: Database, life: LifeState, parties: BackgroundPartyState,
            clans: invoke('GameServer/Clan/ClanService'), war: invoke('GameServer/Clan/ClanWarRuntime'),
            social: invoke('GameServer/Clan/ClanSocialRuntime').view, memory: invoke('GameServer/Social/InteractionMemoryRuntime'),
            personaFor: state => BotPersona.of(state), form: (members, operation) => this.formClanWarParty(members, operation),
            updateDemand: ids => partyAdmission.syncWarRequests(Config.backgroundPartyEnabled && this.started ? ids : []),
            formationStatus: () => this.lastClanWarFormation,
            canContinue: () => this.started && ClanSimulationConfig.enabled !== false,
            canWork: () => this.started && ClanSimulationConfig.enabled !== false && !this.resolving && !this.partyFormationRunning
                && Number(Database.pending()) < 4 && Number(Metrics.currentEventLoopLag()) < 40
        });
        this.clanWars = service;
        await service.start();
        if (!this.started || this.clanWars !== service) service.stop();
    },

    async startOpportunisticRaids() {
        if (!this.started || this.opportunisticRaids || Config.opportunisticRaidsEnabled === false
            || Config.backgroundPartyEnabled === false) return;
        const Policy = require('./OpportunisticRaidPolicy');
        const Catalog = invoke('GameServer/RaidBoss/RaidBossSourceCatalog');
        const World = invoke('GameServer/World/World');
        const Index = invoke('GameServer/World/RaidEntityIndex');
        const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
        const bossFor = id => Index.bossByTemplateId(World, id);
        const bossFree = (spot, exceptPartyId = null, excludedIds = []) => {
            const boss = bossFor(spot.raidBossTemplateId);
            return !!boss && !boss.isDead() && boss.fetchHp() === boss.fetchMaxHp()
                && !boss.fetchDestId?.()
                && !BackgroundPartyState.raidCompetitors(spot.raidBossTemplateId, 'hot', exceptPartyId, 'opportunity').length
                && !invoke('GameServer/RaidBoss/RaidEncounterScope').otherParticipants(World, boss, excludedIds);
        };
        const assess = async (members, spot, timestamp = Date.now(), { fundSupplies = false, targets = null } = {}) => {
            const party = { partyId: 'raid_assessment', leaderId: members[0].characterId,
                memberIds: members.map(s => s.characterId), spotId: spot.id,
                stats: { objective: { sourceKind: 'raid', opportunisticRaid: true, spotId: spot.id,
                    maxFightSeconds: Config.opportunisticRaidMaxFightSeconds,
                    shotReserve: Config.opportunisticRaidShotReserve,
                    fundRaidSupplies: fundSupplies,
                    ...(targets?.length ? { raidCandidateIds: targets.map(s => s.raidBossTemplateId) } : {}) } } };
            const result = await EconomyCoordinator.requestPartyGoals(party, members, { timestamp });
            return result.ok && result.joint?.raidAssessment
                || { ready: false, reason: result.reason || 'raid_assessment_unavailable' };
        };
        const service = new (require('./OpportunisticRaidDirector').OpportunisticRaidDirector)({
            config: Config, life: LifeState, database: Database, parties: BackgroundPartyState, memory: Memory,
            catalog: Catalog, assembly: require('./PartyHuntingAssembly'), bossFor, bossFree, assess,
            // boss_spawned: a raid boss entered the index (its spawn), looked up alive at the next pulse.
            onBossChanged: listener => Index.onBossChanged(listener),
            bossAlive: id => !!bossFor(id) && !bossFor(id).isDead?.(),
            raidEntities: boss => Index.entitiesForRaid(World,
                { bossId: boss.fetchId(), bossTemplateId: boss.fetchSelfId() }),
            hot: invoke('GameServer/Bot/Population/HotPartyLifecycle'),
            sessions: () => invoke('GameServer/Bot/BotManager').sessions,
            ai: invoke('GameServer/Bot/BotAI'), lod: invoke('GameServer/Bot/AI/HotActorLodPolicy'),
            canFinish: sessions => sessions.every(s => !s.actor.state.fetchHits?.() && !s.actor.state.fetchCasts?.()
                && !invoke('GameServer/Bot/AI/PartyAwareness').npcThreateningActor(s)),
            defeated: id => invoke('GameServer/World/RaidBossState').get(id),
            // Presence subscribers open ordinary formation on the same clock
            // tick. Discovery is read-only worker advice, so only the actual
            // membership commit below shares that formation fence.
            canWork: () => this.started && !this.resolving
                && Number(Database.pending()) < 4
                && Number(Metrics.currentEventLoopLag()) < 40,
            forecastPressure: timestamp => EconomyCoordinator.raidForecastPressure(timestamp),
            dissolve: async (party, reason) => {
                const current = BackgroundPartyState.find(party.partyId);
                if (current?.status === 'hot') await require('./HotPartyLifecycle').finish(current.partyId, reason);
            },
            form: async (members, objective) => {
                const spot = Catalog.findById(objective.spotId);
                const available = rows => objective.resourceRaid
                    ? require('../../Clan/ClanRaidControl').raidDecision(objective.clanId, rows, spot, Date.now()) === 'go'
                    : bossFree(spot);
                if (!this.started || this.partyFormationRunning || !available(members)) return null;
                const current = await LifeState.statesByIds(members.map(s => s.characterId));
                if (current.length !== 9 || current.some(s => !Policy.available(s, Date.now(), objective.preparationId))
                    || !current.every(s => Policy.recruitLevelAllowed(s, objective.sourceLevel, objective))
                    || !Policy.composition(current).ready) return null;
                const checked = await assess(current, spot);
                if (!checked.ready || !current.every((s, i) => current.slice(i + 1).every(peer =>
                    Policy.compatible(s, peer, Memory.assess.bind(Memory))))) return null;
                if (!this.started || this.partyFormationRunning || this.resolving || !available(current)) return null;
                const raidInstanceId = invoke('GameServer/RaidBoss/RaidEncounterScope').instanceId(bossFor(spot.raidBossTemplateId));
                this.partyFormationRunning = true;
                try { return await createAndCommitBackgroundParty(current, { ...objective, raidInstanceId, assessment: checked }); }
                finally { this.formationEnded(); }
            }
        });
        service.preparations = new (require('./RaidSupplyPreparation').RaidSupplyPreparation)({
            life: LifeState, coordinator: EconomyCoordinator, memory: Memory,
            market: { ...ColdMarketService, acquire: require('../Economy/LiveSupply').acquire },
            catalog: Catalog, assess, bossFree, form: service.form,
            onAssessment: verdict => { service.searchCounters.lastPreparation = verdict; },
            onReleased: ids => service.remember(ids, Date.now())
        });
        this.opportunisticRaids = service;
        await BackgroundPartyState.init();
        await service.start();
    },

    // One deadline on the shared background heap instead of a fixed interval.
    // The next run is the job's known next...At (its start delay, the pause
    // after a pass) or one interval later: inside a pass, and after a deferral
    // (player protected, event-loop lag, a busy write queue), which has no event
    // to wait for. registry.stop() (population stop) drops the deadline and
    // ends the chain.
    armBackgroundAlarm(key, name, intervalMs, nextAt, run) {
        const registry = this.backgroundJobRegistry;
        if (!registry) return;
        const now = Date.now(), known = Number(nextAt()) || 0;
        registry.armDeadline(key, Math.ceil(Math.max(now + intervalMs, known)), timestamp => {
            Promise.resolve().then(() => run(timestamp)).then(result => {
                Config.developerDiagnostics && Diagnostics.count('background_alarm', result == null ? 'empty' : 'ran', name);
            }, error => {
                utils.infoWarn('BotPopulation', 'background %s failed: %s', name, error?.message || error);
            }).finally(() => {
                if (this.backgroundJobRegistry === registry) this.armBackgroundAlarm(key, name, intervalMs, nextAt, run);
            });
        });
        Config.developerDiagnostics && Diagnostics.count('background_alarm', 'armed', `${name}:${known > now + intervalMs ? 'known' : 'interval'}`);
    },

    startPartyAssemblyEvents() {
        if (this.partyAssemblyEvents || Config.backgroundPartyEnabled === false || !this.backgroundJobRegistry) return;
        const { PartyAssemblyEvents } = invoke('GameServer/Bot/Population/PartyAssemblyEvents');
        const Help = invoke('GameServer/Bot/Population/ClanPartyHelp');
        const service = new PartyAssemblyEvents({
            registry: this.backgroundJobRegistry, life: LifeState, parties: BackgroundPartyState,
            classify: state => this.partyAssemblyInput(state),
            run: (candidates, timestamp, help, moved) => this.runPartyAssemblyEvent(candidates, timestamp, help, moved),
            onRepair: () => Config.developerDiagnostics && Metrics.recordPartySafetyRepair(),
            onError: error => utils.infoWarn('BotPopulation', 'party event failed: %s', error?.message || error)
        });
        this.partyAssemblyEvents = service;
        service.start();
        service.unsubscribeHelp = Help.subscribePending(() => service.wakeHelp());
        // A clan plea is tried again only when a clan member (its row or its help
        // party) turns free or its requester's readiness moves (ClanPartyHelp.observe;
        // nothing pending: a size check).
        const helpMoves = LifeState.subscribePublications(packet => {
            if (packet.kind !== 'reset') Help.observe(packet.characterId, packet.state);
        });
        const helpParties = BackgroundPartyState.subscribeChanges(party => Help.observeParty(party));
        const unsubscribeHelp = service.unsubscribeHelp;
        service.unsubscribeHelp = () => { unsubscribeHelp(); helpMoves(); helpParties(); };
        if (Help.hasDue()) service.wakeHelp();
    },

    stopPartyAssemblyEvents() {
        const service = this.partyAssemblyEvents;
        this.partyAssemblyEvents = null;
        service?.unsubscribeHelp?.(); service?.stop();
    },
    partyAssemblyInput(state) {
        if (state?.phase !== 'hot' || !liveParticipant(state.characterId) || state.party?.partyId || state.partyId
            || !['hunting', 'resting', 'party_wait'].includes(state.activity)) return null;
        const objective = partyObjectiveForState(state);
        const spotId = partyObjectiveSpotForState(state, objective);
        if (!spotId || PartyRequestPlanner.formingSkips(state)) return null;
        const request = state.stats?.partyRequest;
        // A bot looking for a party says so (a C4 player's LFP): an open party request or
        // its clan's open call. Only its moves wake its group; a bot merely willing to
        // party is roster fill, judged with a seeker, never at its own moves.
        const seeks = objective?.status === 'open'
            && (request?.status === 'open' || state.stats?.clanPartyObjective?.status === 'open');
        // What wakes the group (a refused roster is judged again only then): its
        // request opened or closed, the objective it seeks, its clan, its gear plan's
        // source, its level and class (the roster's level range and roles) and its held
        // solo answer (re-decided at its grade, gear, death, party_left: the solo side of
        // the verdict). HP, loot and coordinates refresh the reference only.
        const supportRole = PartyComposition.supportRole(state, objective);
        return { key: `spot:${spotId}`, seeks,
            supportKey: supportRole ? `${state.level}:${supportRole}` : null,
            meetingKey: seeks ? PartyRequestPlanner.meetingKey(objective, state.level, SpotProfiles.ensure()) : null,
            stamp: [state.clanId ?? state.stats?.clanId ?? null, objective?.spotId ?? null, request?.status ?? null,
                request?.priority ?? null, state.stats?.equipmentPlan?.strategy ?? null,
                state.stats?.equipmentPlan?.target?.selfId ?? null, state.stats?.earning?.at ?? null,
                Number(state.level) || 0, state.classId ?? state.stats?.classId ?? null] };
    },

    // moved: the ids whose move woke the group (null: every roster is judged).
    async runPartyAssemblyEvent(candidates, timestamp, help, moved = null) {
        if (!this.started || Config.backgroundPartyEnabled === false) return {};
        if (help) {
            const Help = invoke('GameServer/Bot/Population/ClanPartyHelp');
            const tried = await this.helpClanParty(timestamp);
            // A busy main (lag, DB, a formation running) tried nothing: that
            // has no event, so PartyAssemblyEvents retries it (retryMs). A try holds until
            // the plea is due again; another due plea runs next.
            if (tried === BUSY_HELP) return { deferred: Help.hasDue() };
            if (Help.hasDue()) this.partyAssemblyEvents?.wakeHelp();
            return {};
        }
        // Busy: the group runs again when the running formation ends (wakeParked).
        if (this.partyFormationRunning || this.resolving) return { busy: true };
        // A member whose request is closed (PartyRequestPlanner.closed) waits for its
        // next build, whose request moves its record and wakes its group; it asks no
        // retry, nor does a state replaced since the page was read (its newer
        // publication refreshes its record, a waking move wakes the group).
        const eligible = candidates.filter(state => LifeState.cachedState(state.characterId) === state
            && !PartyRequestPlanner.closed(state));
        if (!eligible.length) return {};
        // One forming path whether a player is online or not: a player online narrows its
        // budget (partyFormationBudgetMs) and its batch to one party a pass, and the pass
        // waits out main's writes (membershipWritesWait).
        const result = await this.formBackgroundParties(eligible, { moved });
        // Retried (PartyAssemblyEvents.retryMs) only what no event ends: main's lag, DB
        // queue or formation budget (partyFormationPending), a material group that formed
        // nothing (the next page offers other supports). A refused roster is not: its
        // requests are closed until their next build.
        return { deferred: this.partyFormationPending
                || !result.length && eligible.some(state => CraftMaterialParty.isObjective(state.stats?.partyRequest)),
            continuation: result.length > 0 };
    },

    scheduleClanActions(continuation = false) {
        const normalMs = Math.max(1000, Number(ClanSimulationConfig.resolveIntervalMs) || 60000);
        const continuationMs = Math.max(
            Math.max(50, Number(Config.backgroundJobTickMs) || 250),
            Math.max(100, Number(Config.backgroundGovernorWindowMs) || 1000)
        );
        this.nextClanActionAt = Date.now() + (continuation ? continuationMs : normalMs);
        return this.nextClanActionAt;
    },

    resolveClanActions(activity = this.playerActivityProfile()) {
        if (ClanSimulationConfig.enabled === false) return Promise.resolve({ skipped: true, reason: 'disabled' });
        if (this.clanActionRunning) return Promise.resolve({ skipped: true, reason: 'already_running' });
        const idleBudget = Math.max(10, Number(ClanSimulationConfig.resolveBudgetMs) || 80);
        const playerBudget = Math.max(1, Math.min(idleBudget, Number(ClanSimulationConfig.actionPlayerBudgetMs) || 20));
        const requestedBudgetMs = activity?.protected ? playerBudget : idleBudget;
        const admission = BackgroundWorkGovernor.admit({
            job: 'clan_actions',
            resource: 'sqlite-heavy',
            requestedBudgetMs,
            minimumBudgetMs: Math.min(10, requestedBudgetMs),
            playerProtected: !!activity?.protected,
            realPlayers: activity?.realPlayers
        });
        if (!admission.ok) {
            this.scheduleClanActions(true);
            Config.developerDiagnostics && Metrics.recordBackgroundDeferral();
            return Promise.resolve({ skipped: true, reason: `governor_${admission.reason}` });
        }

        this.clanActionRunning = true;
        const startedAt = Date.now();
        let needsContinuation = true;
        return Promise.resolve().then(() => ClanActionService.resolveBatch({
            limit: ClanSimulationConfig.actionBatchSize,
            budgetMs: admission.budgetMs
        })).then((result) => {
            needsContinuation = !!result?.budgetStopped || Number(result?.queue?.ready || 0) > 0;
            return result;
        }).catch((error) => {
            utils.infoWarn('ClanSimulation', 'action resolve failed: %s', error.message);
            return { attempted: 0, claimed: 0, resolved: 0, released: 0, succeeded: 0, failed: 0, leftRunning: 0, error: error.message };
        }).finally(() => {
            BackgroundWorkGovernor.complete(admission.lease, { durationMs: Date.now() - startedAt });
            this.scheduleClanActions(needsContinuation || ClanActionService.hasEvents());
            if (ClanActionService.hasEvents()) this.nextClanActionAt = 0;
            this.clanActionRunning = false;
        });
    },

    resolveClanFounders(activity = this.playerActivityProfile()) {
        if (ClanSimulationConfig.enabled === false) return Promise.resolve({ skipped: true, reason: 'disabled' });
        if (this.clanFounderRunning) return Promise.resolve({ skipped: true, reason: 'already_running' });
        const idleBudget = Math.max(1, Number(ClanSimulationConfig.founderResolveBudgetMs) || 20);
        const playerBudget = Math.max(1, Math.min(idleBudget, Number(ClanSimulationConfig.founderPlayerBudgetMs) || 5));
        const requestedBudgetMs = activity?.protected ? playerBudget : idleBudget;
        const admission = BackgroundWorkGovernor.admit({
            job: 'clan_founders',
            resource: 'sqlite-heavy',
            requestedBudgetMs,
            minimumBudgetMs: Math.min(5, requestedBudgetMs),
            playerProtected: !!activity?.protected,
            realPlayers: activity?.realPlayers
        });
        if (!admission.ok) {
            Config.developerDiagnostics && Metrics.recordBackgroundDeferral();
            return Promise.resolve({ skipped: true, reason: `governor_${admission.reason}` });
        }

        this.clanFounderRunning = true;
        // A governor deferral leaves the pass due, so the registry retries
        // after the competing action releases SQLite instead of colliding
        // with that action again at the next full-minute boundary.
        this.nextClanFounderAt = Date.now() + Math.max(1000, Number(ClanSimulationConfig.resolveIntervalMs) || 60000);
        const startedAt = Date.now();
        return Promise.resolve().then(() => ClanSimulationService.resolveBatch(ClanSimulationConfig.resolveBatchSize, {
            budgetMs: admission.budgetMs
        })).catch((error) => {
            utils.infoWarn('ClanSimulation', 'founder resolve failed: %s', error.message);
            return { attempted: 0, created: 0, joined: 0, blocked: 0, error: error.message };
        }).finally(() => {
            BackgroundWorkGovernor.complete(admission.lease, { durationMs: Date.now() - startedAt });
            this.clanFounderRunning = false;
        });
    },

    resolveClanSimulation() {
        if (ClanSimulationConfig.enabled === false) return Promise.resolve(null);
        const activity = this.playerActivityProfile();
        const startedAt = Config.developerDiagnostics ? Date.now() : 0;
        return this.resolveClanActions(activity).then((actions) => this.resolveClanFounders(activity).then((founder) => ({
            actions,
            founder,
            playerProtected: !!activity?.protected,
            ...(Config.developerDiagnostics ? { elapsedMs: Date.now() - startedAt } : {})
        })));
    },

    formationEnded() {
        this.partyFormationRunning = false;
        this.partyAssemblyEvents?.wakeParked();
    },

    async helpClanParty(timestamp = Date.now()) {
        const Help = invoke('GameServer/Bot/Population/ClanPartyHelp');
        if (!Help.hasDue() || Config.enabled === false || Config.backgroundPartyEnabled === false) return null;
        if (this.partyFormationRunning || this.resolving || this.membershipWritesWait()) return BUSY_HELP;
        this.partyFormationRunning = true;
        try {
            return await Help.processOne({ commit: commitPartyMembership, create: createAndCommitBackgroundParty, release: releaseForClanHelp }, timestamp);
        } finally { this.formationEnded(); }
    },

    // Retry after lag, a checkpoint or a backlog of writes, or while the economy worker loads.
    membershipWritesWait() {
        return Number(Metrics.currentEventLoopLag()) >= Number(Config.schedulerLagThrottleMs || 40)
            || Number(Database.pending() || 0) > 0 || !!Database.checkpointSnapshot()?.inFlight
            || !EconomyCoordinator.ready || !EconomyCoordinator.snapshotsLoaded;
    },

    formBackgroundParties(candidates = null, { moved = null } = {}) {
        // Formation rewrites party membership.  It must not overlap with the
        // scheduler after that scheduler has already selected solo candidates.
        if (this.partyFormationRunning || Config.enabled === false || Config.backgroundPartyEnabled === false) {
            return Promise.resolve([]);
        }
        const activity = this.playerActivityProfile();
        if (this.resolving) {
            // Busy work preserves this group's retry deadline.
            this.partyFormationPending = true;
            return Promise.resolve([]);
        }

        // A player online shares main with the pass: it waits out main's writes and keeps
        // the small player budget (partyFormationBudgetMs), one party a pass.
        const formationBudgetMs = this.partyFormationBudgetMs(activity);
        if (formationBudgetMs <= 0 || activity.protected && this.membershipWritesWait()) {
            this.partyFormationPending = true;
            Config.developerDiagnostics && Metrics.recordPartyFormationDeferral();
            return Promise.resolve([]);
        }

        this.partyFormationRunning = true;
        this.partyFormationPending = false;
        const startedAt = Date.now();
        const deadlineAt = startedAt + formationBudgetMs;
        let budgetStopRecorded = false;
        // A pass its budget stopped left work undone: its group is retried (partyFormationPending).
        const budgetReached = () => {
            if (Date.now() < deadlineAt) return false;
            if (!budgetStopRecorded) {
                budgetStopRecorded = true;
                this.partyFormationPending = true;
                Config.developerDiagnostics && Metrics.recordPartyFormationBudgetStop();
            }
            return true;
        };
        const timedStage = (name, work) => {
            const stageStartedAt = Config.developerDiagnostics ? Date.now() : 0;
            return Promise.resolve().then(work).finally(() => {
                Config.developerDiagnostics && Metrics.recordPartyFormationStage(name, Date.now() - stageStartedAt);
            });
        };
        const objectiveOf = partyObjectiveMemo();
        const formationWork = () => {
            // Production inspects one indexed group page. Tooling can explicitly
            // request the legacy projection; only selected rows hydrate.
            return timedStage('candidate_projection', () => (candidates ? Promise.resolve(candidates) : Promise.resolve(LifeState.everyState().filter(s => this.partyAssemblyInput(s))))
                .then((states) => ({
                    states,
                    partyRequestBacklog: states.some((state) => objectiveOf(state)?.status === 'open'),
                })))
            .then(({ states, partyRequestBacklog }) => {
                const materialRequested = states.some(state => CraftMaterialParty.isObjective(partyObjectiveForState(state)));
                const willingStates = states.filter((state) => (
                    requiresClanEquipmentParty(state)
                    || CraftMaterialParty.isObjective(partyObjectiveForState(state))
                    || materialRequested && !!PartyComposition.supportRole(state, partyObjectiveForState(state))
                    || PersonaPartyPolicy.backgroundIntent(state).accept
                ));
                const recruit = this.recruitBackgroundMembers(willingStates, {
                    deadlineAt,
                    markBudgetStop: () => budgetReached(),
                    objectiveOf
                });
                return recruit.then((recruitedIds) => ({
                    states: willingStates.filter((state) => !recruitedIds.has(Number(state.characterId))),
                    partyRequestBacklog,
                }));
            })
            .then(({ states, partyRequestBacklog }) => {
                const activeParties = occupiedPartySlots();
                const slots = Math.max(0, partyCapacityLimit() - activeParties);
                const clanDemand = states.some(state => ClanPartyCapacity.required(objectiveOf(state)));
                if (slots <= 0 && !clanDemand) {
                    // Counted once per roster refused: a group at a revision the cap had not refused.
                    if (this.partyAssemblyEvents?.waitSlot(states.filter(state => objectiveOf(state)?.status === 'open')) > 0) {
                        Situations.note('party:cap:hit');
                    }
                    return [];
                }
                // A live player keeps a small formation reserve, but that
                // reserve must not turn into a burst of simultaneous party
                // writes while the foreground session is active.
                const maxNewParties = Math.min(
                    slots || (clanDemand ? 1 : 0),
                    Config.partyFormationBatchSize,
                    activity.protected ? 1 : Config.partyFormationBatchSize
                );
                const groups = this.groupPartyCandidatesByObjective(states, { prioritizePartyWait: partyRequestBacklog,
                    activePartiesBySpot: activePartiesBySpotOnRead(), objectiveOf });
                const clanRequired = new Map(groups.map(group => [group, group.some(state => ClanPartyCapacity.required(objectiveOf(state)))]));
                groups.sort((a, b) => Number(clanRequired.get(b)) - Number(clanRequired.get(a)));
                const created = [];
                // The budget is judged after a group was tried: recruiting may use up a player's
                // small budget, and a pass that tried no group would starve forming for good.
                let tried = false;

                return groups.reduce((chain, group) => chain.then(() => {
                    if (created.length >= maxNewParties || tried && budgetReached()) return null;
                    tried = true;
                    const requestedObjective = group
                        .map(objectiveOf)
                        .find((objective) => objective?.priority === 'required')
                        || objectiveOf(group[0]);
                    const partyLimits = partyLimitsForObjective(requestedObjective);
                    // Forming's no: the open requests (required or preferred) close (attempts +1) and
                    // wait for their bots' next build, which asks again; none held open on no clock.
                    const close = (states, reason) => LifeState.deferUnformablePartyRequests(states
                        .filter((state) => state.stats?.partyRequest?.status === 'open')
                        .map((state) => state.characterId), reason)
                        .catch((error) => { FailureLog.note('party.unformable_close', error); return 0; });
                    const unformable = reason => close(group, reason);
                    if (group.length < partyLimits.minSize) return unformable('too_few_members');

                    const select = CraftMaterialParty.isObjective(requestedObjective)
                        ? CraftMaterialParty.selectMembers
                        : (rows, options) => ClanRaidRoster.selectMembers(rows, requestedObjective, options);
                    // The bots that asked for a party group among themselves first; the willing
                    // fill a roster built around one of them only when too few asked (a material
                    // roster picks its own supports).
                    const asked = group.filter(state => objectiveOf(state)?.status === 'open');
                    const limits = { minSize: partyLimits.minSize, maxSize: partyLimits.maxSize, levelRange: partyLimits.levelRange,
                        anchorIds: new Set(asked.map(state => Number(state.characterId))) };
                    // Too wide a level spread among the askers alone: a roster around each asker with the willing as fill.
                    let selectedMembers = asked.length >= partyLimits.minSize && !CraftMaterialParty.isObjective(requestedObjective)
                        ? select(asked, limits) : [];
                    if (selectedMembers.length < partyLimits.minSize) selectedMembers = select(group, limits);
                    if (selectedMembers.length < partyLimits.minSize) return unformable('no_compatible_level_match');
                    // A roster of members none of which moved holds its last answer: not judged again.
                    if (moved && !selectedMembers.some(state => moved.has(Number(state.characterId)))) return null;
                    // A roster refused past its verdict (a member's row moved since the page was
                    // read, a refused commit: a revision race, the DB) or with no verdict (a busy
                    // worker) is judged again on its members' rows (PartyAssemblyEvents.rewakeOn:
                    // at once for a row already moved, else at its next publication); one with
                    // no party slot when a party ends (waitSlot). Each counted.
                    const rewake = why => () => {
                        Situations.note(`party:form:${why}`);
                        this.partyAssemblyEvents?.rewakeOn(selectedMembers);
                        return null;
                    };
                    return timedStage('candidate_hydration', () => hydratePartyCandidates(selectedMembers)).then((members) => {
                        if (members.length !== selectedMembers.length) return rewake('commit_refused')();
                        return timedStage('party_commit', () => createAndCommitBackgroundParty(members, null, {
                            onCommitRefused: rewake('commit_refused'), onDeferred: rewake('verdict_deferred'),
                            onNoSlot: () => { Situations.note('party:form:no_slot'); this.partyAssemblyEvents?.waitSlot(selectedMembers); },
                            onRefused: () => close(selectedMembers, 'forming_refused') }))
                            .then((savedParty) => {
                                if (savedParty) created.push(savedParty);
                                return savedParty;
                            });
                    });
                }), Promise.resolve()).then(() => created);
            });
        };
        return Database.cooperatively(formationWork, Config.partyFormationSliceMs)
            .catch((err) => {
                utils.infoWarn('BotPopulation', 'background party formation failed: %s', err.message);
                return [];
            })
            .finally(() => {
                Config.developerDiagnostics && Metrics.recordPartyFormationDuration(Date.now() - startedAt);
                this.formationEnded();
            });
    },

    groupPartyCandidatesBySpot(states = [], options = {}) {
        return groupBySpot(states, options);
    },

    partyFormationBudgetMs(activity = this.playerActivityProfile()) {
        const baseBudget = activity?.protected
            ? Number(Config.partyFormationPlayerBudgetMs)
            : Number(Config.partyFormationIdleBudgetMs);
        const lagMs = Math.max(0, Number(Metrics.currentEventLoopLag()) || 0);
        const lagThrottle = Math.max(0, Number(Config.schedulerLagThrottleMs) || 0);
        const lagAbort = Math.max(0, Number(Config.schedulerLagAbortMs) || 0);
        if (lagAbort > 0 && lagMs >= lagAbort) return 0;
        if (lagAbort > lagThrottle && lagMs > lagThrottle) {
            const pressure = Math.min(1, (lagMs - lagThrottle) / (lagAbort - lagThrottle));
            return Math.max(25, Math.round(baseBudget * (1 - pressure)));
        }
        if (lagAbort === 0 && lagThrottle > 0 && lagMs > lagThrottle) {
            const pressure = Math.min(1, (lagMs - lagThrottle) / lagThrottle);
            return Math.max(25, Math.round(baseBudget * (1 - pressure)));
        }
        return Math.max(25, baseBudget);
    },

    groupPartyCandidatesByObjective(states = [], options = {}) {
        const timestamp = options.timestamp ?? Date.now();
        const objectiveOf = options.objectiveOf || partyObjectiveMemo();
        const grouped = new Map();
        // Production hands in only the assembly event's page: its helpers were
        // already read from the support index (PartyAssemblyEvents.supportShortlist)
        // and filtered by runPartyAssemblyEvent. A second index read here would
        // rotate the index again and skip that filter; this pool is bounded by the page.
        const supports = new Map();
        (states || []).forEach((state) => {
            const key = partyObjectiveKeyForState(state, objectiveOf(state));
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(state);
            if (PartyComposition.supportRole(state, partyObjectiveForState(state))) {
                if (!supports.has(state.level)) supports.set(state.level, []);
                const pool = supports.get(state.level);
                if (pool.length < 12) pool.push(state);
            }
        });
        // An asker to meet (PartyRequestPlanner.meetingKey: its LFP heard across its
        // region and level band) groups with the page's other askers of its band and
        // region too, from their own spots (PartyAssemblyEvents adds them to the page).
        const meetings = new Map();
        for (const state of states || []) {
            const meeting = PartyRequestPlanner.meetingKey(objectiveOf(state), state.level, SpotProfiles.ensure());
            if (meeting) meetings.set(state, meeting);
        }
        if (meetings.size > 1) for (const group of grouped.values()) {
            const anchor = group.find(state => meetings.has(state));
            if (!anchor) continue;
            const inGroup = new Set(group);
            for (const [state, meeting] of meetings) if (!inGroup.has(state) && meeting === meetings.get(anchor)) group.push(state);
        }
        // The addressed event page supplies a bounded support shortlist. A
        // helper's own hunting spot need not equal the material rendezvous.
        for (const group of grouped.values()) if (CraftMaterialParty.isObjective(partyObjectiveForState(group[0]))) {
            const anchor = group[0];
            const helpers = [];
            for (let gap = 0; gap <= PartyComposition.DEFAULT_LEVEL_RANGE && helpers.length < 12; gap++)
                for (const level of gap ? [Number(anchor.level) - gap, Number(anchor.level) + gap] : [anchor.level])
                    helpers.push(...(supports.get(level) || []).slice(0, 12 - helpers.length));
            group.push(...helpers);
        }
        return Array.from(grouped.entries())
            .map(([key, group]) => ({
                key,
                spotId: partyObjectiveSpotForState(group[0], objectiveOf(group[0])),
                states: group.sort((a, b) => Number(a.level || 1) - Number(b.level || 1)),
                admissionPriority: admissionPriority(group.map(objectiveOf), timestamp),
                partyWaiters: group.filter((state) => state.activity === 'party_wait'
                    || objectiveOf(state)?.status === 'open').length
            }))
            .sort((a, b) => {
                if (a.admissionPriority !== b.admissionPriority) return b.admissionPriority - a.admissionPriority;
                if (options.prioritizePartyWait && a.partyWaiters !== b.partyWaiters) {
                    return b.partyWaiters - a.partyWaiters;
                }
                const aActive = Number(options.activePartiesBySpot?.get(a.spotId) || 0);
                const bActive = Number(options.activePartiesBySpot?.get(b.spotId) || 0);
                if (aActive !== bActive) return aActive - bActive;
                return b.states.length - a.states.length;
            })
            .map((group) => group.states);
    },

    partyCapacityLimit,
    partyObjectiveForState,

    recruitBackgroundMembers(candidates = [], options = {}) {
        const deadlineAt = Number(options.deadlineAt || Infinity);
        const budgetReached = () => {
            if (Date.now() < deadlineAt) return false;
            options.markBudgetStop?.();
            return true;
        };
        const claimed = new Set();
        // Each candidate's objective, grouping key and objective spot once per
        // pass; a party is matched against them before its members hydrate.
        const objectiveOf = options.objectiveOf || partyObjectiveMemo();
        const facts = new Map(candidates.map(state => {
            const objective = objectiveOf(state);
            return [state, { objective, key: partyObjectiveKeyForState(state, objective),
                spotId: partyObjectiveSpotForState(state, objective), seeking: PartyRequestPlanner.seeksParty(state) }];
        }));
        // A healer or buffer without solo ground (PartyRequestPlanner.seeksParty)
        // joins a party of its level wherever the party hunts: the party's spot
        // is its own search's pick, ground the party hunts; the level range,
        // the shared experience and the recruit check judge the roster as for
        // any recruit. A clan, raid or material roster keeps its own members.
        // The stored leader's level is read before any hydration, so a pass
        // with a seeker hydrates only the parties of its level.
        const openRoster = objective => !objective || !(objective.clanGoalKey || objective.sourceKind === 'raid'
            || objective.fullRoster || objective.opportunisticRaid || CraftMaterialParty.isObjective(objective));
        const ofLevel = (party, state) => Math.abs(Number(LifeState.cachedState(party.leaderId)?.level || 0)
            - Number(state.level || 0)) <= PartyComposition.DEFAULT_LEVEL_RANGE;
        const matches = (party, state) => {
            const partyObjective = party.stats?.objective || null, fact = facts.get(state);
            if (fact.seeking && openRoster(partyObjective) && ofLevel(party, state)) return true;
            return partyObjective
                ? (fact.key === partyObjectiveGroupingKey(partyObjective)
                    || partyObjectivesShareRoute(partyObjective, fact.objective)
                    || (!partyObjective.clanGoalKey
                        && state.stats?.partyRequest?.priority !== 'required'
                        && fact.spotId === partyObjective.spotId))
                : state.spotId === party.spotId;
        };
        // A party no candidate matches recruits nobody: it is neither hydrated
        // nor visited (claims only shrink the candidates). A party the open
        // slots admit has fewer member ids than its cap, and its hydrated
        // members are a subset of them, so the full-roster repair below never
        // ran for a party without a match either.
        const matched = new Map();
        let skipped = 0;
        const parties = BackgroundPartyState.admitted()
            .filter((party) => {
                const limits = partyLimitsForObjective(party?.stats?.objective || null);
                if (party.stats?.travel || party.stats?.pveEncounter
                    || PartyMarketBreak.pending(party, Date.now(), id => LifeState.cachedState(id)).length
                    || (party.memberIds || []).length >= limits.maxSize) return false;
                // A pending join waits for its far leader's step; a leader near
                // the player has none, so the check runs here again.
                const pool = candidates.filter(state => matches(party, state));
                if (!pool.length) { skipped++; return false; }
                matched.set(party, pool);
                return true;
            })
            .sort((a, b) => (a.memberIds || []).length - (b.memberIds || []).length);
        if (Config.developerDiagnostics) {
            if (parties.length) Diagnostics.count('party_assembly', 'recruit_parties', 'matched', parties.length);
            if (skipped) Diagnostics.count('party_assembly', 'recruit_parties', 'skipped', skipped);
        }

        return Promise.resolve(LifeState.cachedStatesForParties(parties)).then((membersByParty) => parties.reduce((chain, party) => chain.then(() => {
            if (budgetReached()) return null;
                const members = membersByParty.get(String(party.partyId)) || [];
                const partyLimits = partyLimitsForObjective(party?.stats?.objective || null);
                if (members.length < Config.partyMinSize) return null;
                // ARCH-NOTE: Reverse membership drift remains owned by the lifecycle safety sweep; this read follows only declared member ids.
                const persistedMemberIds = new Set((party.memberIds || []).map(Number));
                const membershipMismatch = members.length !== persistedMemberIds.size
                    || members.some((member) => !persistedMemberIds.has(Number(member.characterId)));
                if (members.length >= partyLimits.maxSize) {
                    if (!membershipMismatch) return null;
                    const reconciledParty = partyWithRoster(party, members, { lastMembershipRepairAt: Date.now() });
                    return commitPartyMembership(reconciledParty, members).then(({ party: repaired, failed }) => {
                        if (!repaired || failed.length) return null;
                        Config.developerDiagnostics && console.info('BotPopulation :: reconciled background party %s members=%d', party.partyId, members.length);
                        return repaired;
                    });
                }
                const partyObjective = party.stats?.objective || null;
                const nearby = matched.get(party).filter((state) => (
                    !claimed.has(Number(state.characterId))
                    && (CraftMaterialParty.isObjective(partyObjective) || !CraftMaterialParty.requestOf(state))
                    && ClanEquipmentPartyPolicy.allowed(state, partyObjective)
                ));
                const recruits = PartyComposition.selectRecruits(members, nearby, {
                    maxSize: partyLimits.maxSize,
                    levelRange: partyLimits.levelRange
                });
                if (!recruits.length) return null;
                return hydratePartyCandidates(recruits).then((hydratedRecruits) => {
                    if (hydratedRecruits.length !== recruits.length) return null;
                    const claim = joined => {
                        if (joined) hydratedRecruits.forEach((recruit) => claimed.add(Number(recruit.characterId)));
                        return joined;
                    };
                    if (partyObjective?.clanGoalKey || partyObjective?.sourceKind === 'raid')
                        return joinPartyRecruits(party, members, hydratedRecruits, null).then(claim);
                    const allMembers = [...members, ...hydratedRecruits];
                    const joint = PartyGoalCalculation.recruitCheck(
                        { ...party, leaderId: leaderIdForMembers(party, members) || Number(hydratedRecruits[0]?.characterId || 0) },
                        allMembers, { spots: SpotProfiles.ensure(), timestamp: Date.now(), bridgeReason });
                    return joint ? joinPartyRecruits(party, members, hydratedRecruits, joint).then(claim) : null;
                });
            }), Promise.resolve())).then(() => claimed);
    },

    checkpointPressure() {
        const checkpoint = Database.checkpointSnapshot() || {};
        const last = checkpoint.last || {};
        const lastReset = checkpoint.lastReset || {};
        const walBytes = Math.max(0, Number(last.afterBytes || last.beforeBytes || 0));
        const generationBytes = Math.max(0, Number(last.generationBytes || 0));
        const growthBytes = lastReset.at ? generationBytes : walBytes;
        const resetWalBytes = Math.max(0, Number(options.default.Database?.checkpointResetWalBytes) || 0);
        const resetGrowthBytes = Math.max(1, Number(options.default.Database?.checkpointResetGrowthBytes) || 64 * 1024 * 1024);
        const resetDue = resetWalBytes > 0
            && walBytes >= resetWalBytes
            && (!lastReset.at || growthBytes >= resetGrowthBytes);
        return {
            checkpoint,
            last,
            lastReset,
            walBytes,
            generationBytes,
            growthBytes,
            resetGrowthBytes,
            resetDue
        };
    },

    // The WAL truncate is tried when a passive checkpoint finishes (every
    // checkpointIntervalMs while the WAL is past checkpointMinWalBytes): the
    // gate wants that fresh, complete result and no checkpoint in flight. Not a
    // poll: one on the checkpoint's own period phase-locks with it after a long
    // main turn (both due in one timer pass, the checkpoint first), then sees a
    // checkpoint in flight on every try and the WAL never truncates.
    armWalReset() {
        this.walResetUnsubscribe?.();
        this.walResetUnsubscribe = null;
        if (!(Number(options.default.Database?.checkpointResetWalBytes) > 0)) return;
        this.walResetUnsubscribe = Database.onCheckpoint((result) => {
            if (result?.mode === 'passive' && result.ok && !result.skipped) this.runAdaptiveWalReset();
        });
    },

    // Admission of a DB maintenance pass (state retention, the WAL truncate)
    // on the governor's 'db_maintenance' resource. With a player online and
    // the governor off (BOT_BACKGROUND_GOVERNOR_ENABLED=false) nothing bounds
    // the pass, so it is refused. A refusal is counted with its reason.
    admitMaintenance(job, activity, admit) {
        if (activity.protected && Config.backgroundGovernorEnabled === false) {
            Database.noteMaintenanceRefusal(job, 'governor_off');
            return null;
        }
        const admission = BackgroundWorkGovernor.admit({
            ...admit, job, resource: 'db_maintenance',
            playerProtected: !!activity.protected, realPlayers: activity.realPlayers
        });
        if (admission.ok) return admission;
        Database.noteMaintenanceRefusal(job, `governor_${admission.reason}`);
        return null;
    },

    // The WAL truncate, during play too. It runs on the checkpoint worker, but
    // Database.checkpoint queues it behind main's DB queue, which waits for the
    // whole of it: the IPC round trip, the busy wait for readers (20 ms with a
    // player, 50 idle), backfill, fsync and ftruncate. Its budget is the hold on
    // main of the last completed truncate, queued to resolved (a busy or failed
    // try keeps the previous; at least the busy wait;
    // WAL_TRUNCATE_FIRST_ESTIMATE_MS before any), and with a player a
    // truncate estimated over the governor's player budget is skipped, retried
    // every WAL_TRUNCATE_ESTIMATE_RETRY_MS and forced past
    // WAL_TRUNCATE_FORCE_WAL_BYTES. The
    // gates kept here are about the WAL: big and grown enough, the last passive
    // checkpoint complete, none in flight. Every refusal is counted
    // (Database.noteMaintenanceRefusal); a failed truncate goes to FailureLog.
    runAdaptiveWalReset(timestamp = Date.now()) {
        const resetWalBytes = Math.max(0, Number(options.default.Database?.checkpointResetWalBytes) || 0);
        if (!resetWalBytes) return Promise.resolve(null);
        const refuse = (reason) => {
            Database.noteMaintenanceRefusal('wal_truncate', reason);
            return Promise.resolve(null);
        };
        if (this.walResetRunning) return refuse('running');
        const pressure = this.checkpointPressure();
        const { checkpoint, last, lastReset, walBytes, growthBytes, resetGrowthBytes } = pressure;
        // Past the ceiling only the WAL's own correctness gates hold it back
        // (one in flight, the last passive checkpoint incomplete).
        const forced = walBytes >= WAL_TRUNCATE_FORCE_WAL_BYTES;
        if (!forced && timestamp < Number(this.nextWalResetAt || 0)) return refuse('retry_window');
        if (walBytes < resetWalBytes) return refuse('wal_below_threshold');
        if (checkpoint.inFlight) return refuse('checkpoint_in_flight');
        if (!forced && lastReset.at && growthBytes < resetGrowthBytes) return refuse('growth_below_threshold');
        const logFrames = Math.max(0, Number(last.logFrames || 0));
        const checkpointedFrames = Math.max(0, Number(last.checkpointedFrames || 0));
        if (!last.ok || last.mode !== 'passive' || Number(last.busy || 0) > 0 || checkpointedFrames < logFrames) {
            return refuse('passive_incomplete');
        }

        const activity = this.playerActivityProfile(timestamp);
        const configuredBusyMs = Math.max(1, Math.min(250, Number(options.default.Database?.checkpointResetBusyTimeoutMs) || 50));
        const busyTimeoutMs = activity.protected ? Math.min(20, configuredBusyMs) : configuredBusyMs;
        const estimateMs = Math.ceil(Math.max(busyTimeoutMs, this.walTruncateEstimateMs || WAL_TRUNCATE_FIRST_ESTIMATE_MS));
        const playerBudgetMs = Math.min(WAL_TRUNCATE_PLAYER_TURN_MS, BackgroundWorkGovernor.budgetMs(true));
        // Over one turn with a player: skipped, but tried once per retry period
        // (with that budget; the governor records the overrun).
        let ranAs = forced ? 'forced_over_ceiling' : null;
        if (!forced && activity.protected && estimateMs > playerBudgetMs) {
            if (!this.walResetEstimateRetryAt) {
                this.walResetEstimateRetryAt = timestamp + WAL_TRUNCATE_ESTIMATE_RETRY_MS;
                return refuse('estimate_over_budget');
            }
            if (timestamp < this.walResetEstimateRetryAt) return refuse('estimate_over_budget');
            ranAs = 'estimate_retry';
        }
        const budgetMs = activity.protected ? Math.min(estimateMs, playerBudgetMs) : estimateMs;
        const admission = forced
            ? BackgroundWorkGovernor.admit({ job: 'wal_truncate', force: true, requestedBudgetMs: estimateMs,
                playerProtected: !!activity.protected, realPlayers: activity.realPlayers })
            : this.admitMaintenance('wal_truncate', activity, { requestedBudgetMs: budgetMs, minimumBudgetMs: budgetMs });
        if (!admission) return Promise.resolve(null);
        this.walResetEstimateRetryAt = 0;

        const retryMs = Math.max(1000, Number(options.default.Database?.checkpointResetRetryMs) || 5000);
        const cooldownMs = Math.max(retryMs, Number(options.default.Database?.checkpointResetCooldownMs) || 60000);
        const startedAt = Date.now();
        this.walResetRunning = true;
        this.nextWalResetAt = timestamp + retryMs;
        return Database.checkpoint({ mode: 'truncate', busyTimeoutMs }).then((result) => {
            // A forced or retried truncate is counted once it ran, whatever its result.
            if (ranAs) Database.noteMaintenanceRefusal('wal_truncate', ranAs);
            if (!result?.ok) {
                FailureLog.note('db.wal_truncate', new Error(result?.error || 'wal_truncate_failed'));
            } else if (Number(result.busy || 0) > 0) {
                Database.noteMaintenanceRefusal('wal_truncate', 'busy');
            } else {
                this.walTruncateEstimateMs = Math.max(1, Date.now() - startedAt);
                this.nextWalResetAt = Date.now() + cooldownMs;
                Config.developerDiagnostics && console.info(
                    'DB          :: adaptive WAL truncate complete wal=%dMB frames=%d/%d duration=%dms',
                    Math.round(Number(result.afterBytes || walBytes) / 1024 / 1024),
                    Number(result.checkpointedFrames || 0),
                    Number(result.logFrames || 0),
                    Math.round(Number(result.durationMs || 0))
                );
            }
            return result;
        }).catch((error) => {
            if (ranAs) Database.noteMaintenanceRefusal('wal_truncate', ranAs);
            FailureLog.note('db.wal_truncate', error);
            return null;
        }).finally(() => {
            BackgroundWorkGovernor.complete(admission.lease, { durationMs: Date.now() - startedAt });
            this.walResetRunning = false;
        });
    },

    // One retention step (PersistentStateRetention: one policy, at most two
    // statements, each bounded by construction to fit the slice) per 1 s
    // alarm, during play too: it runs on main's DB queue, where the player's
    // writes wait behind it, so it goes through the governor ('db_maintenance',
    // with a player at most its 50 ms per second), its cooperative slice is the
    // granted budget (<= 12 ms; the queue yields between its statements) and
    // it waits while main lags past schedulerLagThrottleMs. Refusals are
    // counted (Database.noteMaintenanceRefusal), failures go to FailureLog.
    runStateRetention(timestamp = Date.now()) {
        if (Config.stateRetentionEnabled === false || Config.enabled === false
            || this.stateRetentionRunning
            || timestamp < Number(this.nextStateRetentionAt || 0)) {
            return Promise.resolve(null);
        }
        if (this.checkpointPressure().resetDue) {
            // A truncate that starts takes this tick; one refused (counted
            // there, e.g. over budget for up to 10 min) leaves it to retention.
            const reset = this.runAdaptiveWalReset(timestamp);
            if (this.walResetRunning) {
                Database.noteMaintenanceRefusal('state_retention', 'wal_pressure');
                return reset;
            }
        }
        const activity = this.playerActivityProfile(timestamp);
        const requestedBudgetMs = Math.max(4, Math.min(50, Number(Config.stateRetentionBudgetMs) || 12));
        const admission = this.admitMaintenance('state_retention', activity, {
            requestedBudgetMs, minimumBudgetMs: 4,
            maxLagMs: Math.max(1, Number(Config.schedulerLagThrottleMs) || 40)
        });
        if (!admission) return Promise.resolve(null);

        const startedAt = Date.now();
        const budgetMs = admission.budgetMs;
        this.stateRetentionRunning = true;
        return Database.cooperatively(() => PersistentStateRetention.runNextBatch({
            timestamp,
            batchSize: Config.stateRetentionBatchSize,
            activityRetentionMs: Config.activityJournalRetentionMs,
            activityRowsPerPair: Config.activityJournalRowsPerPair,
            activityMaxRows: Config.activityJournalMaxRows,
            auditRetentionMs: Config.aiAuditRetentionMs,
            toolOutcomeMaxRows: Config.toolOutcomeMaxRows,
            llmTurnMaxRows: Config.llmTurnMaxRows,
            staleLlmTurnMs: Config.staleLlmTurnMs,
            compactedConversationRetentionMs: Config.compactedConversationRetentionMs,
            conversationMaxUncompactedRows: Config.conversationMaxUncompactedRows
        }), budgetMs).then((result) => {
            const durationMs = Date.now() - startedAt;
            this.stateRetentionPassRows += Math.max(0, Number(result?.rowsRemoved || 0));
            if (result?.cycleComplete) {
                const pauseMs = this.stateRetentionPassRows > 0
                    ? Math.max(1000, Number(Config.stateRetentionPassPauseMs) || 60000)
                    : Math.max(60000, Number(Config.stateRetentionIdlePauseMs) || (10 * 60 * 1000));
                this.stateRetentionPassRows = 0;
                this.nextStateRetentionAt = Date.now() + pauseMs;
            }
            Config.developerDiagnostics && Metrics.recordStateRetention(result || {}, durationMs, durationMs > budgetMs);
            return result;
        }).catch((error) => {
            Config.developerDiagnostics && Metrics.recordStateRetention({ errors: 1 }, Date.now() - startedAt);
            FailureLog.note('db.state_retention', error);
            return null;
        }).finally(() => {
            BackgroundWorkGovernor.complete(admission.lease, { durationMs: Date.now() - startedAt });
            this.stateRetentionRunning = false;
        });
    },

    reserveCompetitionPartySlot() {
        return Config.backgroundPartyEnabled ? partyAdmission.reserve(BackgroundPartyState.admitted(), Config) : null;
    },

    formClanHunt(members, objective) {
        return createAndCommitBackgroundParty(members, objective);
    },

    async formClanWarParty(members, operation) {
        if (!this.started || this.partyFormationRunning || this.resolving || members.length < 3 || members.length > 9) return null;
        const release = Config.backgroundPartyEnabled
            ? partyAdmission.reserveWar(BackgroundPartyState.admitted(), Config, operation.clanId) : null;
        if (!release) {
            this.lastClanWarFormation = { at: Date.now(), clanId: operation.clanId, reason: 'party_capacity_wait' };
            return null;
        }
        this.partyFormationRunning = true;
        const ids = members.map(s => s.characterId);
        const reserved = [];
        try {
            const fenced = await Promise.all(ids.map(id => EconomyCoordinator.fenceBot(id)));
            ids.forEach((id, i) => { if (fenced[i].ok) reserved.push(id); });
            if (fenced.some(r => !r.ok)) {
                this.lastClanWarFormation = { at: Date.now(), clanId: operation.clanId, reason: 'member_busy' };
                return null;
            }
            await LifeState.settleWrites(ids);
            const current = ids.map(id => LifeState.cachedState(id));
            if (!this.started || current.some(s => !s || s.party?.partyId || s.partyId
                || !require('../../Clan/ClanWarPolicy').available(s, Date.now()))) {
                this.lastClanWarFormation = { at: Date.now(), clanId: operation.clanId, reason: 'roster_changed' };
                return null;
            }
            const leader = PartyComposition.chooseLeader(current), timestamp = Date.now();
            const home = { ...operation, homeSpotId: leader.spotId, homeLoc: { ...leader.loc } };
            home.homeLoc = require('./ClanWarHome').point(home);
            if (!home.homeLoc) {
                this.lastClanWarFormation = { at: timestamp, clanId: operation.clanId, reason: 'home_unavailable' };
                return null;
            }
            const party = { partyId: `war_${timestamp.toString(36)}_${leader.characterId}`, leaderId: leader.characterId,
                memberIds: ids, spotId: leader.spotId, status: 'hot', startedAt: timestamp,
                roleCoverage: PartyComposition.roleCoverage(current), cohesion: 0.75, risk: 0.3,
                stats: { formedAt: timestamp, warOperation: home, memberGoals: current.map(PartyGoalPolicy.declaration) } };
            const result = await commitPartyMembership(party, current, { characterId: leader.characterId, eventType: 'clan_war_assembly',
                summary: 'Clan assembled a war party', meta: { operationId: operation.id, enemyClanId: operation.enemyClanId }, weight: 3, createdAt: timestamp });
            this.lastClanWarFormation = { at: timestamp, clanId: operation.clanId, reason: result.party ? 'formed' : result.reason || 'membership_refused' };
            return result.party || null;
        } finally {
            this.formationEnded(); release();
            reserved.forEach(id => EconomyCoordinator.releaseFence(id));
        }
    },

    economyWorkerSnapshot() {
        return EconomyCoordinator.snapshot();
    },

    summary() {
        return Status.summary();
    },

    logSummary(reason = 'summary') {
        // Detailed diagnostics gather separate per-actor counts.
        const summary = Config.developerDiagnostics ? this.summary() : { enabled: false,
            live: LifeState.everyState().length };
        const coordinator = summary.line ? null : EconomyCoordinator.snapshot();
        if (summary.line) console.info('BotPopulation :: %s %s', reason, summary.line);
        else console.info('BotPopulation :: %s %s %s', reason, Status.goalText({}, coordinator), Status.nearText(coordinator));
        invoke('Perf/LiveRecorder').recordSummary(reason, summary, () => coordinator || EconomyCoordinator.snapshot(),
            () => Status.vitals());
        return summary;
    }
};

PopulationService.arrivalPointForState = (state, spot) => SpotService.arrivalPointForState(state, spot);
PopulationService.partyLimitsForObjective = partyLimitsForObjective;
PopulationService.requiresClanEquipmentParty = requiresClanEquipmentParty;
PopulationService.partyObjectivesShareRoute = partyObjectivesShareRoute;

module.exports = PopulationService;
