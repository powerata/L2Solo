'use strict';

const Feedback = require('../../AI/BotActionFeedback');

// SkillExec resolves player and NPC ids asynchronously. During this brief
// lookup the next party member can already be taking its own turn.
const dispatched = new WeakMap();
const LOOKUP_MS = 250;

function record(actor, target, skill, command, now) {
    dispatched.set(actor, { target: new WeakRef(target), skill, at: now,
        claim: { targetId: command.targetId, ability: command.ability,
            effect: command.effect, recipients: command.recipients } });
}

function latest(actor, now) {
    const request = dispatched.get(actor);
    if (!request) return;
    if (now - request.at >= Feedback.RETRY_MS) {
        dispatched.delete(actor);
        return;
    }
    return request;
}

function pending(actor, now) {
    const request = latest(actor, now);
    return !!request && !request.started && now - request.at < LOOKUP_MS;
}

function recipients(actor, group, radius) {
    const ids = [];
    function add(target) {
        if (target && Math.hypot(actor.fetchLocX() - target.fetchLocX(), actor.fetchLocY() - target.fetchLocY()) <= radius)
            ids.push(target.fetchId());
    }
    for (const member of group) {
        add(member);
        add(member.summon ?? member.pet);
    }
    return ids;
}

function claims(actors, now, kitFor) {
    const result = [];
    for (const actor of actors) {
        const request = latest(actor, now);
        const cast = actor.state?.fetchCasts?.() && actor.attack?.activeCast;
        if (!cast) {
            if (pending(actor, now)) result.push(request.claim);
            continue;
        }
        if (request) request.started = true;
        if (cast.landsAt < now || !cast.target) continue;
        const skill = kitFor(actor).byId.get(cast.skill.fetchSelfId());
        if (!skill) {
            if (cast.skill.fetchTargetKind() === 'corpse_player')
                result.push({ ability: 'resurrect', targetId: cast.target.fetchId() });
            continue;
        }
        const effect = skill.ability === 'buff' ? skill.rule.stackFamily || skill.rule.effect : skill.rule.effect;
        result.push({ ability: skill.ability, effect, targetId: cast.target.fetchId(),
            recipients: skill.group ? recipients(actor, actors, skill.range) : undefined });
    }
    return result;
}

module.exports = { record, pending, latest, claims };
