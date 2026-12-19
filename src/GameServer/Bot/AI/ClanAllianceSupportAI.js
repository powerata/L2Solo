const Service = invoke('GameServer/Clan/ClanAllianceService');
const posture = invoke('GameServer/Actor/Generics/Posture');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const LiveCombat = require('../CombatAI/LiveCombat');
const Navigation = invoke('GameServer/Bot/AI/CompanionNavigationRecovery');

function leaderFor(session) {
    const leader = session.followPlayerSession?.actor;
    if (!session.partyCompanion || !leader || leader.isDead?.() || leader.fetchIsOnline?.() === false
        || !leader.effects?.clan_alliance_poison) return null;
    if (!['healer', 'buffer'].includes(Roles.inferRole(session.actor))) return null;
    const state = Service.records.get(Service.clanOf(session.followPlayerSession));
    if (!['gathering', 'cured'].includes(state?.stage) || state.leaderId !== leader.fetchId()) return null;
    const member = state.members.find(m => m.id === Service.idOf(session));
    if (member && (!member.delivered || member.blood && !member.bloodDelivered)) return null;
    return leader;
}

function tick(session, bot, Generics) {
    const leader = leaderFor(session);
    if (!leader || bot.isDead?.()) {
        if (session.clanAllianceSupportLeaderId) {
            delete session.clanAllianceSupportLeaderId;
        }
        return false;
    }
    if (session.clanAllianceSupportLeaderId !== leader.fetchId()) {
        session.clanAllianceSupportLeaderId = leader.fetchId();
        bot.attack?.abortCast?.(session, bot);
        bot.attack?.clearTimers?.();
        bot.state.setCasts?.(false);
        bot.state.setHits?.(false);
        bot.automation?.abortAll?.(bot);
        session.pendingPartyChatResult = undefined;
        session.currentTargetId = undefined;
        if (session.spotRelocation) invoke('GameServer/Bot/AI/BotSpotTravel').cancel(session, bot, 'poisoned_leader');
        const attempt = session.followPlayerSession.partyRevivalAttempt;
        if (attempt?.providerId === bot.fetchId()) session.followPlayerSession.partyRevivalAttempt = null;
        bot.unselect?.();
    }
    session.plan = 'following';
    session.intent = 'support_poisoned_leader';
    const decision = (action, reason) => {
        session.roleDecision = { role: Roles.inferRole(bot), action, reason, targetId: leader.fetchId(), at: Date.now() };
    };
    if (bot.state.fetchCasts?.()) return true;
    const impairments = invoke('GameServer/Effects/EffectStore').impairments(bot);
    if (impairments.disabled) { decision('cannot_heal', 'debuff_control'); return true; }
    const distance = Math.hypot(bot.fetchLocX() - leader.fetchLocX(), bot.fetchLocY() - leader.fetchLocY(), bot.fetchLocZ() - leader.fetchLocZ());
    const owner = session.followPlayerSession;
    const turn = LiveCombat.plan(session, { owner, members: [owner, session], protectId: leader.fetchId() });
    if (LiveCombat.submit(session, Generics, turn)) {
        decision(turn.command.action, turn.command.reason);
        return true;
    }
    if (distance > 250) {
        posture(session, bot, false);
        Navigation.move(session, bot, Service.loc(leader), 'poisoned_leader', { targetActor: leader, arrivalRadius: 200 });
        decision('follow_leader', 'poisoned_leader');
    } else decision('hold_position', 'poisoned_leader');
    return true;
}

module.exports = { leaderFor, tick };
