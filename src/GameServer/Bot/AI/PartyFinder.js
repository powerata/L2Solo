'use strict';

const Policy = require('./PartyInvitationPolicy');
const Guests = require('../Population/HotPartyGuests');
const Travel = require('./PartyTravel');
const { speech: botText } = require('./BotSpeechLanguage');
const hunt = () => require('../../Clan/PlayerClanParty');
const parties = () => invoke('GameServer/Bot/Population/BackgroundPartyState');
const manager = () => invoke('GameServer/Bot/BotManager');
const response = () => invoke('GameServer/Network/Response');
const partyAI = () => invoke('GameServer/Bot/AI/PlayerPartyTakeover');
const companions = () => invoke('GameServer/Bot/AI/PartyCompanionService');
const role = actor => invoke('GameServer/Bot/AI/BotRoles').inferRole(actor);
const MINUTE = 60000;

function opening(party) {
    if (!party || !hunt().hasRoom(party, 0) || Guests.members(party).some(s => s.playerClanParty)) return null;
    const life = invoke('GameServer/Bot/Population/BotLifeState');
    const members = party.memberIds.map(id => life.cachedState(id));
    if (members.some(m => !m || m.vitals?.hp <= 0) || partyAI().specialOperation(party, members)) return null;
    const roles = members.map(m => m.party?.role || role(m)).concat(Guests.members(party).map(s => role(s.actor)));
    const need = ['healer', 'buffer', 'tank'].filter(r => !roles.includes(r));
    return { partyId: party.partyId, need, count: roles.length, capacity: Guests.capacity(party) };
}

function listing(candidate) {
    const session = candidate.session;
    const state = session ? Policy.stateOf(session) : candidate.state;
    const partyId = session?.hotBackgroundPartyId || state?.party?.partyId;
    if (partyId) {
        const party = parties().find(partyId);
        if (!party || party.leaderId !== Number(session?.actor.fetchId() ?? state.characterId)) return null;
        return opening(party);
    }
    if (!Policy.seeking(state, session)) return null;
    const goal = Policy.request(state)?.reason;
    return { goal: goal === 'craft_material' ? 'Materials' : goal === 'gear_acquisition' ? 'Gear' : 'Leveling' };
}

function note(candidate) {
    const ad = candidate.ad;
    const where = Policy.position(candidate.session || candidate.state);
    const title = ad.partyId ? 'Join ' + ad.count + '/' + ad.capacity + ' LF ' + (ad.need[0] || 'DD')
        : 'LFP ' + ad.goal;
    if (!Number.isFinite(where?.locX) || !Number.isFinite(where?.locY)) return title;
    const location = title + ' @ ' + Math.round(where.locX) + ', ' + Math.round(where.locY);
    const area = invoke('GameServer/World/WorldAreaCatalog').resolve(where)?.name;
    return area && location.length + area.length + 3 <= 64 ? location + ' - ' + area : location;
}

function status(session) {
    const search = session.partySearch;
    return search?.off ? 'Invites off. Type .lfp to look for a party.'
        : search?.until > Date.now() ? 'Looking for a party worldwide. Type .lfp off to stop.'
            : 'Type .lfp to seek a party worldwide or .lfp off to mute.';
}

function stop(session) {
    clearInterval(session.partySearch?.timer);
    delete session.partySearch;
    if (session.pendingPartyInvite?.hunt) session.pendingPartyInvite = null;
}

function start(session) {
    stop(session);
    const search = session.partySearch = { actor: session.actor, next: 0, index: 0, until: 0, repeats: new Map() };
    search.timer = setInterval(() => tick(session), 15000);
    search.timer.unref();
    return search;
}

function command(session, off = false) {
    const search = session.partySearch?.actor === session.actor ? session.partySearch : start(session);
    if (!off && !(search.until > Date.now())) search.next = 0;
    search.off = off;
    search.until = off ? 0 : Date.now() + 15 * MINUTE;
    if (off && session.pendingPartyInvite?.hunt) session.pendingPartyInvite = null;
    session.dataSendToMe(response().systemMessage.text(status(session)));
    if (!off) tick(session);
}

function free(session, search) {
    const actor = session.actor;
    return session.partySearch === search && actor === search.actor && !search.off && !session.characterLeaving
        && !session.playerAutopilot && !session.activeTrade && !session.pendingActorTeleport && !session.pendingPartyInvite
        && actor.fetchIsOnline() && !actor.isDead() && !actor.state?.fetchHits?.() && !actor.state?.fetchCasts?.()
        && !session.pvpDefense && companions().canJoinClanParty(session);
}

