'use strict';

const Profile = require('../../Population/ColdCombatProfile');
const Intent = require('../../AI/BotSkillIntent');
const Rules = require('../../../Skills/C4SkillRules');
const HitRules = require('../../../Combat/HitRules');

const incapacitating = new Set(['sleep', 'fear', 'stun', 'paralyze']);
const matches = (effect, names) => names.has(effect.key) || names.has(effect.category);
const active = (fighter, at) => fighter.profile.effects.filter(e => !e.expiresAt || e.expiresAt > at);

function restrictions(effects, at) {
    let disabledUntil = 0, silenced = false, physicalMute = false, rooted = false;
    for (const effect of effects) {
        if (effect.type !== 'debuff' || effect.expiresAt && effect.expiresAt <= at) continue;
        if (matches(effect, incapacitating)) disabledUntil = Math.max(disabledUntil, effect.expiresAt || at + 1000);
        if (effect.key === 'silence' || effect.category === 'silence' || effect.stats?.magicMute) silenced = true;
        if (effect.stats?.physicalMute) physicalMute = true;
        if (effect.key === 'root' || effect.category === 'root') rooted = true;
    }
    return { disabledUntil, silenced, physicalMute, rooted };
}

// Use the same dispel limits and chances as C4SkillEffects. The equipment
// and the target's remaining buffs must still contribute to its next hit.
function dispel(effects, rule, rng) {
    const bane = rule.skillType === Rules.BANE;
    let count = 0;
    return effects.filter(e => {
        if (e.dispellable === false || e.type !== 'buff' || e.toggle || e.hidden) return true;
        if (bane && !rule.baneStackFamilies?.includes(e.stackFamily)) return true;
        if (rule.maxCancelled > 0 && count >= rule.maxCancelled) return true;
        const denominator = 1 + (Number(e.level) || 1);
        const rate = bane ? Math.max(40, Math.min(95, 180 / denominator)) : Math.max(25, Math.min(75, 150 / denominator));
        if (rng() * 100 >= rate) return true;
        count++;
        return false;
    });
}

// This only resolves a paid effect. In particular neither a resistance
// roll nor a duplicate effect can suppress the damage part of Stun Shot.
function landControl(caster, target, skill, at, rng, shot, combat) {
    const rule = Rules.resolveCached(skill);
    const category = rule.effectTrait || rule.trait || rule.effect;
    const family = HitRules.resistStats(category);
    const resistance = HitRules.traitResistModifier(Profile.hitStatAdd(target, family.resist, at),
        Profile.statMultiplier(target.profile, family.vulnerability, at));
    const chance = HitRules.effectLandChance(rule, skill.spell,
        shot ? { ...caster.profile, ...shot } : caster.profile, target.profile, resistance);
    if (!(chance >= rng() * 100)) return 'resist';
    let running = active(target, at);
    const cancel = rule.skillType === Rules.CANCEL || rule.skillType === Rules.BANE;
    if (cancel) {
        running = dispel(running, rule, rng);
        combat.refreshFighterProfile(target, running, at);
    }
    const duration = Number(rule.durationMs ?? skill.buffTime);
    if (!rule.effect || !(duration > 0)) return cancel ? 'impact' : 'blocked';
    if (Intent.equivalentIn(running, rule, skill.selfId, skill.level)) return 'blocked';
    const effect = { key: rule.effect, category, type: 'debuff', id: skill.selfId, level: skill.level,
        casterId: caster.id, createdAt: at, expiresAt: at + duration, magicLevel: rule.magicLevel,
        stackFamily: rule.stackFamily, stackOrder: rule.stackOrder, stats: rule.stats || {} };
    const effects = running.filter(e => e.key !== effect.key &&
        !(effect.stackFamily && effect.stackFamily === e.stackFamily)).concat(effect);
    if (Object.keys(effect.stats).length) combat.refreshFighterProfile(target, effects, at);
    else target.profile.effects = effects;
    const status = restrictions([effect], at);
    if (status.disabledUntil > at || status.rooted) target.movement = null;
    if (status.disabledUntil > at || target.pending && (target.pending.magic ? status.silenced : status.physicalMute)) {
        target.pending = null;
    }
    return 'impact';
}

module.exports = { restrictions, active, landControl };
