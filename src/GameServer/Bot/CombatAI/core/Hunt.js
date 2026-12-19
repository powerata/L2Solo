'use strict';

const { area, gap } = require('./Area');
const { known, stocked } = require('./Kit');
const { disabled, ratio, sleeping } = require('./Scene');

// One shared observation per party. Previous phase/pack and last pull outcome
// are supplied by the caller. There are no timers or orders queued here.
const pole = u => !!(u.weaponMask & 64) && !u.hitMainTarget;
const mage = u => u.kit.role === 'mage' &&
    known(u, 'attack_skill').some(s => area(s) && s.magic && stocked(u, s) && !s.rule.undeadOnly);
const nearest = (origin, units) => units.reduce((a, b) => !a ||
    (gap(origin, b) - gap(origin, a) || b.id - a.id) < 0 ? b : a, null);

function capacity(puller, damage, healers, mobs, last) {
    // Start with a small pull. Only a comfortable clear grows the next one.
    const higher = mobs.some(e => e.level > puller.level + 2);
    const ceiling = Math.min(12, 3 + damage * 2 + (healers - 1) * 2 - (higher ? 2 : 0));
    const baseline = 3 + Math.min(2, damage - 1);
    let goal = baseline;
    if (last?.size > 0) {
        const failed = last.deaths > 0 || last.minHp < .3 || last.healerMp < .2;
        const comfortable = last.minHp > .6 && last.healerMp > .5;
        goal = failed ? last.size - 2 : comfortable ? last.size + 1 : last.size;
    }
    return Math.max(1, Math.min(ceiling, goal));
}

// Linked spawns are indivisible. A lone mob from an oversized family is
// not an invitation to pull the whole camp.
function nextPull(puller, candidates, slots) {
    const sizes = new Map();
    for (const unit of candidates) {
        if (unit.packId != null) sizes.set(unit.packId, (sizes.get(unit.packId) ?? 0) + 1);
    }
    return nearest(puller, candidates.filter(u => (sizes.get(u.packId) ?? 1) <= slots));
}

function planHunt({ mode, camp, members, enemies, previousHunt: prev, lastPull, loot = [], tankId }) {
    if (mode !== 'party_pve' || !camp) return null;
    const living = members.filter(u => u.hp > 0);
    const tanks = living.filter(u => u.controlled !== false && u.kit.role === 'tank');
    const puller = tanks.find(u => u.id === tankId) ?? nearest(camp, tanks)
        ?? nearest(camp, living.filter(u => u.controlled !== false && u.kit.base === 3 && pole(u)));
    const healers = living.filter(u => u.kit.role === 'healer');
    const melee = living.filter(pole);
    const casters = living.filter(mage);
    const style = melee.length >= casters.length ? 'physical' : 'magic';
    const dealers = style === 'physical' ? melee : casters;
    if (!puller || !dealers.length || !healers.length) return null;

    const ids = new Set(members.flatMap(u => u.pet ? [u.id, u.pet.id] : [u.id]));
    const active = [], candidates = [];
    for (const e of enemies) {
        if (e.hp <= 0 || e.raidBoss || e.protected || e.visible === false) continue;
        if (ids.has(e.victimId) || e.engaged && prev?.packIds.includes(e.id)) active.push(e);
        else if (e.victimId == null && !sleeping(e) && e.pullable !== false && e.reachable !== false
            && gap(e, camp) <= (camp.radius ?? 1500)) candidates.push(e);
    }
    const base = { style, camp, pullerId: puller.id, packIds: active.map(e => e.id) };
    const limit = active.length && prev?.limit ? prev.limit : capacity(puller, dealers.length, healers.length, candidates, lastPull);
    const phase = (name, extra) => ({ ...base, limit, phase: name, ...extra });
    const danger = living.length < members.length || ratio(puller) < .55 ||
        healers.every(u => disabled(u) || u.mp < .25 * u.maxMp);
    const loose = nearest(puller, active.filter(e => e.victimId != null && e.victimId !== puller.id && !disabled(e)));
    const next = nextPull(puller, candidates, limit - active.length);

    if (!active.length) {
        const lootable = loot.filter(item => item.collectible !== false);
        const sweep = enemies.some(e => e.hp <= 0 && e.sweepable && !e.consumed &&
            living.some(u => u.controlled !== false && u.kit.skills.sweep && (e.spoilerId == null || e.spoilerId === u.id)));
        const restIds = living.filter(u => u.controlled !== false && (ratio(u) < .7 ||
            (u.kit.role === 'healer' || mage(u)) && u.mp < .5 * u.maxMp)).map(u => u.id);
        if (sweep || lootable.length || danger || restIds.length) {
            const item = nearest(camp, lootable);
            return phase('recover', { restIds, item, collectorId: item && nearest(item, living).id });
        }
        // Never allow an oversized social pull by falling back to an
        // unrestricted target scan. After a wipe the group may pull one.
        if (!next || camp.stalled) return phase('prepare');
        if (limit < 3 || candidates.length < 3) {
            const packIds = next.packId == null ? [next.id]
                : candidates.filter(e => e.packId === next.packId).map(e => e.id);
            return phase('single', { focusId: next.id, packIds });
        }
        if (living.some(u => u.controlled !== false && (disabled(u) || u.sitting || u !== puller && gap(u, camp) > 350)))
            return phase('prepare');
    }
    if (loose || danger) return phase('hold', { focusId: loose?.id, emergency: true });
    if (prev?.phase === 'single' && active.length) return phase('single');
    if (prev?.phase === 'burst' && active.length) return phase('burst');
    if (next && !camp.stalled && (!active.length || prev?.phase === 'collect'))
        return phase('collect', { nextId: next.id });

    if (gap(puller, camp) > 100 && !camp.stalled) return phase('return');
    const close = active.filter(e => gap(e, puller) <= 150);
    const waiting = active.some(e => !e.ranged && !disabled(e) && gap(e, puller) > 150);
    if (waiting && close.length < Math.min(active.length, 3) && !camp.stalled) return phase('stack');
    if (prev?.phase !== 'hold' && active.length >= 3) return phase('hold');
    return phase('burst');
}

module.exports = planHunt;
