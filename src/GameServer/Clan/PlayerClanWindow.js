'use strict';

const Response = require('../Network/Response');
const Rules = require('./ClanRules');
const Outlook = require('./ClanOutlook');
const Party = require('./PlayerClanParty');

const outlooks = {
    domination: 'Domination - control hunting grounds and push out rivals.',
    wealth: 'Wealth - grow the treasury through trade and hunting.',
    progress: 'Progress - raise the clan level and improve equipment.',
    community: 'Community - recruit and support fellow members.'
};

function html(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function windowFor(session, clan, board) {
    if (board) return { ...board, link(label, kind, options = {}) {
        board.link(label, { kind: 'clan', request: { kind, clanId: clan?.id, leaderId: clan?.leaderId, ...options } });
    } };
    const actions = [];
    const revision = session.nativeClanRevision = (session.nativeClanRevision || 0) + 1;
    const lines = [];
    return {
        line: text => lines.push(html(text)),
        title: text => lines.push('<font color="LEVEL">' + html(text) + '</font>'),
        link(label, kind, options = {}) {
            actions.push({ kind, clanId: clan?.id, leaderId: clan?.leaderId, ...options });
            lines.push('<a action="bypass -h player-clan ' + revision + ' ' + (actions.length - 1) + '">' + html(label) + '</a>');
        },
        send() {
            session.nativeClanWindow = { actor: session.actor, revision, actions };
            session.dataSendToMe(Response.npcHtml(0, '<html><title>Clans</title><body>' + lines.join('<br1>') + '</body></html>'));
        }
    };
}

function pages(view, entries, page, size, kind, render) {
    const total = Math.ceil(entries.length / size);
    const index = Math.min(page || 0, Math.max(0, total - 1));
    entries.slice(index * size, (index + 1) * size).forEach(render);
    if (index > 0) view.link('Previous', kind, { page: index - 1 });
    if (index + 1 < total) view.link('Next', kind, { page: index + 1 });
}

function list(session, clans, page, message, offer, board) {
    const view = windowFor(session, null, board);
    if (message) view.title(message);
    const own = clans.find(clan => clan.id === Number(session.actor.fetchClanId()));
    const invited = clans.find(clan => clan.id === offer?.clanId);
    if (own) view.link('My clan - ' + own.name, 'detail', { clanId: own.id });
    if (invited) view.link('Invitation from ' + invited.name, 'detail', { clanId: invited.id });
    view.title('Independent clans');
    view.line('Use .clan with a clan name to open its page.');
    if (!clans.length) view.line('No clans have formed yet.');
    pages(view, clans, page, 8, 'list', clan => {
        view.link(clan.name + ' - Lv. ' + clan.level + ' - ' + Outlook.of(clan) + ' (' + clan.members.length +
            '/' + Rules.memberLimit(clan.level) + ')', 'detail', { clanId: clan.id });
    });
    view.send();
}

function progress(entry) {
    return entry.required > 0 ? ' (' + Number(entry.progress || 0).toLocaleString('en-US') + '/' +
        Number(entry.required).toLocaleString('en-US') + ')' : '';
}

function goals(view, clan, state, own) {
    const strategy = require('./ClanStrategyPolicy').active({ state });
    if (strategy) view.title(require('./ClanStrategyPolicy').LABELS[strategy.objective] + progress(strategy));
    const goal = state.goal;
    if (goal) {
        const name = require('./PlayerClanReport').goalName(goal, clan.level);
        view.line(name + progress(goal) + ' - ' + goal.status);
    } else if (!strategy) view.line('The leader is choosing the next goal.');
    if (!own) return;
    if (clan.level >= 1) view.line('Deposit Adena and materials with a Warehouse Keeper using the clan warehouse.');
    else view.line('Hunt together. Clan warehouse deposits unlock at clan level 1.');
    if (goal?.target?.itemName && goal.status !== 'completed') view.line('Needed - ' + goal.target.itemName);
    const status = require('./PlayerClanReport').status(clan);
    const place = status.place;
    if (place) {
        view.title(place.name + ' - ' + place.status);
        if (place.netPerHour > 0) view.line('Estimated net Adena/hour ' + place.netPerHour.toLocaleString('en-US'));
        view.line('Our fighters ' + place.members + ' / Rivals ' + place.rivals);
    }
    if (status.operation) view.title(status.operation.text);
    if (status.wars.length) view.line('Wars and declarations - ' + status.wars.length);
    view.link('Field report', 'report');
}

function hunting(view, session, clan, page) {
    view.title('Clan parties');
    if (session.playerClanParty) {
        const guest = session.playerClanParty;
        const name = clan.members.find(m => m.id === guest.leaderId)?.name;
        view.line(name ? 'Led by ' + name + '. Follow the leader.' : 'You are hunting with another group.');
        view.link('Leave party', 'leaveParty', { guest });
        return;
    }
    const parties = Party.listings(session.actor, clan);
    if (!parties.length) view.line('No parties have space right now.');
    else view.line('Meet the leader and refresh to join.');
    pages(view, parties, page, 4, 'detail', party => {
        view.line(party.name + ' Lv. ' + party.level + ' - ' + party.place + ' - ' + party.mode);
        if (party.loc) view.line('Meet at ' + Math.round(party.loc.locX) + ', ' + Math.round(party.loc.locY));
        if (party.nearby) view.link('Join ' + party.name, 'joinParty', { partyId: party.partyId, partyLeaderId: party.leaderId });
    });
}

function detail(session, clan, state, { board, message, offer, page, relation }) {
    const view = windowFor(session, clan, board);
    const own = Number(session.actor.fetchClanId()) === clan.id;
    if (message) view.title(message);
    view.title(clan.name + ' - Lv. ' + clan.level);
    const reserved = require('./ClanRosterDemand').reservedSlots(state, clan.members.map(member => member.id));
    view.line('Leader ' + (clan.members.find(member => member.id === clan.leaderId)?.name || '?') + ' - Members ' +
        clan.members.length + '/' + Rules.memberLimit(clan.level) + (reserved ? ' (' + reserved + ' reserved)' : ''));
    if (clan.allyName) view.line('Alliance - ' + clan.allyName);
    view.line(outlooks[Outlook.of(clan)]);
    if (relation?.discipline && ['warned', 'probation'].includes(relation.discipline.stage)) {
        view.title('Discipline - ' + relation.discipline.stage);
    }
    goals(view, clan, state, own);
    if (own) {
        view.link('Equipment', 'gear');
        hunting(view, session, clan, page);
        view.link('Refresh', 'detail', { page });
        view.link('Leave clan', 'confirmLeave');
    } else if (!session.actor.fetchClanId()) {
        if (offer?.clanId === clan.id) {
            view.title('The leader invites you to join.');
            view.link('Accept invitation', 'accept', { offer });
            view.link('Decline invitation', 'decline', { offer });
        } else view.link('Apply to join', 'apply');
    }
    view.link('All clans', 'list', { clanId: null, leaderId: null });
    view.send();
}

function report(session, clan, page, board) {
    const view = windowFor(session, clan, board);
    const status = require('./PlayerClanReport').status(clan);
    view.title(clan.name + ' - Field report');
    const places = require('./ClanTerritory').summaries(clan.id);
    if (!places.length) view.line('No hunting ground under watch.');
    for (const p of places.slice(0, 6)) {
        view.line(p.name + ' - ' + p.status + ' - ' + p.members + ' of us, ' + p.rivals + ' rivals');
    }
    if (places.length > 6) view.line('Other hunting grounds - ' + (places.length - 6));
    if (!status.operations.length) view.line('No clan combat party deployed.');
    for (const order of status.operations) {
        view.title(order.text);
        view.line(order.detail);
    }
    if (status.partners.length) view.line('Allies - ' + status.partners.join(', '));
    view.title('Wars and declarations');
    if (!status.wars.length) view.line('No active declarations.');
    pages(view, status.wars, page, 7, 'report', row => view.line(row));
    view.line('Only a mutual war changes the usual PK rules.');
    view.link('Refresh report', 'report', { page });
    view.link('Goals and parties', 'detail');
    view.send();
}

function confirmLeave(session, clan, board) {
    const view = windowFor(session, clan, board);
    view.title('Leave ' + clan.name + '?');
    view.line('You will be unable to join a clan for 24 hours.');
    view.line('All borrowed equipment will return to the clan warehouse.');
    view.link('Confirm withdrawal', 'leave');
    view.link('Cancel', 'detail');
    view.send();
}

module.exports = { list, detail, report, confirmLeave, windowFor, pages };
