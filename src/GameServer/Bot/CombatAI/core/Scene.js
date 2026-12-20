'use strict';

const { known, stocked, available, manaCost } = require('./Kit');

const modes = {
    solo_pve: {}, party_pve: { party: true }, raid: { party: true, raid: true },
    solo_pvp: { pvp: true }, party_pvp: { pvp: true, party: true }, siege: { pvp: true, party: true }
};
const ratio = unit => unit.hp / unit.maxHp;
const has = (unit, key) => unit.effects?.some(e => e.key === key || e.category === key);
const sleeping = unit => has(unit, 'sleep') || has(unit, 'fear');
const disabled = unit => unit.disabled || sleeping(unit) || has(unit, 'stun') || has(unit, 'paralyze');
const visible = unit => unit.visible !== false && !unit.protected && unit.hp > 0 && Number.isFinite(unit.distance);
const distance = (self, unit) => self === unit ? 0 : unit.distance ?? Infinity;
const isSupport = unit => unit?.kit?.role === 'healer' || unit?.kit?.role === 'buffer';
const isArcher = unit => unit.kit.role === 'archer' || !!(unit.weaponMask & 32);
const isTank = (scene, unit) => unit.id === scene.tankId;
const isBoss = (scene, enemy) => enemy.id === scene.bossId || enemy.raidBoss;
const freeToMove = unit => !unit.rooted && !has(unit, 'root') && !unit.immobile;

function primary(unit, target) {
    for (const id of unit.kit.primary) {
        const spell = unit.kit.byId.get(id);
        if (!spell || !stocked(unit, spell) || target?.effectiveness?.[id] < .5) continue;
        return spell;
    }
}

function reserve(unit) {
    if (unit.kit.role === 'tank') return 2 * (unit.kit.byId.has(28) ? manaCost(unit, unit.kit.byId.get(28)) : 0);
    if (unit.kit.musician) return unit.kit.byId.get(110)?.mp ?? 0;
    if (!isSupport(unit)) return 0;
    let cost = 0;
    for (const skill of known(unit, 'heal')) {
        if (skill.rule.target === 'friendly' && !skill.group) cost = Math.max(cost, manaCost(unit, skill));
    }
    return Math.min(unit.maxMp, cost ? 2 * cost : Math.ceil(.2 * unit.maxMp));
}

// The healer and the damage dealer derive the same intent from the same
// aggro observations. There is no persistent "don't heal" flag to clear.
function condition(scene, unit) {
    const threats = scene.threats.get(unit.id) || [];
    const safe = !scene.pvp && !threats.length && !unit.underFire && !unit.hazard
        && (!scene.raid || scene.secure) && !disabled(unit);
    const book = unit.kit.byId;
    const btm = book.get(1157);
    const link = book.get(1159);
    const canLower = btm && btm.hp > 0 && unit.hp - btm.hp >= .12 * unit.maxHp;
    const low = ratio(unit) <= .30;
    let intent = 'normal';
    if (safe && scene.raid && !unit.silenced && link && stocked(unit, link)
        && (unit.kit.base === 13 || unit.kit.base === 40) && ratio(unit) >= .12 && (low || canLower)) {
        intent = low ? 'maintain_cdl' : 'prepare_cdl';
    } else if (safe && low && unit.kit.role === 'destroyer' && scene.focus
        && !unit.sitting && !has(unit, 'frenzy') && !has(unit, 'guts') && available(unit, book.get(176))) {
        intent = 'prepare_frenzy';
    }
    const spell = intent === 'maintain_cdl' ? link : primary(unit, scene.focus);
    const budget = reserve(unit);
    return { threats, safe, intent, hold: intent !== 'normal', spell, budget,
        mainCost: spell ? manaCost(unit, spell) : (isSupport(unit) ? Math.ceil(budget / 2) : 0) };
}

// A root prevents closing the gap. A charged fighter may still have
// a usable single-target attack beyond the reach of the weapon.
function rangedAttackReady(scene, enemy) {
    const { self } = scene;
    if (!scene.pvp || !scene.allowed.has('attack_skill') || isArcher(self) && self.noAmmo) return false;
    return known(self, 'attack_skill').some(skill =>
        skill.range >= enemy.distance && !skill.rule.mobOnly && (!skill.rule.undeadOnly || enemy.undead)
        && !['aura', 'area', 'front_area'].includes(skill.rule.sourceTarget)
        && (skill.rule.requires?.charges ?? 0) <= (self.charges ?? 0)
        && !enemy.forbiddenSkills?.has(skill.id) && available(self, skill, reserve(self)));
}

