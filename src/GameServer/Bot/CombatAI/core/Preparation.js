'use strict';

const { known, manaCost, usable, stocked } = require('./Kit');
const { distance, disabled, freeToMove, ratio, reserve } = require('./Scene');
const { benefit, buffRoster, canProvide, canReceive, casterSupport, castSpeed, covered, family, matchingEffect } = require('./Buffs');

const REFRESH_MS = 5000;
const SUPPORT_MP = .85;
const BUFF_SLOTS = 20;

function freeSlots(unit) {
    if (unit.freeBuffSlots != null) return unit.freeBuffSlots;
    const active = unit.effects ?? [];
    const excessDebuffs = Math.max(0, active.filter(e => e.type === 'debuff').length - 10);
    return (unit.buffLimit ?? BUFF_SLOTS) - excessDebuffs -
        active.filter(e => e.type !== 'debuff' && !e.toggle && !e.hidden).length;
}

// Compare strength within one stack family only. A party cast beats an
// equally strong single cast when it covers more interested recipients.
function compareSource(a, b) {
    return b.strength - a.strength || b.coverage - a.coverage ||
        b.value - a.value || a.skill.mp - b.skill.mp || a.provider.id - b.provider.id || a.skill.id - b.skill.id;
}

function assignments(snapshot, living) {
    const focus = snapshot.enemies?.find(e => e.id === (snapshot.bossId ?? snapshot.focusId))
        ?? snapshot.enemies?.find(e => e.hp > 0);
    const targets = buffRoster(living);
    const wants = new Map(targets.map(u => [u.id, new Map()]));
    for (const provider of living) {
        if (provider.controlled === false || !provider.kit.partyPve.has('buff')) continue;
        const budget = reserve(provider);
        const context = { self: provider, tankId: snapshot.tankId, hunt: snapshot.hunt, focus,
            raid: snapshot.mode === 'raid' };
        for (const skill of known(provider, 'buff')) {
            // A sustained toggle can be switched on in combat. Requiring it
            // before a pull can spend every turn toggling the same stance.
            if (skill.rule.operateType === 'toggle') continue;
            if (!canProvide(provider, skill) || !usable(provider, skill)
                || manaCost(provider, skill) + budget > provider.maxMp) continue;
            const key = family(skill);
            if (!key) continue;
            const recipients = targets.filter(u => canReceive(provider, u, skill));
            const values = recipients.map(u => benefit(context, u, skill));
            const coverage = skill.group ? values.filter(Boolean).length : 1;
            const strength = skill.rule.stackOrder ?? skill.level;
            for (let i = 0; i < recipients.length; i++) {
                const unit = recipients[i], value = values[i];
                if (!value) continue;
                const current = wants.get(unit.id).get(key);
                const candidate = { provider, skill, key, unit, value, coverage, strength,
                    recipients: skill.group ? recipients : [unit] };
                if (!current || compareSource(candidate, current) < 0) wants.get(unit.id).set(key, candidate);
            }
        }
    }

    // Budget all recipients of an aura, including incidental recipients.
    // Count the cast once and leave slots for short music played at the end.
    const slots = new Map(targets.map(u => [u.id, freeSlots(u)]));
    const selected = new Map(targets.map(u => [u.id, new Set()]));
    const work = [];
    for (const effects of wants.values()) {
        for (const entry of effects.values()) {
            if (!covered(entry.unit, entry.skill, REFRESH_MS)) work.push(entry);
        }
    }
    work.sort((a, b) => b.value - a.value || a.key.localeCompare(b.key) ||
        compareSource(a, b) || a.unit.id - b.unit.id);
    const result = [];
    for (const entry of work) {
        const { key, unit, skill, recipients } = entry;
        if (selected.get(unit.id).has(key)) continue;
        const fresh = recipients.filter(u => !matchingEffect(u, skill));
        if (fresh.some(u => slots.get(u.id) <= 0)) continue;
        for (const u of fresh) slots.set(u.id, slots.get(u.id) - 1);
        for (const u of recipients) selected.get(u.id).add(key);
        result.push(entry);
    }
    return result;
}

function engaged(snapshot, members) {
    if (members.some(u => u.underFire || u.hazard || u.inCombat)) return true;
    const ids = new Set(members.flatMap(u => u.pet ? [u.id, u.pet.id] : [u.id]));
    return snapshot.enemies?.some(e => e.hp > 0 && (ids.has(e.victimId) || e.engaged));
}

function musicDue(snapshot, music) {
    // When the route supplies an ETA, overlap the last casts with the
    // approach. Without one, wait for a pullable target and an assembled camp.
    if (snapshot.pullInMs == null) {
        if (snapshot.hunt && ['recover', 'prepare'].includes(snapshot.hunt.phase)) return false;
        return snapshot.enemies?.some(e => e.hp > 0 && !e.protected && e.visible !== false && e.pullable !== false);
    }
    const duration = new Map();
    for (const { provider, skill } of music) {
        duration.set(provider.id, (duration.get(provider.id) ?? 0) + skill.castMs);
    }
    return snapshot.pullInMs <= Math.max(0, ...duration.values()) + 2000;
}