function groups(session, worldwide = false) {
    const here = Travel.point(session.actor);
    const local = Travel.localTo(here);
    const life = invoke('GameServer/Bot/Population/BotLifeState');
    const candidates = [];
    for (const party of parties().admitted()) {
        const owner = party.status === 'hot' ? hunt().leader(party, 0) : life.cachedState(party.leaderId);
        if (!owner || owner.actor?.isDead() || owner.playerAutopilot || owner.playerClanParty || owner.partyCompanion) continue;
        const where = Policy.position(owner);
        if (!where || (!worldwide && !local(where))) continue;
        const ad = opening(party);
        if (ad) candidates.push({ owner, party, ad, where, distance: Math.hypot(here.locX - where.locX, here.locY - where.locY) });
    }
    return candidates;
}

function nearest(session) {
    const actor = session.actor;
    const selected = Number(actor.fetchDestId?.() || 0);
    const candidates = groups(session);
    return (candidates.find(c => c.party.memberIds.includes(selected))
        || candidates.sort((a, b) => a.distance - b.distance)[0])?.owner;
}

async function offer(session, search, now) {
    const seeking = search.until > now;
    const playerRole = role(session.actor);
    for (const [id, until] of search.repeats) if (now >= until) search.repeats.delete(id);
    const candidates = groups(session, seeking).filter(({ owner, party, ad }) =>
        !search.repeats.has(party.partyId) && (seeking || ad.need.includes(playerRole))
        && Math.abs(session.actor.fetchLevel() - (owner.actor?.fetchLevel() ?? owner.level)) <= 4)
        .sort((a, b) => a.distance - b.distance);
    if (!candidates.length) return;
    // At most one full economic review per search tick, even in a crowded camp.
    const { owner, party, ad, where } = candidates[search.index++ % candidates.length];
    const expected = { partyId: party.partyId, leaderId: party.leaderId, roster: party.memberIds.join(',') };
    const checked = await partyAI().check(session, owner, expected);
    if (!checked.ok || !free(session, search) || (owner.actor && checked.owner !== owner) || checked.party !== party) return;
    const current = Policy.position(owner) || where;
    const nearby = Travel.together(Travel.point(session.actor), current);
    if (!nearby && search.until <= now) return;
    const loot = checked.loot;
    expected.loot = loot;
    session.pendingPartyInvite = { hunt: expected, owner, actor: session.actor, loot, expiresAt: now + 30000 };
    search.repeats.set(party.partyId, now + 10 * MINUTE);
    search.next = now + (seeking ? MINUTE : 5 * MINUTE);
    const message = ad.need.includes(playerRole)
        ? botText("We need a {0}. Want to hunt with us? We have {1} of {2}.", botText(playerRole), ad.count, ad.capacity)
        : botText("Saw you looking for a party. Want to hunt here with us?");
    const invite = message + (nearby ? '' : ' ' + botText("Meet our leader at {0}, {1}.", current.locX, current.locY));
    if (owner.actor) manager().botTell(owner, session, invite);
    else invoke('GameServer/World/World').coldBotTell(session, owner, invite);
    session.dataSendToMe(response().askForTeamUp(owner.actor?.fetchName() ?? owner.name, loot));
}

async function answer(session, pending, accepted, now = Date.now()) {
    if (!accepted || pending.actor !== session.actor || pending.expiresAt <= now || session.characterLeaving) return false;
    const party = parties().find(pending.hunt.partyId);
    if (!party || pending.hunt.leaderId !== party.leaderId || pending.loot !== hunt().lootMode(party,
        party.status === 'hot' ? hunt().leader(party, 0) : null)) {
        session.dataSendToMe(response().systemMessage.text('That party changed while you were deciding.'));
        return false;
    }
    const result = await partyAI().request({ playerSession: session, target: pending.owner, expected: pending.hunt, source: 'bot_invite' });
    if (session.actor !== pending.actor || session.characterLeaving) return false;
    if (result.ok && session.partySearch) session.partySearch.until = 0;
    session.dataSendToMe(response().systemMessage.text(result.reply));
    return result.ok;
}

async function tick(session, now = Date.now()) {
    const search = session.partySearch;
    if (!search || search.busy) return;
    if (!session.actor || session.actor !== search.actor || session.socket?.destroyed) return stop(session);
    search.busy = true;
    try {
        if (session.pendingPartyInvite?.hunt && session.pendingPartyInvite.expiresAt <= now) session.pendingPartyInvite = null;
        if (session.playerClanParty || companions().membersForLeader(session).length) {
            search.until = 0;
            if (session.pendingPartyInvite?.hunt) session.pendingPartyInvite = null;
            require('./PlayerHuntReview').review(session, now);
        } else if (now >= search.next && free(session, search)) {
            search.next = now + (search.until > now ? 15000 : MINUTE);
            await offer(session, search, now);
        }
    } catch (error) {
        utils.infoWarn('PartyFinder', 'could not review nearby hunt: %s', error.message);
    } finally { search.busy = false; }
}

module.exports = { listing, note, nearest, status, command, start, stop, tick, answer };
