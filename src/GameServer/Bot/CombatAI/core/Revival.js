'use strict';

const { available, known } = require('./Kit');
const { condition, disabled, freeToMove, isSupport, isTank, ratio, reserve } = require('./Scene');
const { gap } = require('./Area');

function canProvide(scene, provider, fighting) {
    if (!(provider.hp > 0) || provider.controlled === false || provider.casting || provider.busy
        || provider.silenced || disabled(provider) || provider.underFire || provider.hazard
        || scene.threats.get(provider.id)?.length) return false;
    if (!fighting) return true;
    if (isTank(scene, provider) || ratio(provider) < .65) return false;
    if (provider.kit.role === 'healer') {
        for (const ally of scene.members.values()) {
            if (ally.hp > 0 && ratio(ally) < .7 && !condition(scene, ally).hold) return false;
        }
    }
    return true;
}

function compare(a, b) {
    return b.priority - a.priority || Number(a.scroll) - Number(b.scroll)
        || Number(a.approach) - Number(b.approach)
        || Number(a.provider.kit.role === 'healer') - Number(b.provider.kit.role === 'healer')
        || b.skill.power - a.skill.power || a.distance - b.distance
        || a.patient.id - b.patient.id || a.provider.id - b.provider.id || a.skill.id - b.skill.id;
}

// In a live rescue the service supplies reachable provider/patient pairs,
// never a chosen skill. A reserved approach stays valid only while safe.
function revival(turn) {
    const scene = turn.scene;
    const { self, members, revival: rescue, pending, raid, preparation, secure } = scene;
    // Managed parties supply path failures, town restarts and casualty
    // authority on their rescue turn. An unrelated pull must not bypass it.
    if (self.managedRevival && !scene.pvp && !rescue) return;
    const fighting = rescue?.combat ?? (!preparation && (raid || scene.pvp || scene.threats.size > 0));
    let best;
    for (const patient of members.values()) {
        if (patient.hp > 0 || patient.visible === false || patient.resurrecting || pending('resurrect', patient.id)
            || raid && fighting && !secure && !isTank(scene, patient)) continue;
        const priority = rescue?.leaderId === patient.id ? 4 : isTank(scene, patient) ? 3 : isSupport(patient) ? 2 : 1;
        const providers = rescue ? rescue.providers.get(patient.id) : [self.id];
        if (!providers) continue;
        for (const id of providers) {
            const provider = members.get(id);
            if (!provider || !canProvide(scene, provider, fighting)) continue;
            const distance = provider === self ? patient.distance : gap(provider, patient);
            const budget = fighting ? Math.max(reserve(provider), provider.maxMp *
                (provider.kit.role === 'healer' ? .35 : .10)) : 0;
            const consider = (skill, scroll) => {
                if (!available(provider, skill, budget)) return;
                const approach = distance > skill.range;
                if (approach && (!freeToMove(provider) || patient.reachable === false)) return;
                const candidate = { patient, provider, skill, scroll, distance, priority, approach };
                if (!best || compare(candidate, best) < 0) best = candidate;
            };
            for (const skill of known(provider, 'resurrect')) {
                if (skill.rule.target === 'corpse_player') consider(skill, false);
            }
            if (rescue?.scroll) consider(rescue.scroll, true);
        }
    }
    if (best?.provider === self) {
        turn.cast('revive', best.skill, best.patient, 'fallen_ally', best.priority, { scroll: best.scroll });
    }
}

module.exports = revival;
