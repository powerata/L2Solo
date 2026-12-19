'use strict';

const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Allowed = require('../Bot/CombatAI/AllowedActions');
const { primary, reserve } = require('../Bot/CombatAI/core/Scene');
const { coldSnapshot, record } = require('../Bot/CombatAI/input/ColdSnapshot');
const { manaCost, usable } = require('../Bot/CombatAI/core/Kit');
const SkillItems = require('../Bot/CombatAI/SkillItems');
const Matchup = require('../Bot/AI/BotTargetMatchup');
const Shots = invoke('GameServer/Inventory/ShotStock');
const Rules = invoke('GameServer/Skills/C4SkillRules');
const Formulas = invoke('GameServer/Formulas');
const { coldRestRegenPerTick } = require('../Bot/Population/ColdRest');

// A bounded analytical forecast, not a second combat simulation. The native
// chooser selects a learned nuke once for this immutable fighter/target/shot
// combination. Its MP and reuse cap the casts. No weapon damage during rest.
const plans = new WeakMap();
const isMage = fighter => !Allowed.allows(fighter.state, 'basic_attack', { party: true, raid: true });

function planFor(fighter, target, at, charged = fighter.charged !== false) {
    let targets = plans.get(fighter);
    if (!targets) { targets = new WeakMap(); plans.set(fighter, targets); }
    let variants = targets.get(target);
    if (!variants) { variants = new Map(); targets.set(target, variants); }
    if (variants.has(charged)) return variants.get(charged);
    const { state, profile } = fighter;
    const mp = Math.max(0, Number(state.vitals?.mp ?? profile.maxMp) || 0);
    const shotPlan = Shots.planForState(state);
    const supply = charged ? { soulshot: shotPlan.kind === 'soulshot', spiritshot: shotPlan.kind !== 'soulshot',
        blessedSpiritshot: shotPlan.kind === 'blessedSpiritshot' } : null;
    const combat = state.stats?.coldCombat;
    // Admission cannot assume a healer will cover an HP-consuming attack.
    const unit = coldSnapshot({ ...fighter, vitals: { hp: profile.maxHp, maxHp: profile.maxHp, maxMp: profile.maxMp, mp },
        charges: combat?.charges, cooldowns: combat?.cooldowns }, at);
    const spell = primary(unit, target);
    const selected = spell && !spell.hp && usable(unit, spell) && { magic: spell.magic, skill: record(fighter, spell.id) };
    let plan = { mp: Math.max(0, mp - reserve(unit)), selected: null, usesShots: false };
    if (selected?.magic && selected.skill?.spell === true) {
        const semantic = Rules.resolveCached(selected.skill);
        const { itemId, itemCount } = selected.skill;
        const itemCasts = itemId > 0 && itemCount > 0 ? Math.floor(SkillItems.count(state.inventory, itemId) / itemCount) : Infinity;
        const shot = Combat.actionShot(supply, selected.skill);
        const castMs = Math.max(1,Formulas.calcSkillHitTime(semantic.hitTime ?? selected.skill.hitTime ?? 1000, profile.castSpd,
            { magic: true, spiritshot: shot?.spiritshot === true, staticHitTime: !!semantic.staticHitTime }));
        // Actor.markSkillReuse starts reuse at cast acceptance. Mastery resets
        // are random and cannot pay for this conservative admission forecast.
        const reuse = Combat.skillReuseMs(profile, selected.skill, at);
        // A cheap lower estimate: passive regeneration alone, no assumptions
        // about potentially unsafe HP sacrifices or free MP from a healer.
        const perTick = Math.min(coldRestRegenPerTick(state, { profile, timestamp: at }).mp,
            coldRestRegenPerTick(state, { profile, timestamp: at, standing: true }).mp);
        plan = { ...plan, selected, castMs, cycleMs: Math.max(castMs, reuse), itemCasts, perTick,
            cost: manaCost(unit, spell),
            hit: Matchup.expectedHit({ ...profile, skillStock: state.inventory }, target, selected.skill, supply), usesShots: !!shot };
    }
    variants.set(charged, plan);
    return plan;
}

function attack(fighter, target, seconds, at, charged = fighter.charged !== false) {
    const plan = planFor(fighter, target, at, charged), horizon = Math.max(.001, seconds), ms = horizon * 1000;
    if (!plan.selected) return { dps: 0, rate: 0, usesShots: false, magic: true };
    const restored = plan.perTick * Math.max(0, ms - plan.castMs) / Formulas.REGEN_TICK_MS;
    const affordable = Math.min(plan.itemCasts, plan.cost > 0 ? Math.floor((plan.mp + restored) / plan.cost) : Infinity);
    const count = cycle => ms < plan.castMs ? 0 : Math.min(affordable, 1 + Math.floor((ms - plan.castMs) / cycle));
    const casts = count(plan.cycleMs);
    return { dps: casts * plan.hit / horizon,
        rate: plan.usesShots ? casts / horizon : 0, reserveRate: plan.usesShots ? casts / horizon : 0,
        usesShots: plan.usesShots, magic: true,
        skillId: plan.selected.skill.selfId, casts, castMs: plan.castMs, cost: plan.cost };
}

function forRaid(fighters, timestamp, physicalAttack) {
    // Admission counts dedicated healers in healing capacity only. A
    // physical party with a healer has no duration-dependent attack plan.
    if (!fighters.some(fighter => fighter.role !== 'healer' && isMage(fighter))) return null;
    const physical = new WeakMap();
    return (fighter, target, seconds) => {
        if (isMage(fighter)) return attack(fighter, target, seconds, timestamp, fighter.charged !== false);
        let targets = physical.get(fighter);
        if (!targets) { targets = new WeakMap(); physical.set(fighter, targets); }
        let variants = targets.get(target);
        if (!variants) { variants = new Map(); targets.set(target, variants); }
        const charged = fighter.charged !== false;
        if (!variants.has(charged)) variants.set(charged, physicalAttack(fighter.profile, target, charged));
        return variants.get(charged);
    };
}

module.exports = { attack, forRaid, isMage };
