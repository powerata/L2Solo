'use strict';
const Territory = require('./ClanTerritory');
const Clans = require('./ClanService');
const Parties = require('../Bot/Population/BackgroundPartyState');
const { speech } = require('../Bot/AI/BotSpeechLanguage');

function goalName(goal, level, chat = false) {
    if (goal.target?.itemName) return goal.target.itemName;
    if (goal.plan?.kind === 'alliance_trial') return 'Proof of Alliance';
    if (goal.type === 'strategy' && goal.plan?.label) return chat ? speech(goal.plan.label) : goal.plan.label;
    if (chat && goal.type === 'level') {
        if (goal.plan?.reasonCode === 'source_level_not_ready') return speech('Get the party to level {0}', goal.target.level);
        return speech(level < 2 ? 'Adena for clan level {0}' : 'Clan level {0}', goal.target.level);
    }
    if (goal.type === 'level') return (level < 2 ? 'Adena for clan level ' : 'Clan level ') + goal.target?.level;
    if (chat) return speech('Clan objective');
    return String(goal.plan?.kind || goal.type || 'Clan objective').replace(/_/g, ' ');
}

function taskName(war) {
    return ({ guard_spot: 'Guard', defend_spot: 'Defend', capture_spot: 'Secure hunting ground', relocate_farm: 'Move farm',
        raid_scout: 'Scout boss', raid_cover: 'Cover raid', raid_intercept: 'Intercept rivals' })[war.kind] || 'Raid';
}
function operation(clan, party, chat = false) {
    const op = party.stats.warOperation;
    const name = clan.members.find(m => m.id === party.leaderId)?.name || (chat ? speech('Clan party') : 'Clan party');
    const enemy = Clans.findById(op.enemyClanId);
    const task = taskName(op);
    const spot = invoke('GameServer/Bot/Population/SpotProfiles').findById(op.targetSpotId);
    const target = spot?.name || (chat ? speech('hunting ground') : 'hunting ground');
    const loc = op.targetLoc;
    if (chat && op.status !== 'returning') {
        return { id: op.id, returning: false,
            text: speech(task) + ' - ' + target + (enemy ? speech(' vs {0}', enemy.name) : ''),
            detail: speech('{0} leads {1} fighters', name, party.memberIds.length)
                + (loc ? speech('. Target {0}, {1}', Math.round(loc.locX), Math.round(loc.locY)) : '') };
    }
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
    const operations = Parties.admitted().filter(p => p.stats?.warOperation?.clanId === clan.id)
        .map(p => operation(clan, p)).sort((a, b) => Number(a.returning) - Number(b.returning));
    return { wars, partners, operations, operation: operations[0], place: Territory.summary(clan.id) };
}

// Keep only change keys for this online character. A reconnect doesn't replay
// old chat, and movement or a change in the rival count cannot flood it.
function notify(session, clan, state, gear = false) {
    const previous = session.nativeClanReport;
    const place = Territory.summary(clan.id);
    const latest = Parties.admitted().filter(p => p.stats?.warOperation?.clanId === clan.id
        && p.stats.warOperation.status !== 'returning').sort((a, b) => b.stats.warOperation.startedAt - a.stats.warOperation.startedAt)[0];
    const party = latest && operation(clan, latest, true);
    const goal = state.goal, objective = goal && goal.status !== 'completed' ? goalName(goal, clan.level, true) : '';
    const danger = place?.status === 'contested' ? place.spotId : null;
    const order = party && !party.returning ? party.id : null;
    const actor = session.actor;
    const plan = state.strategy?.status === 'active' && state.strategy.leaderId === clan.leaderId
        && goal?.controlledBy !== 'player' && state.strategy.source === 'llm' ? state.strategy : null;
    const strategyKey = plan && [plan.leaderId, plan.selectedAt, plan.objective].join('/');
    session.nativeClanReport = { actor, clanId: clan.id, danger, order, objective, strategyKey };
    const fresh = previous?.actor !== actor || previous.clanId !== clan.id;
    const lines = [];
    if (gear && fresh) lines.push(speech('Equipment reserved for you. Open Equipment.'));
    if (danger && (fresh || previous.danger !== danger)) lines.push(speech('{0} contested by {1}.', place.name, place.rivals));
    if (order && (fresh || previous.order !== order)) lines.push(party.text + '. ' + party.detail + '.');
    const announce = plan && (fresh || previous.strategyKey !== strategyKey);
    if (!announce && !fresh && objective && previous.objective !== objective) lines.push(speech('New goal - {0}.', objective));
    if (!lines.length && !announce) return;
    const leader = clan.members.find(m => m.id === clan.leaderId);
    if (!leader) return;
    const say = (member, text) => session.dataSendToMe(invoke('GameServer/Network/Response').speak({
        fetchId: () => member.id, fetchName: () => member.name
    }, { kind: 4, text }));
    if (announce) {
        say(leader, plan.announcement || speech('New goal - {0}.', speech(plan.label)));
        const reply = !fresh && plan.objection;
        const member = reply && clan.members.find(m => m.id === reply.id);
        if (member && reply.text) say(member, reply.text);
    }
    if (lines.length) say(leader, lines.join(' ').slice(0, 176) + ' Alt+B > Clans.');
}

module.exports = { notify, status, goalName, taskName };
