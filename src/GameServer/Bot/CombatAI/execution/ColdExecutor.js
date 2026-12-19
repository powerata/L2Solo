'use strict';

const Formulas = require('../../../Formulas');
const { coldRestRegenPerTick } = require('../../Population/ColdRest');
const DangerRule = require('../../AI/DangerRule');
const ColdMobAction = require('../../Population/ColdMobAction');

// ColdClock already credits non-raid hunts when a slice closes. The raid
// clock advances inside the fight so a caster can wake and cast in this slice.
function regenerate(fighters, previous, time, start) {
    const ticks = (time - previous) / Formulas.REGEN_TICK_MS;
    if (!(ticks > 0)) return;
    for (const f of fighters) {
        const v = f.vitals;
        if (!(v.hp > 0) || v.hp >= v.maxHp && v.mp >= v.maxMp) continue;
        if (f.regenProfile !== f.profile || f.regenSitting !== !!f.sitting) {
            f.regenProfile = f.profile;
            f.regenSitting = !!f.sitting;
            f.regenRate = coldRestRegenPerTick(f.state, { profile: f.profile, timestamp: start + previous, standing: !f.sitting });
        }
        v.hp = Math.min(v.maxHp, v.hp + ticks * f.regenRate.hp);
        v.mp = Math.min(v.maxMp, v.mp + ticks * f.regenRate.mp);
    }
}

function posture(fighter, action, raid, time) {
    if (!raid && action === 'sit') fighter.seatedAt = time;
    if (!raid && action === 'stand') {
        fighter.seatedMs = (fighter.seatedMs || 0) + time - (fighter.seatedAt || 0);
    }
    fighter.sitting = action === 'sit';
    fighter.readyAt += 2500;
}

function retreat(fighter, mob, time, party) {
    const speed = Number(fighter.profile.runSpd) || 1;
    const duration = Math.ceil(DangerRule.EMERGENCY_RETREAT_DISTANCE * 1000 / speed);
    // A faster monster keeps striking. A slower melee attacker needs to
    // close the gap unless it switches to a different party member.
    if (party && ColdMobAction.meleeOnly(mob) && speed > mob.runSpd && mob.runSpd > 0) {
        fighter.outOfReachUntil = time + duration;
        fighter.inReachUntil = time + DangerRule.reachMs(mob.atkRadius, speed, mob.runSpd);
    }
    fighter.readyAt += duration;
}

module.exports = { regenerate, posture, retreat };
