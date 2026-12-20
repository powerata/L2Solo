'use strict';

const { speech: botText } = require('./BotSpeechLanguage');
const MINUTE = 60000;

function earnings(actor) {
    return Number(actor.backpack?.fetchItemFromSelfId?.(57)?.fetchAmount?.() || 0);
}

function goal(session) {
    const stats = session.coldLifeState?.stats;
    return stats?.clanPartyObjective?.status === 'open' ? stats.clanPartyObjective.objectiveKey
        : stats?.equipmentPlan?.next?.spotId;
}

function begin(leader, session, now = Date.now()) {
    const actor = leader.actor;
    session.playerHunt = {
        actor, since: now, active: now, progress: now,
        x: actor.fetchLocX(), y: actor.fetchLocY(), exp: session.actor.fetchExp?.(),
        adena: earnings(session.actor), goal: goal(session), wipes: 0
    };
}

function reason(leader, session, now) {
    const hunt = session.playerHunt, actor = leader.actor, bot = session.actor;
    if (!hunt || hunt.actor !== actor || !bot || session.partyJourney) return null;
    const traits = invoke('GameServer/Bot/AI/BotPersona').of(session)?.traits;
    const patience = Math.round(2 * (traits?.commitment ?? 0.5));
    const x = actor.fetchLocX(), y = actor.fetchLocY();
    if (Math.hypot(x - hunt.x, y - hunt.y) > 80 || actor.state?.fetchHits?.() || actor.state?.fetchCasts?.()
        || actor.isDead() || leader.pendingActorTeleport) {
        hunt.active = now;
        hunt.x = x;
        hunt.y = y;
    }
    const exp = bot.fetchExp?.(), adena = earnings(bot);
    if (exp > hunt.exp || adena > hunt.adena) {
        hunt.progress = now;
        // A stationary ranged party can finish a pull between two activity samples.
        if (exp > hunt.exp) hunt.active = now;
    }
    hunt.exp = exp;
    hunt.adena = adena;
    // Leave only in a lull, never interrupt a rescue or strand a supply runner.
    if (bot.isDead() || actor.isDead() || session.pendingActorTeleport || leader.pendingActorTeleport
        || session.clanAllianceQuest || session.supplyErrandPhase || session.companionShopping || session.activeTrade
        || session.currentTargetId || bot.state?.fetchHits?.() || bot.state?.fetchCasts?.()
        || actor.state?.fetchHits?.() || actor.state?.fetchCasts?.()) return null;
    if (hunt.wipes >= ((traits?.resilience ?? 0.5) > 0.7 ? 3 : 2)) return 'wipes';
    if (now - hunt.active >= (5 + patience) * MINUTE) return 'idle';
    if (now - hunt.since >= 3 * MINUTE && goal(session) && goal(session) !== hunt.goal) return 'plans';
    if (now - hunt.progress >= (12 + patience * 2) * MINUTE) return 'progress';
    return null;
}

function review(leader, now) {
    const service = invoke('GameServer/Bot/AI/PartyCompanionService');
    for (const session of service.membersForLeader(leader)) {
        const why = reason(leader, session, now);
        if (!why) continue;
        const text = {
            idle: "I have waited long enough. I'll hunt on my own for a while.",
            progress: "I'm not getting experience or adena here. I'll try another spot.",
            plans: "My plans changed. I need to head back to my own hunt.",
            wipes: "Too many wipes for me. I'm going somewhere safer."
        }[why];
        invoke('GameServer/Bot/BotManager').botTell(session, leader, botText(text));
        service.detach(leader, session, { source: 'bot_left_' + why, refreshPanel: false });
    }
}

module.exports = { begin, review, reason };
