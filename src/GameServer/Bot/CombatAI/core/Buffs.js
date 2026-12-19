'use strict';

const { isArcher, isTank, isSupport, ratio, distance } = require('./Scene');

const family = skill => skill.rule.stackFamily || skill.rule.effect;
const casterSupport = unit => unit.kit?.support || [49, 50, 51, 52].includes(unit.kit?.base);
const castSpeed = skill => family(skill) === 'mAtkSpeedUp' || skill.rule.effect === 'dance_of_concentration';

function canProvide(unit, skill) {
    return skill.rule.target !== 'friendly' || isSupport(unit);
}

// Keep pets out of player-only readiness checks and give each pet
// its own stack families and slot budget for friendly and party buffs.
function buffRoster(living) {
    const targets = [...living];
    for (const owner of living) {
        if (owner.pet?.hp > 0) targets.push({ ...owner.pet, petOwnerId: owner.id, clanId: owner.clanId });
    }
    return targets;
}

function canReceive(provider, unit, skill) {
    if (skill.rule.target === 'pet') return unit.petOwnerId === provider.id;
    if (skill.rule.target === 'self' && !skill.group) return provider.id === unit.id;
    if (skill.rule.target === 'ally' || skill.rule.sourceTarget === 'clan')
        return provider.id === (unit.petOwnerId ?? unit.id) || provider.clanId > 0 && provider.clanId === unit.clanId;
    return skill.group || skill.rule.target === 'friendly';
}

function recipients(scene, skill, living) {
    if (skill.rule.target === 'pet') return scene.self.pet?.hp > 0 ? [scene.self.pet] : [];
    return living.filter(u => canReceive(scene.self, u, skill)
        && (!skill.group || distance(scene.self, u) <= skill.range));
}

function matchingEffect(unit, skill) {
    const { effect, stackFamily } = skill.rule;
    return unit.effects?.find(e => e.key === effect || e.key === family(skill) ||
        stackFamily && stackFamily === e.stackFamily);
}

function covered(unit, skill, leadMs = 0) {
    const current = matchingEffect(unit, skill);
    if (!current || current.remainingMs <= leadMs) return false;
    if (current.stackOrder != null && skill.rule.stackOrder != null)
        return current.stackOrder >= skill.rule.stackOrder;
    return (current.level ?? 1) >= skill.level;
}

const physical = new Set(['pAtk', 'pAtkSpeedUp', 'cAtk', 'rCrit', 'accuracyUp', 'vampRage',
    'dance_of_warrior', 'dance_of_fire', 'dance_of_fury', 'song_of_hunter']);
const universal = new Set(['rEvas', 'song_of_earth', 'song_of_warding', 'song_of_vitality',
    'mental_shield', 'resist_shock']);

function benefit(scene, unit, skill) {
    const { effect, target } = skill.rule;
    const key = family(skill);
    const support = casterSupport(unit);
    const nuker = unit.kit?.role === 'mage' || unit.petOwnerId != null && unit.role === 'mage';
    const caster = unit.kit?.caster || support || nuker;
    if (target === 'pet') {
        if (effect === 'servitor_ultimate_defense') return unit.underFire && ratio(unit) <= .3 ? 15 : 0;
        return effect === 'final_servitor' ? 13 : 10;
    }
    if (effect === 'dance_of_siren') return nuker ? 12 : 0;
    if (effect === 'song_of_meditation') return caster ? 11 : 0;
    if (effect === 'song_of_renewal') return caster || unit.kit?.skills.attack_skill ? 10 : 0;
    if (effect === 'song_of_champion') {
        const allowed = scene.pvp ? unit.kit?.partyPvp : unit.kit?.partyPve;
        return !caster && allowed?.has('attack_skill') && unit.kit.skills.attack_skill ? 9 : 0;
    }
    if (effect === 'war_cry' || effect === 'duelist_spirit') return scene.focus && !scene.pvp &&
        !scene.raid && !scene.hunt && ratio(scene.focus) <= .15 ? 0 : 9;
    if (effect === 'lionheart') return scene.self.underFire ? 7 : 0;
    if (effect === 'detect_weakness') return scene.focus?.kind === skill.rule.effectTargetKind ? 8 : 0;
    if (['pDef', 'SpeedUp', 'MagicDefUp', 'MaxHPUp'].includes(key)) return isTank(scene, unit) ? 14 : 12;
    if (effect === 'dance_of_inspiration' || effect === 'song_of_wind')
        return effect === 'song_of_wind' || !caster ? 3 : 0;
    if (effect === 'dance_of_vampire') return !caster && unit.kit && !isArcher(unit) ? 11 : 0;
    if (key === 'vampRage' && scene.hunt?.style === 'physical' && unit.weaponMask & 64) return 12;
    if (key === 'mAtk' || ['wild_magic', 'dance_of_mystic'].includes(effect)) return nuker ? 10 : 0;
    if (castSpeed(skill)) return support ? (unit.id === scene.self.id ? 30 : 25) : caster ? 15 : 0;
    if (effect === 'concentration' || key === 'max_mp_up') return caster ? 7 : 0;
    if (physical.has(key) || physical.has(effect)) {
        if (caster || key === 'vampRage' && unit.kit && isArcher(unit)) return 0;
        if (unit.kit?.role === 'tank') return 5;
        return key === 'pAtkSpeedUp' ? 10 : key === 'pAtk' ? 9 : 8;
    }
    if (key === 'shieldProbUp' || effect === 'advanced_block') return unit.weaponMask & 1048576 ? 9 : 0;
    if (effect === 'holy_weapon') return !caster && scene.focus?.undead ? 7 : 0;
    if (key === 'CoV') {
        if (effect === 'chant_of_victory') return 11;
        if (effect === 'prophecy_of_water') return caster ? 10 : 0;
        return !caster ? 9 : 0;
    }
    if (universal.has(key) || universal.has(effect)) return isTank(scene, unit) ? 8 : 6;
    if (target === 'self' && ['majesty', 'mana_regeneration', 'accuracy'].includes(effect)) return 5;
    return 0;
}

module.exports = { benefit, buffRoster, canProvide, canReceive, casterSupport, castSpeed, covered, family, matchingEffect, recipients };
