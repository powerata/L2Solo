'use strict';
const Territory = require('./ClanTerritory');
const Clans = require('./ClanService');
const Parties = require('../Bot/Population/BackgroundPartyState');

function goalName(goal, level) {
    if (goal.target?.itemName) return goal.target.itemName;
    if (goal.plan?.kind === 'alliance_trial') return 'Proof of Alliance';
    if (goal.type === 'level') return (level < 2 ? 'Adena for clan level ' : 'Clan level ') + goal.target?.level;
    return String(goal.plan?.kind || goal.type || 'Clan objective').replace(/_/g, ' ');
}

function operation(clan) {
    const party = Parties.admitted().find(p => p.stats?.warOperation?.clanId === clan.id);
    if (!party) return null;
    const op = party.stats.warOperation;
    const name = clan.members.find(m => m.id === party.leaderId)?.name || 'Clan party';
    const enemy = Clans.findById(op.enemyClanId);
    const task = op.kind === 'guard_spot' ? 'Guard' : op.kind === 'defend_spot' ? 'Defend' : 'Raid';
    const spot = invoke('GameServer/Bot/Population/SpotProfiles').findById(op.targetSpotId);
    const target = spot?.name || 'hunting ground';
    const loc = op.targetLoc;
    return { id: op.id, returning: op.status === 'returning',
        text: (op.status === 'returning' ? 'Returning from ' : task + ' - ') + target + (enemy ? ' vs ' + enemy.name : ''),
        detail: name + ' leads ' + party.memberIds.length + ' fighters'
            + (loc && op.status !== 'returning' ? '. Target ' + Math.round(loc.locX) + ', ' + Math.round(loc.locY) : '') };
}

function status(clan) {
    const view = require('./ClanWarRuntime').view;
    const labels = { mutual: 'Mutual war', outgoing: 'Declared by us', incoming: 'Declared against us' };
    const wars = [], partners = [];
    for (const other of Clans.all()) {
        if (other.id === clan.id) continue;
        if (clan.allyId && other.allyId === clan.allyId) partners.push(other.name);
        const label = labels[view.between(clan.id, other.id).status];
        if (label) wars.push(label + ' - ' + other.name);
    }
    return { wars, partners, operation: operation(clan), place: Territory.summary(clan.id) };
}

// Keep only change keys for this online character. A reconnect doesn't replay
// old chat, and movement or a change in the rival count cannot flood it.
function notify(session, clan, state, gear = false) {
    const previous = session.nativeClanReport;
    const place = Territory.summary(clan.id), party = operation(clan);
    const goal = state.goal, objective = goal && goal.status !== 'completed' ? goalName(goal, clan.level) : '';
    const danger = place?.status === 'contested' ? place.spotId : null;
    const order = party && !party.returning ? party.id : null;
    const actor = session.actor;
    session.nativeClanReport = { actor, clanId: clan.id, danger, order, objective };
    const fresh = previous?.actor !== actor || previous.clanId !== clan.id;
    const lines = [];
    if (gear && fresh) lines.push('Equipment reserved for you. Open Equipment.');
    if (danger && (fresh || previous.danger !== danger)) lines.push(place.name + ' contested by ' + place.rivals + '.');
    if (order && (fresh || previous.order !== order)) lines.push(party.text + '. ' + party.detail + '.');
    if (!fresh && objective && previous.objective !== objective) lines.push('New goal - ' + objective + '.');
    if (!lines.length) return;
    const leader = clan.members.find(m => m.id === clan.leaderId);
    if (!leader) return;
    const text = lines.join(' ').slice(0, 176) + ' Alt+B > Clans.';
    session.dataSendToMe(invoke('GameServer/Network/Response').speak({
        fetchId: () => leader.id, fetchName: () => leader.name
    }, { kind: 4, text }));
}

module.exports = { notify, status, goalName };
