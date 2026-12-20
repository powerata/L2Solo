const { speech: botText, intentText } = require('./BotSpeechLanguage');
const refreshPartyMemberships = require('../../World/PartyMembershipPublication');
const PartyRewardMath = invoke('GameServer/Actor/PartyRewardMath');

function isJoinRequest(text) {
    return /\b(?:can|could|may)\s+i\s+join(?:\s+(?:you\s+guys|you|(?:your|the|this)\s+(?:party|group|team)))?\b|\b(?:let|add|take|invite)\s+me\s+(?:join|into|to)\s+(?:your|the|this)\s+(?:party|group|team)\b|\bcan\s+i\s+party\s+with\s+you\b/i.test(intentText(text));
}

function actorId(subject) {
    return Number(subject?.actor?.fetchId?.() || subject?.characterId || subject?.id || 0);
}

function partyIdFor(target) {
    return String(target?.hotBackgroundPartyId || target?.party?.partyId
        || target?.coldLifeState?.party?.partyId || '');
}

function rejection(reason, extra = {}) {
    const replies = {
        player_unavailable: botText("I cannot add you while you are dead or offline."),
        player_party_not_empty: botText("You already have a bot party. Leave it before joining our hunt."),
        target_not_in_autonomous_party: botText("I am not in an autonomous party you can join."),
        party_not_available: botText("Our party is not available anymore."),
        invalid_party_roster: botText("There is no room in this party."),
        party_roster_changed: botText("Our roster changed while we were deciding. Ask again."),
        party_member_unavailable: botText("One of us is unavailable."),
        party_member_already_attached: botText("One of us already joined another leader."),
        party_special_operation: botText("We are committed to a special operation."),
        party_busy: botText("We are in the middle of a special operation. Ask again later."),
        level_mismatch: botText("The level spread is too wide for everyone to share experience, so we will pass."),
        relationship_hostile: botText("Someone in the party does not trust you enough to accept."),
        recently_abandoned: botText("Someone in the party remembers being abandoned. Not this time."),
        composition: botText("We need a different lineup for this spot."),
        party_changed: botText("The party changed while we were deciding. Ask again."),
        member_changed: botText("One of us changed state while we were deciding. Ask again."),
        party_membership_changed: botText("Our roster changed while we were deciding. Ask again."),
        persistence_failed: botText("We could not confirm the hunt. Ask again in a moment.")
    };
    return {
        ok: false,
        applied: false,
        reason,
        reply: replies[reason] || botText("We cannot accept you into this party right now."),
        ...extra
    };
}

function sameClanParty(playerSession, memberIds) {
    const clanId = Number(playerSession?.actor?.fetchClanId?.() || 0);
    if (!clanId) return false;
    const clan = invoke('GameServer/Clan/ClanService').findById(clanId);
    const clanMembers = new Set((clan?.members || []).map((member) => Number(member.id)));
    return memberIds.every((id) => clanMembers.has(Number(id)));
}

function activeCompetition(stats, timestamp = Date.now()) {
    const wait = stats?.coldCompetition?.wait;
    if (!wait) return false;
    const until = Number(wait.until || 0);
    return until <= 0 || until > timestamp;
}

function specialOperation(party, states) {
    const stats = party?.stats || {};
    const objective = stats.objective || {};
    if (stats.travel || stats.pvpEncounter || activeCompetition(stats) || stats.raidEncounter
        || stats.clanOperation || objective.sourceKind === 'raid' || objective.raidBossTemplateId
        || objective.kind === 'raid' || objective.kind === 'pvp') return true;
    return states.some((state) => {
        const member = state?.stats || {};
        return member.travel || member.pvpEncounter || activeCompetition(member) || member.supplyErrand
            || member.warehouseWorkflow || member.craftShop
            || ['dead', 'merchant', 'crafting', 'shopping', 'traveling', 'pk_hunting'].includes(state?.activity);
    });
}

