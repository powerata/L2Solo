'use strict';

// Use the leader's persistent persona both in a planning snapshot and in the
// live roster. A leadership change needs no separate migration or reroll.
function of(clan) {
    const id = Number(clan?.leaderId);
    const leader = clan?.members?.find(member => Number(member.characterId ?? member.id) === id);
    const persona = leader?.persona?.primaryDrive ? leader.persona
        : id > 0 && require('../Bot/AI/BotPersona').snapshot(id);
    if (persona?.primaryDrive === 'wealth') return 'wealth';
    if (persona?.primaryDrive === 'social') return 'community';
    const traits = persona?.traits;
    if (traits?.ambition >= 0.65 && traits.assertiveness >= 0.65 && traits.caution < 0.55) return 'domination';
    return 'progress';
}

module.exports = { of };
