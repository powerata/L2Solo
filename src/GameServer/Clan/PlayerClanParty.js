'use strict';

// A clanmate joins the live hunt, never the persisted bot roster. Going back
// to the character screen, leaving the clan or losing the leader ends the visit.
const Guests = require('../Bot/Population/HotPartyGuests');
const Parties = require('../Bot/Population/BackgroundPartyState');
const Rewards = require('../Actor/PartyRewardMath');
const Response = require('../Network/Response');
const World = invoke('GameServer/World/World');
const hot = () => invoke('GameServer/Bot/AI/HotBackgroundParty');
const companions = () => invoke('GameServer/Bot/AI/PartyCompanionService');

function leader(party, clanId) {
    const current = World.registeredActorById(party.leaderId);
    if (!current?.actor || current.session?.actor !== current.actor || current.session.hotBackgroundPartyId !== party.partyId ||
        Number(current.actor.fetchClanId()) !== clanId || !current.actor.fetchIsOnline()) return null;
    return current.session;
}

function near(actor, other) {
    return Math.hypot(actor.fetchLocX() - other.fetchLocX(), actor.fetchLocY() - other.fetchLocY()) <= 2500 &&
        Math.abs(actor.fetchLocZ() - other.fetchLocZ()) < 500;
}

function hasRoom(party, clanId) {
    return Guests.acceptsGuests(party, clanId) && party.memberIds.length + Guests.members(party).length < Guests.capacity(party);
}

function listings(actor, clan) {
    const leaders = new Map(clan.members.map(member => [member.id, member]));
    const result = [];
    for (const party of Parties.admitted()) {
        const owner = leaders.get(party.leaderId);
        if (!owner || !hasRoom(party, clan.id)) continue;
        const live = party.status === 'hot' && leader(party, clan.id);
        const nearby = Boolean(live && near(actor, live.actor));
        const loc = live ? { locX: live.actor.fetchLocX(), locY: live.actor.fetchLocY() }
            : invoke('GameServer/Bot/Population/BotLifeState').cachedState(owner.id)?.loc;
        const war = party.stats?.warOperation;
        const spotId = war?.targetSpotId || party.spotId;
        const spot = spotId && (invoke('GameServer/Bot/AI/SpotService').findById(spotId)
            || invoke('GameServer/Bot/Population/SpotProfiles').findById(spotId));
        const task = war ? war.kind === 'guard_spot' ? 'Guard' : 'Attack'
            : party.stats?.objective?.clanGoalKey || party.stats?.clanOperation ? 'Clan objective' : 'Hunt';
        result.push({ partyId: party.partyId, leaderId: owner.id, name: owner.name, level: owner.level, nearby,
            place: task + (spot?.name ? ' - ' + spot.name : ''), loc: loc || war?.targetLoc || spot?.center,
            mode: party.stats?.agreement?.mode || 'party rules' });
    }
    return result.sort((a, b) => Number(b.nearby) - Number(a.nearby) || a.name.localeCompare(b.name));
}

function leave(session, { rebuildWindow = true, reason } = {}) {
    const guest = session.playerClanParty;
    if (!guest) return false;
    clearInterval(guest.timer);
    Guests.detach(session);
    delete session.playerClanParty;
    World.refreshPartyMemberships([session]);
    if (rebuildWindow && !session.characterLeaving && session.actor === guest.actor && session.actor.fetchIsOnline()) {
        session.dataSendToMe(Response.partySmallWindowDeleteAll());
        if (reason) session.dataSendToMe(Response.systemMessage.text(reason));
    }
    return true;
}

