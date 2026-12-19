'use strict';

// Owner: when a summoner heals its pet, hot (SummonerTactics) and cold
// (BackgroundResolver) alike, and what those heals hold off (the solo gate,
// BotTargetMatchup.sideLifetime; the offline hunt model). The summoner keeps
// its pet alive as a party member: it heals
// the pet below the party heal line (Healing.HEAL_BELOW), in a fight
// and between fights, solo and in a party.

const C4SkillRules = invoke('GameServer/Skills/C4SkillRules');
const Recovery = require('../CombatAI/input/RecoveryFacts');
const Formulas = invoke('GameServer/Formulas');
const { HEAL_BELOW } = invoke('GameServer/Bot/CombatAI/core/Healing');

const PET_HEAL_BELOW = HEAL_BELOW;

function wantsHeal(hp, maxHp) {
    return Number(maxHp) > 0 && Number(hp) > 0 && Number(hp) / Number(maxHp) < PET_HEAL_BELOW;
}

// A skill that heals the caster's pet (Servitor Heal; not Servitor Cure,
// a cleanse): a normalized skill or a record from a cold snapshot.
function isPetHeal(skill) {
    if (!skill || skill.passive === true) return false;
    const semantic = skill.semantic || C4SkillRules.resolveCached(skill);
    return semantic.skillType === C4SkillRules.HEAL && semantic.target === 'pet';
}

// Pick the highest learned rank ready now. A rest also considers heals
// currently on cooldown so the pet can wait instead of resting to full HP.
function choose(facts, options = {}) {
    if (facts.castBlocked) return null;
    let best = null;
    for (const skill of facts.skills) {
        if (!isPetHeal(skill) || skill.mp > facts.mp
            || (!options.anyReuse && Recovery.readyIn(facts, skill.selfId) > 0)) continue;
        if (!best || skill.level > best.level) best = skill;
    }
    return best;
}

// A living pet as the rest rule reads it (RestPolicy.needsRest options.pet):
// { ratio, healable }, healable when its owner may heal it
// now or once the reuse ends; null without a pet.
function restView(actor, hp, maxHp) {
    if (!(Number(maxHp) > 0) || !(Number(hp) > 0)) return null;
    return { ratio: Number(hp) / Number(maxHp), healable: !!choose(actor, { anyReuse: true }) };
}

// The HP one pet heal restores (C4SkillEffects.applyHeal: a spiritshot
// boosts it). shot: { spiritshot, blessedSpiritshot } or null.
function amount(record, shot = null) {
    return Math.max(0, Formulas.calcHealAmount(record.power, shot?.spiritshot ? shot : {}));
}

// An owner's best pet heal as numbers: { amount, mp, castMs, reuseMs }, null
// without one. records: cold skill records; castMsOf(record): its action time.
function sustainOf(records, castMsOf) {
    let best = null;
    for (const record of records || []) if (isPetHeal(record) && (!best || Number(record.level) > Number(best.level))) best = record;
    return best ? { amount: Math.max(1, amount(best)), mp: Number(best.mp) || 0,
        castMs: Math.max(1, Number(castMsOf(best)) || 0), reuseMs: Math.max(1, Number(best.reuse) || 0) } : null;
}

// How long a pet of hp lives under incoming damage per second while its
// owner heals it (sustainOf), one heal per reuse, as long as ownerMp pays:
// its HP over the damage less the heal rate, and no longer than its HP plus
// every heal the MP pays for over the damage. Infinity without damage.
function healedLifetime(hp, incoming, sustain, ownerMp) {
    if (!(incoming > 0)) return Infinity;
    if (!sustain) return hp / incoming;
    const rate = sustain.amount / (Math.max(sustain.reuseMs, sustain.castMs) / 1000);
    const paid = sustain.mp > 0 ? Math.floor(Math.max(0, Number(ownerMp) || 0) / sustain.mp) : Infinity;
    const byRate = rate < incoming ? hp / (incoming - rate) : Infinity;
    return Math.min(byRate, (hp + paid * sustain.amount) / incoming);
}

module.exports = { PET_HEAL_BELOW, wantsHeal, isPetHeal, choose, restView, amount, sustainOf, healedLifetime };
