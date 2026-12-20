const Capabilities = require('./BotSkillCapabilities');
const Threats = require('./BotPvpThreats');

function healing(session, now) {
    const actor = session.actor;
    return !!(actor?.state?.fetchCasts?.() && Capabilities.isHealSkill(actor.attack?.activeCast?.skill));
}

function stop(session, actor) {
    invoke('GameServer/Bot/CombatAI/execution/Swing').cancel(session);
    actor.attack?.abortCast?.(session, actor);
    actor.attack?.clearTimers?.();
    actor.attack?.resetQueuedEvent?.();
    actor.state?.setHits?.(false);
    actor.state?.setCasts?.(false);
    actor.storedAttack = undefined;
    actor.storedSpell = undefined;
    actor.automation?.abortAll?.(actor);
}

function followSummon(session, actor) {
    for (const pet of [actor?.summon, actor?.pet]) {
        if (pet && pet.controlMode !== 'follow' && Threats.alive(pet) && pet.automation?.scheduleAction &&
            Number(pet.fetchOwnerId?.()) === Number(actor?.fetchId?.())) {
            const Control = invoke('GameServer/Npc/SummonControl');
            // Follow refuses to move while an old hit/cast/chase is active.
            Control.stop(session, pet);
            Control.startFollowOwner(session, actor, pet);
        }
    }
}

module.exports = { healing, stop, followSummon };