async function evaluate(playerSession, party, states) {
    const actor = playerSession?.actor;
    if (!actor || actor.fetchIsOnline?.() === false || actor.isDead?.()) {
        return rejection('player_unavailable');
    }
    const Companion = invoke('GameServer/Bot/AI/PartyCompanionService');
    if (playerSession.playerClanParty || Companion.membersForLeader(playerSession).length > 0) {
        return rejection('player_party_not_empty');
    }
    if (require('../Population/HotPartyGuests').members(party).some(session => session.playerClanParty)) {
        return rejection('party_not_available');
    }
    const ids = (party?.memberIds || []).map(Number);
    if (!['active', 'hot'].includes(party?.status)) return rejection('party_not_available');
    if (ids.length < 2 || ids.length > Companion.MAX_COMPANIONS || new Set(ids).size !== ids.length) {
        return rejection('invalid_party_roster');
    }
    if (states.length !== ids.length || states.some((state) => !state || !ids.includes(Number(state.characterId))
        || state.party?.partyId !== party.partyId || Number(state.vitals?.hp || 0) <= 0)) {
        return rejection('party_roster_changed');
    }
    if (specialOperation(party, states)) return rejection('party_busy');

    const clanmate = sameClanParty(playerSession, ids);
    if (!clanmate) {
        const playerLevel = Number(actor.fetchLevel?.() || 1);
        const levels = [...states.map((state) => Number(state.level || 1)), playerLevel];
        if (PartyRewardMath.validMemberIndexes(levels).length !== levels.length) {
            return rejection('level_mismatch', { levels });
        }

        const InteractionMemory = invoke('GameServer/Social/InteractionMemoryRuntime');
        const BotSocialMemory = invoke('GameServer/Bot/AI/BotSocialMemory');
        const BotAvailability = invoke('GameServer/Bot/AI/BotAvailability');
        await InteractionMemory.ensureMany(ids);
        await Promise.all(states.map((state) => BotSocialMemory.load(playerSession, state)));
        for (const state of states) {
            const hotSession = invoke('GameServer/Bot/BotManager').findSessionById(Number(state.characterId));
            const availability = hotSession?.actor
                ? BotAvailability.evaluate(playerSession, hotSession, { loadMemory: false })
                : BotAvailability.evaluateState(playerSession, state, { loadMemory: false });
            const refusal = availability.relationshipReason || BotAvailability.socialRefusal(availability.memory)
                || (BotSocialMemory.recentlyAbandoned(availability.memory, Date.now()) ? 'recently_abandoned' : null);
            if (refusal) return rejection(refusal, { refusingMemberId: state.characterId });
        }
    }
    return { ok: true, reason: clanmate ? 'same_clan' : 'party_accepts', clanmate };
}

// Player requests and offers from a bot use the same live admission check.
// Nothing is reserved while the client is deciding. Recheck on acceptance.
async function check(playerSession, target, expected = null) {
    const Hunt = require('../../Clan/PlayerClanParty');
    const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
    const Life = invoke('GameServer/Bot/Population/BotLifeState');
    const partyId = partyIdFor(target);
    if (!partyId) return rejection('target_not_in_autonomous_party');
    const actor = playerSession?.actor;
    if (!actor || playerSession.characterLeaving || actor.isDead() || playerSession.activeTrade
        || playerSession.pendingActorTeleport || playerSession.playerAutopilot) return rejection('player_unavailable');
    const party = Parties.find(partyId);
    if (!party || !party.memberIds.includes(actorId(target)) || (expected && (expected.partyId !== partyId
        || expected.leaderId !== party.leaderId || expected.roster !== party.memberIds.join(',')))) return rejection('party_changed');
    if (!Hunt.hasRoom(party, 0)) return rejection('party_not_available');
    if (!invoke('GameServer/Bot/AI/PartyCompanionService').canJoinClanParty(playerSession)) return rejection('player_party_not_empty');
    const cold = party.status === 'active';
    const owner = cold ? null : Hunt.leader(party, 0);
    if (!cold && (!owner || owner.actor.isDead())) return rejection('party_not_available');
    const rosterKey = party.memberIds.join(',');
    const loot = Hunt.lootMode(party, owner);
    if (expected?.loot != null && expected.loot !== loot) return rejection('party_changed');
    const states = party.memberIds.map(id => Life.cachedState(id));
    const policy = await evaluate(playerSession, party, states);
    if (!policy.ok) return policy;
    if (playerSession.actor !== actor || playerSession.characterLeaving || Parties.find(partyId) !== party
        || party.memberIds.join(',') !== rosterKey || Hunt.lootMode(party, owner) !== loot
        || (cold ? party.status !== 'active' : Hunt.leader(party, 0) !== owner) || !Hunt.hasRoom(party, 0)
        || invoke('GameServer/Bot/Population/HotPartyLifecycle').pending.has(partyId)) return rejection('party_changed');
    const roster = cold ? null : invoke('GameServer/Bot/AI/HotBackgroundParty').roster(owner);
    const Admission = require('../Population/GuestPartyAdmission');
    if (!Admission.admit(party, Admission.liveState(playerSession), cold ? states : roster.map(Admission.liveState), Date.now(), true))
        return rejection('composition');
    return { ok: true, party, owner, roster, actor, rosterKey, loot };
}

