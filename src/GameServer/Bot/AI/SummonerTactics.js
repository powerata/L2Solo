'use strict';

const SummonControl = invoke('GameServer/Npc/SummonControl');
const Recovery = require('../CombatAI/input/RecoveryFacts');
const PetHealRule = invoke('GameServer/Bot/AI/PetHealRule');

function petHealWaits(actor) {
    const summon = SummonControl.activeSummon(actor);
    if (!summon || summon.isDead?.()) return false;
    const maxHp = Number(summon.fetchMaxHp?.() || 0);
    if (!PetHealRule.wantsHeal(Number(summon.fetchHp?.() ?? maxHp), maxHp)) return false;
    const facts = Recovery.live(actor);
    return !PetHealRule.choose(facts) && !!PetHealRule.choose(facts, { anyReuse: true });
}

// The actor's living pet as the rest rule reads it (RestPolicy.needsRest
// options.pet, PetHealRule.restView), or null.
function petRestView(actor) {
    const summon = SummonControl.activeSummon(actor);
    if (!summon || summon.isDead?.()) return null;
    return PetHealRule.restView(Recovery.live(actor), Number(summon.fetchHp?.() ?? 0), Number(summon.fetchMaxHp?.() || 0));
}

module.exports = { petRestView, petHealWaits };
