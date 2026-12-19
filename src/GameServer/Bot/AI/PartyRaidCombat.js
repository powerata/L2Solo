'use strict';

const Roles = require('./BotRoles');
const Tactics = require('./BotPvpTactics');

function mainRaidTank(members, party) {
    members = members.filter(member => !require('../../Clan/ClanRaidExpedition').helper(party, member));
    return members.find((member) => (
        Number(member.actor.fetchId?.() || 0) === Number(party?.leaderId || 0)
        && Roles.inferRole(member.actor) === 'tank'
    )) || members.find((member) => Roles.inferRole(member.actor) === 'tank') || null;
}

function preserveControlledAdds(session, bot, raidPlan) {
    if (raidPlan.minions.length <= 1) return;
    const Effects = invoke('GameServer/Effects/EffectStore');
    if ([bot.summon, bot.pet].some(pet => pet && raidPlan.minions.some(add =>
        Number(pet.attackTargetId) === Number(add.fetchId()) && Effects.impairments(add).disabled))) {
        Tactics.followSummon(session, bot);
    }
}

module.exports = { mainRaidTank, preserveControlledAdds };
