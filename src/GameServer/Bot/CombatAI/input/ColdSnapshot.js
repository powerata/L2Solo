'use strict';

const { prepare } = require('../core');
const Profile = require('../../Population/ColdCombatProfile');
const Potions = require('../../AI/HealingPotionStock');
const Range = require('../../../Actor/AttackRange');
const SkillItems = require('../SkillItems');
const { SIEGE_SUMMONS } = require('../../../Siege/Rules');

// Buffs rebuild a profile, but its rank list is immutable until training.
// Keep the original rank records for the hit and reuse formulae.
const books = new WeakMap();
function book(profile) {
    const { skills, classId } = profile;
    const cached = books.get(skills);
    if (cached?.kit.classId === classId) return cached;
    const kit = prepare(classId, skills.filter(skill => !skill.isCubic && !SIEGE_SUMMONS.includes(skill.selfId)));
    const ranks = new Map(), reagents = new Set(), shieldSkills = [];
    for (const rank of skills) {
        const spell = kit.byId.get(rank.selfId);
        if (!spell || spell.level !== rank.level) continue;
        ranks.set(rank.selfId, rank);
        if (spell.itemId) reagents.add(spell.itemId);
        if (spell.rule.requires?.itemKind === 'shield') shieldSkills.push(spell.id);
    }
    const result = { kit, ranks, reagents, shieldSkills };
    books.set(skills, result);
    return result;
}

const record = (fighter, id) => book(fighter.profile).ranks.get(id);
const petId = fighter => -Number(fighter.state.characterId);
function effectsAt(effects, at) {
    const active = [];
    for (const effect of effects || []) {
        if (effect.expiresAt && effect.expiresAt <= at) continue;
        active.push({ ...effect, remainingMs: effect.expiresAt ? effect.expiresAt - at : Infinity });
    }
    return active;
}

const healing = Potions.POTIONS.map(p => ({ id: p.selfId, hp: p.heal, effect: p.effect }));

// Fold stat modifiers once per set of active effects. A change of profile,
// night, or an expired buff replaces the fighter's source cache.
function modifiers(fighter, at) {
    const sources = Profile.hitSources(fighter, at);
    const held = fighter.statSources;
    if (held.costs) return held.costs;
    const mul = key => Profile.statMultiplier(fighter.profile, key, at, sources);
    return held.costs = {
        magicalMpConsumeMul: mul('magicalMpConsumeMul') * mul('magicalMpConsumeRateMul'),
        physicalMpConsumeMul: mul('physicalMpConsumeMul') * mul('physicalMpConsumeRateMul'),
        danceMpConsumeMul: mul('danceMpConsumeMul'),
        hitMainTarget: !!(fighter.profile.weaponMask & 64) && Profile.statAdd(fighter.profile, 'hitMainTarget', at, sources) > 0
    };
}
function coldSnapshot(fighter, at) {
    const { profile, state, vitals, cooldowns, summon } = fighter;
    const { kit, reagents, shieldSkills } = book(profile);
    const reuse = {}, stock = {};
    for (const id in cooldowns) if (cooldowns[id] > at) reuse[id] = cooldowns[id] - at;
    for (const id of reagents) stock[id] = SkillItems.count(state.inventory, id);
    const potions = [];
    if (!fighter.potionHot && !(fighter.potionsUsed > 0) &&
        !((fighter.potionUntil ?? state.stats?.coldCombat?.potionUntil) > at)) {
        for (const potion of healing) {
            const amount = SkillItems.count(state.inventory, potion.id);
            if (!amount) continue;
            stock[potion.id] = amount;
            potions.push(potion);
        }
    }
    const x = fighter.x ?? 0, y = fighter.y ?? 0;
    const pet = summon?.active && summon.hp > 0 && summon.expiresAt > at
        ? { id: petId(fighter), hp: summon.hp, maxHp: summon.maxHp, mp: summon.mp,
            maxMp: summon.maxMp, targetId: fighter.petTargetId, x, y, distance: 0,
            effects: effectsAt(summon.effects, at) } : null;
    return {
        ...vitals, id: state.characterId, level: profile.level, kit, x, y, distance: 0,
        clanId: state.clanId || state.stats?.clanId, cp: fighter.cp, maxCp: profile.maxCp,
        targetId: fighter.targetId, sitting: !!fighter.sitting, charges: fighter.charges || 0,
        casting: !!fighter.pending, accuracy: profile.accur, evasion: profile.evasion,
        weaponMask: profile.weaponMask, attackMp: profile.equipment?.bowMp || 0,
        attackRange: Range.kindRange(profile.equipment?.weaponKind || '',
            profile.weaponMask & 32 ? Profile.hitStatAdd(fighter, 'pAtkRangeAdd', at) : 0) || Range.MELEE_ATTACK_RANGE,
        blockedSkills: profile.weaponMask & 1048576 ? undefined : shieldSkills,
        ...modifiers(fighter, at),
        effects: effectsAt(profile.effects, at), reuse, stock, potions, pet, freeSummon: true
    };
}

module.exports = { coldSnapshot, record, petId };
