'use strict';

const R = require('../../../Skills/C4SkillRules');
const { available, known } = require('./Kit');
const { condition, distance, isSupport, isTank, ratio } = require('./Scene');
const Heal = require('../tactics/PartyHealPolicy');

const { benefit, canProvide, covered, family, recipients } = require('./Buffs');

function healNeed(scene, patient) {
    const tank = scene.raid && isTank(scene, patient);
    const hp = ratio(patient);
    if (tank && hp <= Heal.RAID_TANK_RESCUE_AT) return 'rescueTank';
    if (Heal.emergency(patient.maxHp - patient.hp, patient.maxHp)) return 'rescue';
    if (tank && hp < Heal.RAID_TANK_HEAL_BELOW) return 'healTank';
    if (hp < Heal.HEAL_BELOW) return 'heal';
}

function healing(turn, skill, targets, held) {
    const { self, pending } = turn.scene;
    const hitsHeld = skill.group && targets.some(u => held.has(u.id));
    if (hitsHeld && (skill.rule.skillType === R.HOT || skill.rule.skillType === R.BALANCE_LIFE)) return;
    const patients = targets.filter(u => !held.has(u.id) && !pending(skill.ability, u.id)
        && healNeed(turn.scene, u) && !(skill.rule.hot && covered(u, skill)));
    if (!patients.length) return;
    const balance = skill.rule.skillType === R.BALANCE_LIFE;
    const average = balance ? targets.reduce((n, u) => n + ratio(u), 0) / targets.length : 0;
    for (const unit of patients) {
        const need = healNeed(turn.scene, unit);
        const urgent = need === 'rescueTank' || need === 'rescue';
        // Never sacrifice CDL/Frenzy for upkeep. A tank rescue may break the
        // hold only when there is no immediate, direct single-target heal.
        if (hitsHeld && (need !== 'rescueTank' || known(self, 'heal').some(s =>
            !s.group && s.rule.target === 'friendly' && s.rule.skillType !== R.HOT
            && unit.visible !== false && distance(self, unit) <= s.range && available(self, s)))) continue;
        if (balance && (average < .55 || ratio(unit) + .2 > average)) continue;
        if (skill.group && patients.length === 1 && !urgent && known(self, 'heal').some(s =>
            s.rule.target === 'friendly' && available(self, s))) continue;
        const rule = skill.rule;
        const periodic = rule.skillType === R.HOT;
        let power = rule.healPower ?? rule.hot?.heal ?? skill.power;
        if (rule.skillType === R.HEAL_PERCENT) power *= unit.maxHp / 100;
        if (balance) power = (average - ratio(unit)) * unit.maxHp;
        const value = Heal.score({ missingHp: unit.maxHp - unit.hp, maxHp: unit.maxHp,
            power, cost: skill.mp, castMs: skill.castMs, periodic, ticks: rule.hot?.count,
            recipients: patients.length });
        const merit = (1 - ratio(unit)) * 1000 + (urgent
            ? (periodic ? -100 : 0) - skill.castMs / 100 + Math.min(20, value)
            : Math.min(60, value));
        const reason = hitsHeld ? 'last_resort_tank_heal' : skill.group ? 'group_heal' : 'restore_hp';
        turn.cast(need, skill, skill.group ? self : unit, reason, merit,
            { patientId: unit.id, recipients: skill.group ? targets.map(u => u.id) : [unit.id] });
    }
}

function recharge(turn, skill, targets, states) {
    const { self, state, raid, secure } = turn.scene;
    if (!available(self, skill, state.budget)) return;
    for (const unit of targets) {
        if (unit === self || unit.mp >= unit.maxMp) continue;
        const fraction = unit.mp / unit.maxMp;
        const merit = 1 - fraction;
        if (skill.ability === 'recharge_pet') {
            if (fraction < .25) turn.cast('recharge', skill, unit, 'servitor_mp', merit);
            continue;
        }
        const { budget } = states.get(unit.id);
        if (unit.kit.byId.has(28) && unit.mp < budget && unit.kit.role === 'tank') {
            turn.cast('hateMana', skill, unit, 'two_taunts', merit);
        } else if (isSupport(unit) && unit.mp < budget) {
            turn.cast('healerMana', skill, unit, 'emergency_mana', merit + (unit.kit.base === 16 ? 2 : 0));
        } else if (unit.kit.primary.length && fraction < .5 && (!raid || secure)) {
            turn.cast('recharge', skill, unit, 'caster_mp', merit);
        }
    }
}

