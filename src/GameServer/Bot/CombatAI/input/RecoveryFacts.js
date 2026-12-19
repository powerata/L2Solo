'use strict';

const { statOf } = require('../../AI/BotCombatUtility');
const Rest = require('../../AI/RestPolicy');
const Rules = require('../../../Skills/C4SkillRules');
const Formulas = require('../../../Formulas');
const EffectStats = require('../../../Effects/EffectStats');
const EffectStore = require('../../../Effects/EffectStore');

const fixedRates = new WeakMap();
const coldBooks = new WeakMap();
const healingTypes = new Set([Rules.HEAL, Rules.HEAL_PERCENT, Rules.HEAL_STATIC, Rules.HEAL_HOT, Rules.HOT]);

function heals(profile) {
    const ranks = profile.skills;
    if (!ranks) return [];
    let list = coldBooks.get(ranks);
    if (!list) {
        list = ranks.filter(row => !row.passive && healingTypes.has((row.semantic ?? Rules.resolveCached(row)).skillType));
        coldBooks.set(ranks, list);
    }
    return list;
}

function live(actor) {
    const kit = require('./LiveSnapshot').kitFor(actor);
    const time = Date.now(), cooldowns = {}, skills = [];
    for (const skill of kit.skills.heal_pet || []) {
        const wait = actor.skillReuseUntil?.get(skill.id) ?? 0;
        if (wait > time) cooldowns[skill.id] = wait;
        skills.push({ selfId: skill.id, level: skill.level, mp: skill.mp, semantic: skill.rule });
    }
    const mpGain = options => Number(actor.automation?.fetchRevMpAmount?.(actor, options)) || 0;
    const status = EffectStore.impairments(actor);
    return {
        classId: actor.fetchClassId?.(), level: actor.fetchLevel?.(), time, skills, cooldowns,
        hp: Number(actor.fetchHp?.()) || 0, maxHp: Number(actor.fetchMaxHp?.()) || 0,
        mp: Number(actor.fetchMp?.()) || 0, maxMp: Number(actor.fetchMaxMp?.()) || 0,
        castSpd: Math.max(1, statOf(actor, 'CastSpd')), atkSpd: Math.max(1, statOf(actor, 'AtkSpd')),
        seatedHpPerMs: Math.max(0, Number(actor.automation?.fetchRevHpAmount?.(actor, { seated:true })) || 0) / Formulas.REGEN_TICK_MS,
        seatedMpPerMs: Math.max(0, mpGain({ seated: true }), mpGain({ standing: true })) / Formulas.REGEN_TICK_MS,
        gainHp: skills.length ? EffectStats.multiplier(actor, 'gainHpMul') : 1,
        castBlocked: !!(status.disabled || status.silenced || status.magicMuted)
    };
}

function rates(profile, time, skills) {
    const Cold = require('../../Population/ColdCombatProfile');
    const { coldRestRegenPerTick } = require('../../Population/ColdRest');
    const fixed = !profile.effects?.length;
    const cached = fixed && fixedRates.get(profile);
    if (cached?.skills === skills && cached.level === profile.level && cached.classId === profile.classId) return cached;
    const seated = coldRestRegenPerTick(profile, { profile, timestamp: time });
    const standing = coldRestRegenPerTick(profile, { profile, timestamp: time, standing: true });
    const rates = {
        classId: profile.classId, characterId: profile.characterId, level: profile.level, skills,
        castSpd: Math.max(1, Number(profile.castSpd) || 0), atkSpd: Math.max(1, Number(profile.atkSpd) || 0),
        seatedHpPerMs: seated.hp / Formulas.REGEN_TICK_MS,
        seatedMpPerMs: Math.max(seated.mp, standing.mp) / Formulas.REGEN_TICK_MS,
        gainHp: skills.length ? Cold.statMultiplier(profile, 'gainHpMul', time) : 1
    };
    if (fixed) fixedRates.set(profile, rates);
    return rates;
}

function cold(profile, { hp, mp, cooldowns = {}, time = 0 }) {
    return { ...rates(profile, time, heals(profile)), hp, mp, cooldowns, time,
        maxHp: profile.maxHp, maxMp: profile.maxMp, castBlocked: false };
}

function readyIn(facts, skillId) {
    return Math.max(0, (Number(facts.cooldowns[skillId]) || 0) - facts.time);
}

function restMsPerMp(facts) {
    return facts.seatedMpPerMs > 0 && Rest.sitsForMana(facts)
        ? Math.max(0, 1 - facts.mp / Math.max(1, facts.maxMp)) / facts.seatedMpPerMs : 0;
}

module.exports = { live, cold, readyIn, restMsPerMp };
