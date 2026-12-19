'use strict';

const Allowed = require('../AllowedActions');
const Casts = require('../input/LiveCasts');
const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const posture = invoke('GameServer/Actor/Generics/Posture');
const Swing = require('./Swing');
const Movement = require('./LiveMovement');
const Items = require('../../../Items/C4ItemSkills');

function selectEnemy(session, actor, id) {
    session.currentTargetId = id;
    if (actor.fetchDestId() === id) return;
    // Pet and item orders consult the selection synchronously. A delayed
    // Select packet would still leave the previous victim selected here.
    actor.setDestId(id);
    if (!session.botSession) session.dataSendToMe(invoke('GameServer/Network/Response').destSelected(id));
}

function targetOf(actor, id, context) {
    if (actor.fetchId() === id) return actor;
    if (context.target?.fetchId() === id) return context.target;
    return context.actors?.get(id);
}

function stopMovement(session, actor) {
    if (actor.state.fetchTowards() || session.pendingPathRequest || session.moveTimer)
        actor.automation.abortAll(actor);
}

function cast(session, actor, Generics, command, target, now) {
    const skill = actor.skillset.fetchSkill(command.skillId);
    if (!skill || !Restrictions.canCast(actor) || !actor.canUseSkill(skill, now)
        || command.level != null && skill.fetchLevel() !== command.level) return false;
    const kind = skill.fetchTargetKind();
    const hostile = kind === 'enemy';
    const id = command.targetId;
    if (hostile && id !== actor.fetchId()) selectEnemy(session, actor, id);
    if (target) Casts.record(actor, target, skill, command, now);
    // SkillExec treats friendly NPCs as non-castable. Members' pets in
    // the observed roster are legal recipients of targeted player buffs.
    if (kind === 'friendly' && (target?.fetchIsSummon?.() || target?.fetchIsPet?.())) {
        const owner = target.fetchOwnerId();
        actor.automation.scheduleAction(session, actor, target, skill.fetchDistance(), () => {
            if (session.actor !== actor || actor.state.isBlocked() || actor.state.fetchDead()
                || target.state.fetchDead() || target.fetchOwnerId() !== owner || !Restrictions.canCast(actor)) return;
            actor.attack.remoteHit(session, target, skill);
        });
        return true;
    }
    if (['self', 'party', 'ally', 'corpse_ally'].includes(kind) || skill.fetchSemantic()?.sourceTarget === 'aura')
        stopMovement(session, actor);
    Generics.skillExec(session, actor, { id, selfId: command.skillId, ctrl: hostile });
    return true;
}

function useItem(session, actor, command) {
    const bag = actor.backpack;
    const item = bag.fetchItemFromSelfId(command.itemId);
    if (!item || !(item.fetchAmount() > 0) || item.fetchPetLocked?.()) return false;
    const row = Items.resolve(command.itemId);
    const skill = row && bag.buildItemSkill(row);
    if (!skill || !actor.canUseSkill(skill)) return false;
    if (command.action === 'soul_crystal') {
        selectEnemy(session, actor, command.targetId);
        return bag.useDrainSoulItem(session, item.fetchId(), row, skill);
    }
    bag.useItem(session, item.fetchId());
    return true;
}

function castScroll(session, actor, command, target, context) {
    const skill = context.revivalScroll;
    const attempt = context.owner?.partyRevivalAttempt;
    if (!skill || !attempt || attempt.providerId !== actor.fetchId() || attempt.targetId !== command.targetId
        || skill.fetchSelfId() !== command.skillId || !target?.state.fetchDead() || !Restrictions.canCast(actor)) return false;
    Casts.record(actor, target, skill, command, context.now);
    actor.automation.scheduleAction(session, actor, target, skill.fetchDistance(), () => {
        if (context.owner.partyRevivalAttempt !== attempt || session.actor !== actor || actor.state.isBlocked()
            || actor.state.fetchDead() || !target.state.fetchDead()) return;
        castResolved(session, actor, target, skill, 'scroll');
    }, { allowDeadTarget: true });
    return true;
}

// Each dispatch consumes only the command passed by the decision core.
// Native handlers own range, permissions, consumption, damage and landing.
function execute(session, actor, Generics, command, context = {}) {
    if (!command || session.actor !== actor || actor.state.fetchDead()) return false;
    const { action, targetId } = command;
    if (action === 'wait' && command.reason === 'committed') return true;
    if (actor.state.fetchCasts() || actor.state.fetchHits() || actor.state.fetchAnimated()) return true;
    if (action !== 'basic_attack') Swing.cancel(session);
    if (action === 'wait') return true;
    if (!Restrictions.canUseBasicAction(actor)) return false;
    if (action === 'sit' || action === 'stand') {
        if (action === 'sit') stopMovement(session, actor);
        posture(session, actor, action === 'sit');
        actor.automation.replenishVitals(actor);
        return true;
    }
    if (actor.state.fetchSeated() || actor.state.fetchPickinUp()) return false;
    const target = targetOf(actor, targetId, context);
    if (context.actors && targetId != null && !target && action !== 'pickup') return false;
    switch (action) {
        case 'basic_attack':
            if (!targetId || !Restrictions.canAttack(actor) || !Allowed.allows(actor, 'basic_attack')) return false;
            selectEnemy(session, actor, targetId);
            Swing.request(session, actor, targetId);
            Generics.attackExec(session, actor, { id: targetId, ctrl: true });
            return true;
        case 'cast':
            if (command.scroll) return castScroll(session, actor, command, target, context);
            return cast(session, actor, Generics, command, target, context.now ?? Date.now());
        case 'pet_attack': {
            const Control = invoke('GameServer/Npc/SummonControl');
            const pet = Control.activeSummon(actor);
            if (!pet || pet.fetchId() !== command.petId || !target || target.state?.fetchDead?.()) return false;
            selectEnemy(session, actor, targetId);
            Control.attack(session, actor, pet);
            return true;
        }
        case 'pickup':
            Generics.pickupExec(session, actor, { id: targetId });
            return true;
        case 'soul_crystal':
        case 'potion':
            return useItem(session, actor, command);
        case 'reposition':
        case 'retreat':
            return Movement.execute(session, actor, command, target, context);
        default:
            return false;
    }
}

// Explicit chat/quest commands supply both skill and patient.
function requestHeal(session, actor, Generics, target, skill, reason = 'heal_requested') {
    if (!skill || !target || actor.state.fetchDead() || actor.state.fetchPickinUp()
        || !Allowed.allows(actor, 'heal', { party: true })) return false;
    const command = { action: 'cast', ability: 'heal', targetId: target.fetchId(), skillId: skill.fetchSelfId(), reason };
    // The native one-slot queue owns explicit orders received during a
    // posture animation or another cast, just like a player's skill button.
    Swing.cancel(session);
    if (actor.state.fetchSeated()) posture(session, actor, false);
    return cast(session, actor, Generics, command, target, Date.now());
}

// Siege orders and consumable scrolls supply a resolved skill instead
// of a learned rank addressable through the normal packet handler.
function castResolved(session, actor, target, skill, ability) {
    if (!target || !skill || !Restrictions.canCast(actor)) return false;
    if (ability !== 'siege' && ability !== 'scroll' && !Allowed.allows(actor, ability)) return false;
    Swing.cancel(session);
    actor.attack.remoteHit(session, target, skill);
    return true;
}

module.exports = { execute, castResolved, requestHeal };
