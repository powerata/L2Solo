const MarketBreak = require('./PartyMarketBreak');
function required(objective) {
    return objective?.status === 'open' && objective.priority === 'required'
        && Number(objective.clanId) > 0 && !!objective.clanGoalKey;
}
function elective(party, now) {
    return party.status === 'hot' && !party.stats?.objective?.clanGoalKey
        && !party.stats?.warOperation && party.stats?.objective?.sourceKind !== 'raid'
        && party.stats?.objective?.priority !== 'required'
        && !MarketBreak.pending(party, now).length
        && !party.stats?.travel && !party.stats?.coldCompetition?.wait;
}
function safeMembers(party, members) {
    return members.length > 0 && members.length === party.memberIds.length
        && members.every(member => party.memberIds.includes(member.characterId)
            && member.phase === 'hot' && member.party?.partyId === party.partyId
            && ['hunting', 'grouped', 'resting', 'party_wait'].includes(member.activity)
            && !member.stats?.clanPartyObjective && !member.stats?.equipmentPlan?.clanGoal
            && !member.stats?.pvpEncounter && !member.stats?.partyMarketReturn
            && !member.stats?.travel);
}
async function reclaim(objective, { parties, life, lifecycle = require('./HotPartyLifecycle') }, now = Date.now()) {
    if (!required(objective)) return false;
    // Bounded search; do not scan the population or interrupt a foreground party.
    const candidates = parties.admitted().filter(party => elective(party, now))
        .sort((a, b) => a.memberIds.length - b.memberIds.length || a.startedAt - b.startedAt).slice(0, 8);
    for (const party of candidates) {
        const members = await life.statesForParty(party.partyId);
        if (!safeMembers(party, members)) continue;
        if (!(await lifecycle.finish(party.partyId, 'clan_priority', party.revision)).ok) continue;
        return true;
    }
    return false;
}
module.exports = { required, elective, safeMembers, reclaim };