function refresh(session, expected = session.playerClanParty) {
    if (!expected || session.playerClanParty !== expected) return;
    const party = Parties.find(expected.partyId);
    const owner = party && leader(party, expected.clanId);
    const group = owner && hot().roster(owner);
    if (!group || !group.includes(session) || !group.includes(owner)) {
        return leave(session, { reason: 'Your clan party is no longer available.' });
    }
    if (near(session.actor, owner.actor)) expected.awaySince = 0;
    else if (!expected.awaySince) expected.awaySince = Date.now();
    else if (Date.now() - expected.awaySince >= 60000) {
        return leave(session, { reason: 'You fell behind your party.' });
    }
    // BotAI normally stamps deathTimerStart. A player has no bot tick, so
    // keep the rescue timeout here without automating the player's respawn.
    if (session.actor.isDead()) expected.fallenAt ||= Date.now();
    else expected.fallenAt = 0;
    const actors = group.filter(member => member !== session).map(member => member.actor);
    const agreement = party.stats?.agreement;
    const spoil = agreement?.spoil === 'spoiler' ? 0 : 1;
    const distribution = agreement?.mode === 'turn' ? 3 + spoil
        : agreement?.mode === 'random' ? 1 + spoil : companions().distributionForLeader(owner);
    const signature = [distribution, ...actors.map(actor => actor.fetchId())].join(',');
    if (expected.signature !== signature) {
        expected.signature = signature;
        session.dataSendToMe(Response.partySmallWindowDeleteAll());
        session.dataSendToMe(Response.partySmallWindowAll(expected.leaderId, distribution, actors));
        for (const { actor } of group) session.dataSendToMe(Response.partySpelled.fromActor(actor));
    } else {
        for (const actor of actors) session.dataSendToMe(Response.partySmallWindowUpdate(actor));
    }
    session.dataSendToMe(Response.partyMemberPosition(group.map(member => member.actor)));
}

function join(session, clan, { partyId, partyLeaderId: leaderId }) {
    const actor = session.actor;
    const party = Parties.find(partyId);
    if (!actor || session.characterLeaving || session.playerAutopilot || !actor.fetchIsOnline() || actor.isDead() ||
        session.pendingActorTeleport || session.activeTrade || Number(actor.fetchClanId()) !== clan.id ||
        !clan.members.some(member => member.id === actor.fetchId()) ||
        !clan.members.some(member => member.id === leaderId)) return 'You cannot join this hunt.';
    if (!companions().canJoinClanParty(session)) return 'Leave your current party first.';
    if (party?.status !== 'hot' || party.leaderId !== leaderId || !hasRoom(party, clan.id) ||
        invoke('GameServer/Bot/Population/HotPartyLifecycle').pending.has(partyId) ||
        invoke('GameServer/Bot/AI/PlayerPartyTakeover').pending.has(partyId)) return 'This party is no longer available.';
    const owner = leader(party, clan.id);
    if (!owner || owner.actor.isDead() || !near(actor, owner.actor)) return 'Meet the party leader on the hunting ground.';
    const members = hot().roster(owner);
    const levels = [...members.map(member => member.actor.fetchLevel()), actor.fetchLevel()];
    if (members.length !== party.memberIds.length + Guests.members(party).length || !members.includes(owner))
        return 'The party is regrouping.';
    if (Rewards.validMemberIndexes(levels).length !== levels.length) return 'The level gap prevents shared experience.';

    const guest = session.playerClanParty = { actor, clanId: clan.id, partyId, leaderId };
    if (!Guests.attach(party, session)) {
        delete session.playerClanParty;
        return 'This party has no room.';
    }
    World.refreshPartyMemberships([session]);
    const update = () => {
        try { refresh(session, guest); }
        catch (error) {
            if (session.playerClanParty === guest) leave(session, { rebuildWindow: false });
            utils.infoWarn('Clan', 'party roster update failed: %s', error.message);
        }
    };
    guest.timer = setInterval(update, 1000);
    guest.timer.unref();
    update();
    return session.playerClanParty === guest ? 'You joined the hunt. Follow ' + owner.actor.fetchName() + '.' : 'The party has disbanded.';
}

function chat(session, data) {
    const party = Parties.find(session.playerClanParty?.partyId);
    const guests = Guests.members(party);
    if (!guests.includes(session)) return;
    const packet = Response.speak(session.actor, data);
    for (const member of guests) if (member.playerClanParty) member.dataSendToMe(packet);
}

module.exports = { join, leave, listings, refresh, chat };