function selectFocus(scene) {
    const { self, targets, raid, pvp, focusId, members } = scene;
    let best, highest = -Infinity;
    for (const enemy of targets) {
        if (sleeping(enemy) || scene.pending('control', enemy.id, 'sleep') || scene.pending('control', enemy.id, 'fear')) continue;
        if (raid && isTank(scene, self) && enemy.id === scene.bossId) return enemy;
        const victim = members.get(enemy.victimId);
        let score = enemy.id === focusId ? 160 : 0;
        if (enemy.id === self.targetId) score += 15;
        if (pvp) {
            if (enemy.casting === 'heal') score += 70;
            else if (enemy.casting) score += 25;
            if (enemy.role === 'healer') score += 45;
            if (ratio(enemy) < .3) score += 50;
            if (isSupport(victim)) score += 40;
        } else {
            if (raid && isBoss(scene, enemy)) score += 45;
            if (raid && enemy.raidMinion) score += enemy.healer ? 180 : 90;
            if (victim) score += isSupport(victim) ? 70 : 25;
            if (ratio(enemy) <= .15) score += 10;
        }
        if (!freeToMove(self) && enemy.distance > (self.attackRange ?? (isArcher(self) ? 500 : 40))
            && !self.kit.caster && !self.kit.skills.control && !rangedAttackReady(scene, enemy)) continue;
        if (!best || score > highest || score === highest &&
            (enemy.distance - best.distance || enemy.id - best.id) < 0) {
            best = enemy;
            highest = score;
        }
    }
    return best;
}

function observe(snapshot) {
    const { mode, self, allies = [], enemies = [], claims = [] } = snapshot;
    if (!Object.hasOwn(modes, mode)) throw new RangeError('Unknown combat mode ' + mode);
    const rules = modes[mode];
    const members = new Map([[self.id, self]]);
    if (rules.party) for (const ally of allies) if (ally.id !== self.id) members.set(ally.id, ally);
    const threats = new Map();
    const opponents = enemies.filter(visible);
    // Idle mobs are visible to area safety checks. Only the group hunt
    // can promote a candidate into an actual combat target.
    const targets = opponents.filter(e => !e.observeOnly && !e.pullCandidate);
    for (const enemy of opponents) {
        if (enemy.victimId == null || disabled(enemy)) continue;
        if (!threats.has(enemy.victimId)) threats.set(enemy.victimId, []);
        threats.get(enemy.victimId).push(enemy);
    }
    const tank = members.get(snapshot.tankId) ?? snapshot.raidTank;
    const boss = opponents.find(e => e.id === snapshot.bossId);
    const hunt = mode === 'party_pve' ? snapshot.hunt : null;
    const pack = hunt && new Set(hunt.packIds);
    const scene = {
        ...rules, protectId: snapshot.protectId, revival: snapshot.revival, fleeing: snapshot.fleeing, avoidAreaDamage: snapshot.avoidAreaDamage, self, members, threats, enemies: opponents, mode, boss, tank,
        corpses: enemies.filter(e => e.hp <= 0 && !e.consumed && e.visible !== false),
        hunt, pack, targets: pack ? opponents.filter(e => !e.observeOnly && pack.has(e.id)) : targets,
        tankId: hunt?.pullerId ?? snapshot.tankId, bossId: snapshot.bossId, focusId: hunt?.focusId ?? snapshot.focusId,
        secure: !!(tank?.hp > 0 && boss && boss.victimId === tank.id && !disabled(tank)),
        allowed: rules.pvp ? (rules.party ? self.kit.partyPvp : self.kit.pvp)
            : (rules.party ? self.kit.partyPve : self.kit.pve),
        addsReturned: rules.raid && snapshot.bossId != null && opponents.some(e => e.respawned &&
            (e.raidMinion || e.ownerId === snapshot.bossId || e.bossId === snapshot.bossId)),
        pending: (ability, id, effect) => claims.some(c => c.ability === ability &&
            (c.targetId === id || c.recipients?.includes(id)) && (!effect || effect === c.effect))
    };
    if (snapshot.revival?.scroll && !scene.allowed.has('resurrect'))
        scene.allowed = new Set([...scene.allowed, 'resurrect']);
    scene.focus = selectFocus(scene);
    scene.state = condition(scene, self);
    return scene;
}

module.exports = { observe, condition, ratio, distance, has, sleeping, disabled, freeToMove,
    isSupport, isArcher, isTank, isBoss, primary, reserve };
