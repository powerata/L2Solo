'use strict';

const { available, manaCost } = require('./Kit');
const { distance, freeToMove } = require('./Scene');

// Priority compares different needs. Merit only compares alternatives for
// the same need, e.g. two heals. Units of damage never compete with HP or MP.
const priorities = {
    escape: 110, survival: 105, rescueTank: 102, rescue: 100, recoverBoss: 98, peel: 96,
    escapeControl: 95, defensive: 94, interrupt: 82, cleanse: 81, activate: 80,
    hateMana: 79, healTank: 78, healerMana: 77, heal: 76, revive: 74,
    preparation: 73, burst: 73, formation: 73, summon: 72, convert: 71, pet: 70, control: 69, recharge: 68, restore: 67,
    pickup: 63, spoil: 65, sweep: 64, debuff: 62, buff: 60, flank: 55, charge: 51, strike: 50, rest: 40, idle: 0
};
const pvpPriorities = { interrupt: 97, control: 84, debuff: 73, buff: 45 };
const raidPriorities = { recoverBoss: 103, healTank: 83, revive: 80 };
const wakeFor = new Set(['escape', 'survival', 'rescueTank', 'rescue', 'recoverBoss', 'peel', 'revive']);
const coordinated = new Set(['heal', 'recharge', 'buff', 'control', 'taunt', 'resurrect', 'cleanse', 'spoil', 'sweep']);

function preferable(next, best) {
    return !best || (next.priority - best.priority || Number(best.approach) - Number(next.approach)
        || next.merit - best.merit || (best.targetId ?? 0) - (next.targetId ?? 0)
        || (best.skillId ?? 0) - (next.skillId ?? 0) || (best.itemId ?? 0) - (next.itemId ?? 0)) > 0;
}

// A turn holds a single best command. No queue survives a change of state.
class Choice {
    constructor(scene, explain) {
        this.scene = scene;
        this.weights = scene.pvp ? pvpPriorities : scene.raid ? raidPriorities : {};
        if (explain) this.trace = [];
    }

    offer(need, command, merit = 0) {
        const { self, allowed } = this.scene;
        const permission = command.ability ?? command.action;
        if (!allowed.has(permission)) return;
        const priority = this.weights[need] ?? priorities[need];
        if (self.sitting && !wakeFor.has(need) && command.action !== 'stand' && command.action !== 'wait') return;
        if (!this.trace && this.best && this.best.priority > priority) return;
        const candidate = { ...command, need, priority, merit, approach: !!command.approach };
        if (preferable(candidate, this.best)) this.best = candidate;
        if (this.trace) this.trace.push(candidate);
    }

    // One reachability rule for hostile and friendly skills, including rescues.
    // Moving consumes this turn. A cast is reconsidered on the next snapshot.
    cast(need, skill, target, reason, merit = 0, details = {}) {
        const { self, state, pending, allowed } = this.scene;
        if (!skill || !allowed.has(skill.ability) || !target || target.visible === false || target.forbiddenSkills?.has(skill.id)) return;
        if (!available(self, skill) || (skill.rule.requires?.charges ?? 0) > (self.charges ?? 0)) return;
        const effect = skill.rule.stackFamily || skill.rule.effect;
        if (coordinated.has(skill.ability)
            && pending(skill.ability, target.id, skill.ability === 'buff' ? effect : skill.ability === 'control' ? skill.rule.effect : undefined)) return;
        const range = skill.range;
        const gap = distance(self, target);
        if (!Number.isFinite(gap)) return;
        const approach = gap > range;
        if (approach && (!allowed.has('reposition') || !freeToMove(self) || target.reachable === false
            || state.threats.length && self.kit.caster || skill.rule.sourceTarget === 'aura')) return;
        this.offer(need, { action: approach ? 'reposition' : 'cast', ability: skill.ability,
            targetId: target.id, skillId: skill.id, level: skill.level, mpCost: manaCost(self, skill), range, approach, reason,
            ...details }, merit);
    }

    result() {
        const { self, state } = this.scene;
        const { approach, merit, ...choice } = this.best;
        const stand = self.sitting && !['wait', 'stand'].includes(choice.action);
        const command = stand ? { action: 'stand', reason: choice.reason, need: choice.need,
            priority: choice.priority } : choice;
        command.intent = state.intent;
        if (this.scene.hunt) command.phase = this.scene.hunt.phase;
        if (this.scene.preparation) command.preparation = this.scene.preparation.stage;
        if (this.trace) command.trace = this.trace;
        return command;
    }
}

module.exports = Choice;
