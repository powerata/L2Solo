'use strict';

const Database = invoke('Database');
const Response = require('../Network/Response');
const Clans = require('./ClanService');
const Invites = require('./ClanInviteService');
const Rules = require('./ClanRules');
const Policy = require('./ClanSimulationPolicy');
const Social = require('./ClanSocialPolicy');
const Config = require('./ClanSimulationConfig');
const Party = require('./PlayerClanParty');
const UI = require('./PlayerClanWindow');

const OFFER_MS = 5 * 60 * 1000;
const OFFER_INTERVAL_MS = 60 * 60 * 1000;
const failures = {
    unavailable: 'This clan is not recruiting now.',
    stale_leader: 'The clan leadership has changed.',
    already_member: 'You already belong to a clan.',
    cooldown: 'A clan penalty prevents you from joining now.',
    full: 'The remaining places are filled or reserved.',
    reputation: 'The clan remembers your actions against its members.'
};

function active(session, actor) {
    return Config.enabled && actor && session.actor === actor && actor.fetchIsOnline() && !session.characterLeaving &&
        !session.playerAutopilot && !Invites.isBotSession(session);
}

function reputation(actor, clanId, at) {
    const row = require('./ClanSocialRuntime').view.indexes.get(clanId)?.get('character:' + actor.fetchId());
    return Social.relation(row, at);
}

function leaderOf(clan) {
    return clan.members.find(member => member.id === clan.leaderId);
}

function decision(actor, clan, state, at) {
    if (actor.fetchClanId()) return failures.already_member;
    if (actor.fetchClanJoinExpiryTime() > at || clan.charPenaltyExpiryTime > at) return failures.cooldown;
    if (!leaderOf(clan) || clan.dissolvingExpiryTime) return failures.unavailable;
    const reserved = require('./ClanRosterDemand').reservedSlots(state, clan.members.map(member => member.id));
    if (clan.members.length + reserved >= Rules.memberLimit(clan.level)) return failures.full;
    const relation = reputation(actor, clan.id, at);
    if (relation?.discipline?.banUntil > at || relation?.discipline?.stage === 'expulsion_pending' ||
        relation?.trust < -3 || relation?.hostility >= 10) return failures.reputation;

    // A leader can take a less experienced recruit to cover a missing role
    // or after the clan has actually hunted with them.
    const role = Policy.rosterRole({ classId: actor.fetchClassId() });
    const needed = Policy.rosterNeeds(clan.members)[role];
    const average = clan.members.reduce((sum, member) => sum + member.level, 0) / clan.members.length;
    const gap = { domination: 6, progress: 10, wealth: 12, community: 16 }[require('./ClanOutlook').of(clan)];
    const minimum = Math.ceil(average) - gap - (needed ? 5 : 0) - (relation?.trust >= 1 ? 5 : 0);
    if (actor.fetchLevel() < minimum) return 'We need more experience. Apply again at level ' + minimum + '.';
    return null;
}

function offerTo(session, clan, at) {
    session.nativeClanOffer = { actor: session.actor, clanId: clan.id, leaderId: clan.leaderId, expiresAt: at + OFFER_MS };
    session.nativeClanNextOffer = at + OFFER_INTERVAL_MS;
}

function offerFor(session, now) {
    const offer = session.nativeClanOffer;
    if (offer && (session.actor !== offer.actor || offer.actor.fetchClanId() || offer.expiresAt <= now ||
        Clans.findById(offer.clanId)?.leaderId !== offer.leaderId)) delete session.nativeClanOffer;
    return session.nativeClanOffer;
}

async function tick(at = Date.now()) {
    if (!Config.enabled) return;
    await require('./ClanPlayerEquipment').tick(at);
    const candidates = [], members = [];
    for (const session of invoke('GameServer/World/World').user.sessions) {
        const actor = session.actor;
        if (!actor || Invites.isBotSession(session) || !active(session, actor)) continue;
        if (actor.fetchClanId()) {
            members.push({ session, actor, clanId: actor.fetchClanId() });
            continue;
        }
        delete session.nativeClanReport;
        if (actor.fetchClanJoinExpiryTime() > at || session.pendingClanInvite || session.nativeClanNextOffer > at ||
            offerFor(session, at) || session.nativeClanBusy) continue;
        const known = Clans.all().map(clan => ({ clan, trust: reputation(actor, clan.id, at)?.trust || 0 }))
            .filter(entry => entry.trust >= 0.9).sort((a, b) => b.trust - a.trust);
        if (known.length) candidates.push({ session, actor, known });
    }
    if (!candidates.length && !members.length) return;
    const states = await autonomousStates(candidates.length ? null : members.map(m => m.clanId));
    const arrivals = members.filter(({ session, actor, clanId }) => session.nativeClanReport?.actor !== actor
        || session.nativeClanReport.clanId !== clanId).map(({ actor }) => actor.fetchId());
    const reserved = arrivals.length && Database.isReady() ? await Database.execute([
        `SELECT DISTINCT characterId,clanId FROM clan_gear_offers
         WHERE expiresAt>? AND characterId IN (SELECT value FROM json_each(?))`, [at, JSON.stringify(arrivals)]
    ], 'clan-gear:login') : [];
    for (const { session, actor, clanId } of members) {
        const clan = Clans.findById(clanId);
        if (clan && states.has(clanId) && active(session, actor) && actor.fetchClanId() === clanId
            && Clans.clanOfMember(actor.fetchId()) === clan) {
            const gear = reserved.some(row => row.characterId === actor.fetchId() && row.clanId === clanId);
            require('./PlayerClanReport').notify(session, clan, states.get(clanId), gear);
        }
    }
    for (const { session, actor, known } of candidates) {
        if (!active(session, actor) || session.nativeClanBusy || session.pendingClanInvite || session.nativeClanNextOffer > at) continue;
        const choice = known.find(({ clan }) => states.has(clan.id) && Clans.findById(clan.id) === clan &&
            !decision(actor, clan, states.get(clan.id), at));
        if (!choice) continue;
        const { clan } = choice;
        offerTo(session, clan, at);
        const leader = leaderOf(clan);
        const text = require('../Bot/AI/BotSpeechLanguage').speech(
            'We remember your help. Join {0}? Type .clan to answer within five minutes.', clan.name);
        session.dataSendToMe(Response.speak({ fetchId: () => leader.id, fetchName: () => leader.name }, { kind: 2, text }));
    }
}