function planPreparation(snapshot, members) {
    if (!['party_pve', 'raid'].includes(snapshot.mode) || members.length < 2 || snapshot.protectId != null || engaged(snapshot, members)) return null;
    const living = members.filter(u => u.hp > 0);
    const automated = living.filter(u => u.controlled !== false);
    const dead = members.filter(u => !(u.hp > 0));
    if (dead.length && !dead.every(u => u.resurrecting) && !snapshot.revivalPending &&
        !automated.some(u => known(u, 'resurrect').some(s => stocked(u, s) && manaCost(u, s) <= u.maxMp))) {
        return { stage: 'regroup', remaining: 0 };
    }
    const work = assignments(snapshot, living);
    const opening = [], regular = [], music = [];
    for (const entry of work) {
        if (castSpeed(entry.skill) && (casterSupport(entry.unit) || entry.skill.rule.isDance)) opening.push(entry);
        else if (entry.skill.rule.isDance) music.push(entry);
        else regular.push(entry);
    }

    // A cast reservation prevents duplicates, but only a landed effect
    // releases the group. Re-evaluate immediately if a cast was interrupted.
    // The party and the actor must agree before a seated member stands.
    const restIds = new Set(snapshot.hunt?.restIds);
    for (const unit of automated) {
        if (unit.needsRecovery || ratio(unit) < .7 || casterSupport(unit) && unit.mp < SUPPORT_MP * unit.maxMp ||
            unit.kit.caster && unit.mp < .5 * unit.maxMp)
            restIds.add(unit.id);
    }
    const occupied = automated.some(u => disabled(u) || u.busy || u.casting) || snapshot.claims?.some(c => c.ability === 'buff');
    let stage = 'ready';
    if (opening.length) stage = 'cast_speed';
    else if (regular.length) stage = 'buffs';
    else if (restIds.size || living.length < members.length) stage = 'recover';
    else if (occupied || automated.some(u => u.sitting)) stage = 'assemble';
    else if (music.length) stage = musicDue(snapshot, music) ? 'music' : 'await_pull';
    const due = stage === 'cast_speed' ? opening : stage === 'buffs' ? regular : stage === 'music' ? music : [];
    const byProvider = new Map();
    for (const entry of due) {
        if (!byProvider.has(entry.provider.id)) byProvider.set(entry.provider.id, entry);
    }
    // Everyone approaches the same stationary point. Moving just the caster
    // between opposite ends of a spread party can never cover both ends.
    const group = due.filter(entry => entry.skill.group);
    const anchor = living.find(u => u.controlled === false) ?? living.find(u => u.id === snapshot.anchorId)
        ?? living.find(u => u.id === snapshot.tankId) ?? living[0];
    const radius = group.length ? Math.min(...group.map(e => e.skill.range)) / 2 : 0;
    const gather = radius > 0 && group.some(({ provider, recipients, skill }) =>
        recipients.some(u => Math.hypot(u.x - provider.x, u.y - provider.y) > skill.range));
    return { stage, byProvider, restIds, remaining: work.length, gather: gather && { anchor, radius } };
}

function prepareMember(turn) {
    const { preparation, self, pending, members } = turn.scene;
    const { stage, byProvider } = preparation;
    if (preparation.gather) {
        const { anchor, radius } = preparation.gather;
        if (Math.hypot(self.x - anchor.x, self.y - anchor.y) > radius && freeToMove(self)) {
            turn.offer('formation', self.sitting ? { action: 'stand', reason: 'gather_for_buff' }
                : { action: 'reposition', x: anchor.x, y: anchor.y, range: radius, reason: 'gather_for_buff' });
            return;
        }
    }
    const entry = byProvider.get(self.id);
    const required = entry ? manaCost(self, entry.skill) + reserve(self) : 0;
    const rest = required > self.mp || preparation.restIds.has(self.id) && (self.sitting || !entry)
        || self.sitting && self.kit.musician && entry && self.mp < self.maxMp * SUPPORT_MP;
    if (rest) {
        turn.offer('restore', { action: self.sitting ? 'wait' : 'sit', reason: 'restore_before_pull' });
        return;
    }
    if (self.sitting && (entry || stage === 'assemble')) {
        turn.offer('restore', { action: 'stand', reason: 'prepare_to_pull' });
        return;
    }
    turn.offer('rest', { action: 'wait', reason: stage === 'await_pull' ? stage : 'await_' + stage });
    if (!entry || pending('buff', entry.unit.id, entry.key)) return;

    const { skill, key, recipients } = entry;
    const locate = unit => unit.petOwnerId == null ? members.get(unit.id) : members.get(unit.petOwnerId).pet;
    if (skill.group) {
        const outside = recipients.map(locate).find(u => distance(self, u) > skill.range);
        if (outside) return;
    }
    const target = skill.group ? self : locate(entry.unit);
    turn.cast('preparation', skill, target, stage, entry.value, { effect: key, recipients: recipients.map(u => u.id) });
}

module.exports = { planPreparation, prepareMember };
