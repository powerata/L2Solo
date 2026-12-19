'use strict';

const { sleeping } = require('./Scene');

const area = skill => ['aura', 'area', 'front_area'].includes(skill.rule.sourceTarget);
const gap = (a, b) => a === b ? 0 : Math.hypot(a.x - b.x, a.y - b.y);

function inCone(self, aim, enemy, angle) {
    if (enemy === aim || enemy.distance === 0) return true;
    const dot = (enemy.x - self.x) * (aim.x - self.x) + (enemy.y - self.y) * (aim.y - self.y);
    return dot >= enemy.distance * aim.distance * Math.cos(angle * Math.PI / 360);
}

function protectedTarget(scene, enemy) {
    return enemy.observeOnly || enemy.pullCandidate && !scene.pack?.has(enemy.id) || sleeping(enemy) || scene.pending('control', enemy.id, 'sleep')
        || scene.pending('control', enemy.id, 'fear') || scene.pack && !scene.pack.has(enemy.id);
}

// Count targets inside the actual footprint. Unknown secondary positions
// never increase the count. An aura needs distances only, a cone needs XY.
function coverage(scene, aim, shape, radius, angle, unspoiled) {
    let count = 0;
    for (const enemy of scene.enemies) {
        const distance = shape === 'area' ? gap(aim, enemy) : enemy.distance;
        if (!(distance <= radius)) continue;
        if (shape === 'front_area' && !inCone(scene.self, aim, enemy, angle)) continue;
        if (protectedTarget(scene, enemy)) return 0;
        if (!unspoiled || !enemy.spoiled) count++;
    }
    return count;
}

function bestArea(scene, skill, unspoiled = false) {
    if (scene.avoidAreaDamage) return null;
    const { sourceTarget, radius } = skill.rule;
    if (sourceTarget === 'aura') {
        const target = scene.targets.find(e => e.distance <= radius && !protectedTarget(scene, e));
        if (!target) return null;
        return { target, count: coverage(scene, target, sourceTarget, radius, 360, unspoiled) };
    }
    let best;
    for (const target of scene.targets) {
        if (target.distance > skill.range || protectedTarget(scene, target)) continue;
        const count = coverage(scene, target, sourceTarget, radius, skill.rule.angle ?? 120, unspoiled);
        if (!best || count > best.count || count === best.count &&
            (target === scene.focus || best.target !== scene.focus && target.id < best.target.id)) best = { target, count };
    }
    return best;
}

function poleAim(scene, range) {
    let best;
    for (const target of scene.targets) {
        if (target.distance > range || protectedTarget(scene, target)) continue;
        const count = coverage(scene, target, 'front_area', range, scene.self.attackAngle ?? 120, false);
        if (count && (!best || count > best.count || count === best.count &&
            (target === scene.focus || best.target !== scene.focus && target.id < best.target.id))) best = { target, count };
    }
    return best;
}

module.exports = { area, bestArea, poleAim, gap, inCone };