async function request({ playerSession, target, source = 'player_request', expected = null } = {}) {
    try {
        let checked = await check(playerSession, target, expected);
        if (!checked.ok) return checked;
        // A listing or pending invitation never spawns the group. Once both
        // sides agree, publish it on its own ground, then verify the live roster.
        if (!checked.owner) {
            const { party, actor, rosterKey, loot } = checked;
            const snapshot = { partyId: party.partyId, leaderId: party.leaderId, roster: rosterKey, loot };
            const spawned = await invoke('GameServer/Bot/Population/HotPartyLifecycle').activate(party.partyId, 'party_invite');
            if (!spawned.ok || playerSession.actor !== actor || playerSession.characterLeaving) return rejection('party_changed');
            checked = await check(playerSession, target, snapshot);
            if (!checked.ok) return checked;
            if (!checked.owner) return rejection('party_not_available');
        }
        const { party, owner, actor, roster } = checked;
        const Hunt = require('../../Clan/PlayerClanParty');
        if (actor !== playerSession.actor || invoke('GameServer/Bot/Population/BackgroundPartyState').find(party.partyId) !== party
            || party.memberIds.join(',') !== checked.rosterKey || Hunt.leader(party, 0) !== owner
            || Hunt.lootMode(party, owner) !== checked.loot)
            return rejection('party_changed');
        const reply = Hunt.join(playerSession, null,
            { partyId: party.partyId, partyLeaderId: party.leaderId });
        if (playerSession.playerClanParty?.partyId !== party.partyId) return rejection('party_changed', { reply });
        const Social = invoke('GameServer/Bot/AI/BotSocialMemory');
        for (const bot of roster) if (!bot.playerAutopilot && !bot.playerClanParty)
            Social.recordEvent(playerSession, bot, 'party_formed', source);
        const replyText = Hunt.near(actor, owner.actor)
            ? botText("Welcome! Follow {0}, we are still hunting here.", owner.actor.fetchName())
            : botText("Meet our leader at {0}, {1}.", owner.actor.fetchLocX(), owner.actor.fetchLocY());
        return { ok: true, applied: true, reason: 'joined_hunt', partyId: party.partyId, reply: replyText };
    } catch (error) {
        utils.infoWarn('BotParty', 'join failed: %s', error.message);
        return rejection('persistence_failed');
    }
}

// Older saves may still contain an inherited roster. Only its release uses takeover ownership.
function restorationTarget(playerSession, companionSessions = []) {
    const playerId = actorId(playerSession);
    if (!playerId || companionSessions.length < 2) return null;
    const records = companionSessions.map((session) => session?.coldLifeState?.stats?.playerPartyTakeover);
    const partyId = String(records[0]?.partyId || '');
    if (!partyId || records.some((record) => (
        String(record?.partyId || '') !== partyId || Number(record?.playerId || 0) !== playerId
    ))) return null;
    return { partyId, playerId };
}

async function restoreAutonomousParty({ partyId, playerId, companionSessions = [], source = 'player_party_released' } = {}) {
    const ids = companionSessions.map((session) => actorId(session)).filter(Boolean);
    if (ids.length) await invoke('GameServer/Bot/Population/BotLifeState').settleWrites(ids);
    const restored = await invoke('Database').restoreTakenOverBackgroundParty({ partyId, playerId, source });
    if (!restored?.ok) return restored || { ok: false, reason: 'party_restore_failed' };

    const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
    const Life = invoke('GameServer/Bot/Population/BotLifeState');
    const party = Parties.acceptRow(restored.party);
    const states = restored.rows.map((row) => Life.acceptLifecycleRow(row));
    const statesById = new Map(states.map((state) => [Number(state.characterId), state]));
    const changedSessions = [];
    companionSessions.forEach((session) => {
        const id = actorId(session);
        const state = statesById.get(id);
        if (!state) return;
        session.coldLifeState = state;
        session.hotBackgroundPartyId = party.partyId;
        session.plan = 'hunting';
        session.backgroundPartyReturn = party.spotId
            ? { partyId: party.partyId, spotId: party.spotId }
            : undefined;
        changedSessions.push(session);
    });
    refreshPartyMemberships(changedSessions, invoke);
    changedSessions.forEach((session) => {
        if (session.actor) {
            invoke('GameServer/Bot/BotAI').wakeup(session, { urgent: true });
        }
    });
    if (invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics === true) console.info('BotParty :: restored autonomous party %s members=%d source=%s',
        party.partyId, party.memberIds.length, source);
    return { ok: true, reason: 'autonomous_party_restored', party, states };
}

module.exports = {
    request,
    check,
    evaluate,
    isJoinRequest,
    partyIdFor,
    activeCompetition,
    specialOperation,
    restorationTarget,
    restoreAutonomousParty
};
