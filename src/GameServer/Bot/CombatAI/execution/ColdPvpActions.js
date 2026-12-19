'use strict';

const Profile = require('../../Population/ColdCombatProfile');
const { area, gap, inCone } = require('../core/Area');
const { sleeping } = require('../core/Scene');
const { recipients } = require('../core/Buffs');
const { record, petId } = require('../input/ColdSnapshot');
const { active } = require('./ColdPvpEffects');
const Items = require('../SkillItems');
const Rules = require('../../../Skills/C4SkillRules');
const HitRules = require('../../../Combat/HitRules');

function protectedTarget(target, allies, at) {
    return sleeping({ effects: active(target, at) }) || allies.some(f => f.vitals.hp > 0 &&
        f.pending?.targetId === target.id && ['sleep', 'fear'].includes(f.pending.effect));
}

// Keep only the immutable facts required to land this cast in another
// simulation slice. Neither a fighter reference nor a skill object is saved.
function startCast(combat, caster, scene, command, at, until) {
    const { self, allies } = scene;
    const skill = record(caster, command.skillId);
    const rank = self.kit.byId.get(command.skillId);
    if (!skill || !rank) return null;
    const shot = combat.loadColdShot(caster, skill);
    const delay = Math.max(1, Math.ceil(combat.actionDelayMs(caster.profile, skill, shot?.spiritshot)));
    if (at + delay > until) return null;
    if (!(command.ability === 'summon' && self.freeSummon) && !Items.consume(caster.inventory, skill)) return null;
    if (shot) combat.spendColdShot(caster);
    const power = HitRules.skillPower(rank.rule, rank.power, self.hp, self.maxHp);
    combat.spendSkill(caster, skill, at, command.mpCost);
    caster.vitals.hp = Math.max(1, caster.vitals.hp - rank.hp);
    caster.readyAt += delay;
    caster.skills++;
    const kind = command.ability === 'attack_skill' ? 'attack' : command.ability;
    const behind = scene.enemies.some(enemy => enemy.id === command.targetId && enemy.behind);
    const targets = command.recipients ?? (rank.group && rank.rule.target !== 'enemy'
        ? recipients(scene, rank, [self, ...allies]).map(unit => unit.id) : undefined);
    return { ...command, kind, landsAt: at + delay, magic: rank.magic, power, behind, recipients: targets,
        ...(shot && { shot: { soulshot: shot.soulshot, spiritshot: shot.spiritshot, blessedSpiritshot: shot.blessedSpiritshot } }) };
}

function resumeCast(caster, status, allies, opponents, at) {
    const paid = caster.pending;
    caster.pending = null;
    if (paid.magic ? status.silenced : status.physicalMute) return null;
    const skill = record(caster, paid.skillId);
    if (!skill || skill.level !== paid.level) return null;
    const hostile = paid.kind === 'attack' || paid.kind === 'control';
    const target = (hostile ? opponents : allies).find(f => f.id === paid.targetId ||
        !hostile && petId(f) === paid.targetId && f.summon?.hp > 0 && f.summon.expiresAt > at);
    if (!target || target.vitals.hp <= 0 || hostile && protectedTarget(target, allies, at)) return null;
    const rule = Rules.resolveCached(skill);
    if (rule.effectRange > 0 && gap(caster, target) > rule.effectRange) return null;
    const recipients = paid.recipients && rule.radius > 0
        ? paid.recipients.filter(id => allies.some(f => (f.id === id || petId(f) === id) && gap(caster, f) <= rule.radius))
        : paid.recipients;
    return { ...paid, skill, target, recipients };
}

// Re-evaluate the footprint against current legal opponents, including
// movement or crowd control since the cast started. Never acquire a new aim.
function hitTargets(caster, action, allies, opponents, at) {
    const { skill, target } = action;
    const pole = action.action === 'basic_attack' && !!(caster.profile.weaponMask & 64);
    const rule = skill && Rules.resolveCached(skill);
    if (!pole && !(rule && area({ rule }))) return [target];
    const radius = pole ? action.range : rule.radius;
    const shape = pole ? 'front_area' : rule.sourceTarget;
    const aim = { x: target.x, y: target.y, distance: gap(caster, target) };
    return opponents.filter(f => {
        const distance = gap(shape === 'area' ? target : caster, f);
        if (distance > radius || protectedTarget(f, allies, at)) return false;
        if (shape !== 'front_area') return true;
        return inCone(caster, aim, { x: f.x, y: f.y, distance }, rule?.angle ?? 120);
    });
}

function petStrike(caster, allies, opponents, at) {
    const target = opponents.find(f => f.id === caster.petTargetId);
    if (!target || !caster.summon?.active || !(caster.summon.expiresAt > at) ||
        protectedTarget(target, allies, at)) {
        caster.petTargetId = null;
        caster.petPosition = null;
        return null;
    }
    // Servitors have their own clock. Moving the master never brings a
    // following melee strike into range of a distant or fleeing opponent.
    const position = caster.petPosition;
    const distance = gap(position, target);
    const remaining = Math.max(0, distance - (caster.summon.atkRadius || 40));
    const speed = caster.summon.runSpd || caster.profile.runSpd || 1;
    const travel = Math.min(remaining, speed * (at - position.at) / 1000);
    const factor = distance > 0 ? travel / distance : 0;
    caster.petPosition = { x: position.x + (target.x - position.x) * factor,
        y: position.y + (target.y - position.y) * factor, at };
    if (travel < remaining) {
        caster.summonReadyAt += Math.max(100, Math.min(1000, Math.ceil(1000 * (remaining - travel) / speed)));
        return null;
    }
    caster.summonReadyAt += Profile.summonAttackMs(caster.summon);
    return { action: 'pet_attack', target, kind: 'attack', reason: 'servitor_focus' };
}

module.exports = { startCast, resumeCast, hitTargets, petStrike };