async function autonomousStates(ids = null) {
    const rows = await Database.fetchClanSimulationClans(ids);
    return new Map(rows.filter(row => row.mode === 'autonomous').map(row => [Number(row.clanId), row.state]));
}

async function accept(session, actor, clan, offer) {
    const member = { id: actor.fetchId(), name: actor.fetchName(), level: actor.fetchLevel(),
        classId: actor.fetchClassId() };
    const result = await Database.joinPlayerToAutonomousClan({ clanId: clan.id, characterId: member.id,
        expectedLeaderId: offer.leaderId,
        validate: () => active(session, actor) && !actor.fetchClanId() && offerFor(session, Date.now()) === offer });
    if (session.nativeClanOffer === offer) delete session.nativeClanOffer;
    if (!result.ok) return failures[result.code] || failures.unavailable;
    const current = active(session, actor);
    const joined = Clans.publishPlayerJoin(clan.id, member, current ? actor : null);
    if (joined) Invites.notifyJoined(current ? session : null, actor, joined, joined.members.find(m => m.id === member.id));
    return 'You joined ' + clan.name + '.';
}

async function run(session, action, board) {
    const actor = session.actor;
    if (!active(session, actor) || session.nativeClanBusy) {
        board?.line(Config.enabled ? 'Clan actions are busy. Try again.' : 'Bot clans are disabled.');
        return board?.send();
    }
    session.nativeClanBusy = actor;
    delete session.nativeClanWindow;
    try {
        const now = Date.now();
        const offer = offerFor(session, now);
        const ownId = Number(actor.fetchClanId());
        const id = action.clanId || (action.kind === 'open' && (action.name ? Clans.findByName(action.name)?.id : ownId || offer?.clanId));
        const states = await autonomousStates();
        if (!active(session, actor) || board && !board.current()) return;
        const clans = Clans.all().filter(clan => states.has(clan.id)).sort((a, b) => a.name.localeCompare(b.name));
        const clan = clans.find(entry => entry.id === id);
        if (!clan) {
            return UI.list(session, clans, action.page, action.name ? 'No such autonomous clan.' : '', offer, board);
        }
        let message = '';
        const own = ownId === clan.id && Number(actor.fetchClanId()) === ownId;
        if (action.leaderId && action.leaderId !== clan.leaderId) message = failures.stale_leader;
        else if (own && action.kind.startsWith('gear')) {
            return await require('./ClanPlayerEquipment').show(session, clan, states.get(id), action, board);
        } else if (action.kind === 'apply') {
            message = decision(actor, clan, states.get(id), Date.now());
            if (!message) offerTo(session, clan, Date.now());
        } else if (action.kind === 'accept' || action.kind === 'decline') {
            if (!offer || offer.clanId !== id || action.offer !== offerFor(session, Date.now())) message = 'The offer has expired.';
            else if (action.kind === 'decline') {
                delete session.nativeClanOffer;
                message = 'You declined the offer.';
            } else message = await accept(session, actor, clan, offer);
        } else if (own && action.kind === 'confirmLeave') {
            return UI.confirmLeave(session, clan, board);
        } else if (own && action.kind === 'leave') {
            const result = await invoke('GameServer/Network/Request/RequestWithdrawalPledge')(session);
            if (!active(session, actor)) return;
            if (result.ok) return UI.list(session, clans, 0, 'You left ' + clan.name + '. The 24-hour penalty has started.', null, board);
            message = 'You cannot leave the clan now.';
        } else if (own && action.kind === 'joinParty') message = Party.join(session, clan, action);
        else if (own && action.kind === 'leaveParty' && session.playerClanParty === action.guest) Party.leave(session);

        if (!active(session, actor)) return;
        if (own && action.kind === 'report') return UI.report(session, clan, action.page, board);
        UI.detail(session, Clans.findById(id) || clan, states.get(id), {
            board, message, offer: offerFor(session, Date.now()), page: action.page,
            relation: reputation(actor, id, Date.now()) });
    } catch (error) {
        utils.infoWarn('Clan', 'player clan action %s failed: %s', action.kind, error.message);
        if (board) {
            board.line('Clan information unavailable. Try again.');
            return board.send();
        }
        if (active(session, actor)) session.dataSendToMe(Response.systemMessage.text('Clan information unavailable. Try .clan again.'));
    } finally {
        if (session.nativeClanBusy === actor) delete session.nativeClanBusy;
    }
}

function open(session, name) {
    return run(session, { kind: 'open', name });
}

function bypass(session, parts) {
    const view = session.nativeClanWindow;
    if (parts.length !== 3 || !view || view.actor !== session.actor || String(view.revision) !== parts[1] ||
        !/^\d+$/.test(parts[2]) || !view.actions[parts[2]]) return;
    return run(session, view.actions[parts[2]]);
}

module.exports = { open, tick, bypass, run };
