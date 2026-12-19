'use strict';

const Rules = require('../../Skills/C4SkillRules');
const Formulas = require('../../Formulas');

const OFFENSIVE_TYPES = new Set([Rules.DAMAGE, Rules.DAMAGE_EFFECT, Rules.DEATH_LINK,
    Rules.FATAL, Rules.DRAIN, Rules.BLOW, Rules.EFFECT]);

function statOf(actor, name) {
    const value = Number(actor?.['fetchCollective' + name]?.() ?? actor?.['fetch' + name]?.());
    return Number.isFinite(value) ? value : 0;
}

function skillHitMs(speed, skill) {
    const magic = !!skill.fetchSpell?.();
    return Formulas.calcSkillHitTime(skill.fetchHitTime?.() || (magic ? 1000 : 600),
        magic ? speed.castSpd : speed.atkSpd, { magic });
}

module.exports = { OFFENSIVE_TYPES, statOf, skillHitMs };