function buff(turn, skill, targets) {
    const { self, state } = turn.scene;
    if (!available(self, skill, state.budget)) return;
    if (turn.scene.hunt && !['prepare', 'recover', 'single'].includes(turn.scene.hunt.phase)) return;
    if (!canProvide(self, skill)) return;
    if (turn.scene.focus && self.kit.role === 'mage') return;
    const key = family(skill);
    let groupValue = 0;
    for (const unit of targets) {
        if (covered(unit, skill) || unit.freeBuffSlots === 0 || turn.scene.pending('buff', unit.id, key)) continue;
        const value = benefit(turn.scene, unit, skill);
        if (!value || turn.scene.focus && turn.scene.raid && !skill.rule.isDance && value < 8) continue;
        if (skill.group) groupValue += value;
        else turn.cast('buff', skill, unit, 'missing_effect', value, { effect: key });
    }
    if (groupValue) turn.cast('buff', skill, self, 'party_effect', groupValue,
        { effect: key, recipients: targets.map(u => u.id) });
}

const careSkills = ['heal', 'heal_pet', 'cleanse', 'restore_cp', 'recharge', 'recharge_pet', 'buff'];

function care(turn) {
    const { self, state, members, raid, secure, pvp } = turn.scene;
    const { skills } = self.kit;
    if (!skills.resurrect && !careSkills.some(kind => skills[kind])) return;
    const living = [], held = new Set(), states = new Map();
    for (const unit of members.values()) {
        if (unit.hp <= 0) {
            if (unit.resurrecting || unit === self || state.threats.length || raid && !secure && !isTank(turn.scene, unit)) continue;
            for (const skill of known(self, 'resurrect')) {
                turn.cast('revive', skill, unit, 'fallen_ally', isTank(turn.scene, unit) ? 3 : isSupport(unit) ? 2 : 1);
            }
            continue;
        }
        if (skills.heal || skills.recharge) {
            const status = unit === self ? state : condition(turn.scene, unit);
            if (status.hold) held.add(unit.id);
            states.set(unit.id, status);
        }
        living.push(unit);
    }
    for (const kind of careSkills) {
        if (!turn.scene.allowed.has(kind) || kind === 'buff' && turn.scene.preparation) continue;
        for (const skill of known(self, kind)) {
            if (!available(self, skill)) continue;
            if (kind === 'heal' && self.kit.role === 'mage' && turn.scene.focus) continue;
            const targets = recipients(turn.scene, skill, living);
            if (kind === 'heal' || kind === 'heal_pet') healing(turn, skill, targets, held);
            if (kind === 'recharge' && !turn.scene.preparation || kind === 'recharge_pet')
                recharge(turn, skill, targets, states);
            if (kind === 'buff') buff(turn, skill, targets);
            if (kind === 'cleanse') for (const unit of targets) {
                const effect = unit.effects?.find(e => skill.rule.cleanse.some(c => c.category === (e.category ?? e.key)
                    && (c.maxLevel == null || c.maxLevel >= (e.level ?? 1))));
                if (effect) turn.cast('cleanse', skill, unit, 'remove_impairment', isSupport(unit) ? 2 : 1);
            }
            if (kind === 'restore_cp' && pvp) {
                const wounded = targets.filter(u => u.cp < .6 * u.maxCp);
                if (skill.group && wounded.length) turn.cast('heal', skill, self, 'party_cp', wounded.length);
                else for (const unit of wounded) turn.cast('heal', skill, unit, 'restore_cp', 1 - unit.cp / unit.maxCp);
            }
        }
    }
}

module.exports = care;
