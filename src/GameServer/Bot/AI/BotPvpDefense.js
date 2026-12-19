const LiveCombat = require('../CombatAI/LiveCombat');
const { speech: botText } = require('./BotSpeechLanguage');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const Risk = invoke('GameServer/Bot/AI/BotPvpRisk');
const Tactics = invoke('GameServer/Bot/AI/BotPvpTactics');
const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const Voice = invoke('GameServer/Bot/AI/BotChatVoice');
const Config = require('../Population/PopulationConfig');
const Aggression = require('../../Social/PvpAggression');
const Policy = require('./BotPvpPolicy');
const Position = require('./BotPvpPositioning');

const CRITICAL_HP = 0.15;
const ESCAPE_DISTANCE = 1800;

function chat(session, threat, action, BotAI, now, rng) {
    if (now < Number(session.nextPvpChatAt || 0)) return;
    session.nextPvpChatAt = now + 30000;
    // Both paths share the existing population-wide/speaker budgets. Offer
    // global first so a local line does not suppress its own global attempt.
    if (rng() < 0.3 && invoke('GameServer/Bot/Population/BotGlobalChat').announceAttack(session, threat, now)) return;
    const budget = invoke('GameServer/Bot/AI/BotChatterBudget');
    if (!budget.canSend(session, 'pvp_attack', now)) return;
    const name = String(threat.fetchName?.() || 'You').replace(/\s+/g, ' ').slice(0, 24);
    const lines = action === 'flee'
        ? [botText("{0}, find someone who actually wants to fight.", name), botText("I'm not dying for your entertainment, {0}.", name)]
        : Voice.trait(session, 'assertiveness') > 0.6
            ? [botText("You picked the wrong fight, {0}.", name), botText("{0}, you started this. Now stay and finish it.", name)]
            : [botText("Back off, {0}. We didn't ask for this.", name), botText("{0}, leave us alone. I'll defend myself.", name)];
    const text = lines[Math.floor(rng() * lines.length)];
    // BotAI.say routes companions to party chat. These words address the
    // aggressor, so use the native local channel explicitly.
    session.dataSendToOthers?.(invoke('GameServer/Network/Response').speak(session.actor, { kind: 0, text }), session.actor);
    budget.record(session, 'pvp_attack', now);
}

function clear(session, { dead = false, now = Date.now() } = {}) {
    const encounter = session.pvpDefense;
    if (encounter) {
        if (dead || !Tactics.healing(session, now)) {
            Tactics.stop(session, session.actor);
            session.actor?.unselect?.();
        }
        if (!dead) Tactics.followSummon(session, session.actor);
        session.currentTargetId = undefined;
        if (!dead) session.plan = encounter.resumePlan || 'hunting';
        if (!dead) session.lastPvpDecision = { ...session.lastPvpDecision, action: 'ended', reasons: ['threat_ended'], at: Date.now() };
    }
    delete session.pvpDefense;
    delete session.pvpRevenge;
    delete session.pendingPvpProvocation;
    delete session.pvpHealClaims;
    delete session.pvpControlClaims;
    delete session.pvpControlRetry;
    delete session.pvpFocus;
    delete session.lastPvpEscapeAt;
    if (dead) delete session.pvpAggressors;
}

function tick(session, bot, Generics, BotAI, { now = Date.now(), rng = Math.random } = {}) {
    if (session.pvpEncounter && now < Number(session.pvpActionReadyAt || 0)) return true;
    const Revenge = invoke('GameServer/Bot/AI/BotRevenge');
    // A fight met at a spot or by a player (enemy_met) waits as a provocation until its
    // warning can be sent: flushed here, never scanned for.
    if (session.pendingPvpProvocation) Revenge.flushPending(session, now);
    if (!session.pvpAggressors?.size && !session.pvpDefense && !session.pvpRevenge) return false;
    if (!Threats.alive(bot)) { clear(session, { dead: true }); return false; }
    const context = Threats.context(session, now);
    if (!context.threats.length) {
        if (session.pvpDefense || session.pvpRevenge) clear(session, { now });
        return false;
    }
    // Attacking a red name need not flag the aggressor. Chaotic defenders
    // retain permission only for a recent, recorded attacker.
    const threats = context.threats.filter(entry => entry.actor.fetchPvpFlag?.() > 0 || entry.actor.fetchKarma?.() > 0 ||
        Threats.canDefendWhileChaotic(session, entry.actor, now) || Revenge.allows(session, entry.actor, now));
    if (!threats.length) { clear(session, { now }); return false; }
    context.threats = threats;
    const target = threats[0].actor;
    const healing = Tactics.healing(session, now);
    let encounter = session.pvpDefense;
    if (!encounter) {
        const decision = Risk.defenseDecision(session, threats.map(entry => entry.actor), { key: ['defense', bot.fetchId(), now] });
        if (context.members.length > 1) {
            decision.action = 'fight';
            decision.reasons = ['defend_party', 'shared_focus'];
        }
        if (Revenge.allows(session, target, now)) {
            decision.action = 'fight';
            decision.reasons = [session.pvpRevenge.reason, session.pvpRevenge.initiator === session ? 'initiator' : 'party_assist'];
        }
        encounter = session.pvpDefense = { ...decision, resumePlan: session.plan || 'hunting', startedAt: now, criticalChecked: false,
            partySize: context.members.length, origin: { x: bot.fetchLocX(), y: bot.fetchLocY() } };
        if (!healing) {
            Tactics.stop(session, bot);
        }
        if (encounter.action === 'flee') Tactics.followSummon(session, bot);
        if (session.spotRelocation) invoke('GameServer/Bot/AI/BotSpotTravel').cancel(session, bot, 'pvp_defense');
        chat(session, target, encounter.action, BotAI, now, rng);
    }
    const hpRatio = bot.fetchHp() / Math.max(1, bot.fetchMaxHp());
    // Recount active participants, without rerolling willingness every tick.
    // Companions stay with their player. An autonomous party can break off
    // together after losing the line or facing overwhelming numbers.
    encounter.partySize = Math.max(encounter.partySize || 1, context.members.length);
    const party = context.members.length;
    const outnumbered = threats.length >= party * 2;
    const broken = party < encounter.partySize && (threats.length > party ||
        context.members.every(member => Policy.supportOnly(member.actor)));
    if (encounter.action === 'fight' && encounter.partySize > 1 && !session.partyCompanion &&
        !session.playerAutopilot && (outnumbered || broken)) {
        encounter.action = 'flee';
        encounter.reasons = [broken ? 'party_losses' : 'outnumbered'];
        if (!healing) Tactics.stop(session, bot);
        Tactics.followSummon(session, bot);
    }
    // One roll per encounter, never per tick: staying means fighting on even
    // at critical HP, rather than eventually fleeing with probability 1.
    const retreatHp = Aggression.retreatHp(CRITICAL_HP, Config.pvpAggression);
    if (encounter.action === 'fight' && hpRatio <= retreatHp && !encounter.criticalChecked) {
        encounter.criticalChecked = true;
        if (rng() < encounter.criticalFleeChance) {
            encounter.action = 'flee';
            Tactics.followSummon(session, bot);
            encounter.reasons = ['critical_hp_escape'];
            if (!healing) Tactics.stop(session, bot);
            chat(session, target, 'flee', BotAI, now, rng);
        }
    }
    session.lastPvpDecision = { action: encounter.action, score: encounter.score, chance: encounter.chance, reasons: encounter.reasons,
        verdict: encounter.verdict, requiredRatio: encounter.requiredRatio, enemyIds: encounter.enemyIds,
        threatId: target.fetchId(), threatName: target.fetchName?.(), focusId: null,
        targets: threats.map(entry => entry.actor.fetchId()),
        allies: context.members.filter(member => member !== session).map(member => member.actor.fetchId()),
        criticalChecked: encounter.criticalChecked, at: now };
    if (!Restrictions.canUseBasicAction(bot)) return true;
    if (healing) return true;
    const fleeing = encounter.action === 'flee';
    if (fleeing && threats.every(t => Threats.distance(bot, t.actor) >= ESCAPE_DISTANCE)) {
        clear(session);
        return true;
    }
    const enemies = threats.map(t => t.actor).filter(actor => fleeing ||
        !Position.outsidePursuit(session, bot, context, actor) && Threats.visible(bot, actor) &&
        !Threats.protectedTarget(session, actor, now, context.controlMembers));
    if (!enemies.length) {
        if (session.currentTargetId || bot.state?.fetchHits?.()) {
            Tactics.stop(session, bot);
            session.currentTargetId = undefined;
            bot.unselect?.();
            Tactics.followSummon(session, bot);
        }
    }
    const turn = LiveCombat.plan(session, { pvp: true, owner: context.owner, members: context.members,
        enemies, now, fleeing, avoidAreaDamage: true });
    const focus = enemies.find(actor => actor.fetchId() === turn.command?.targetId);
    session.lastPvpDecision.focusId = focus?.fetchId() ?? null;
    if (context.members.length > 1 && Policy.supportOnly(bot)) Revenge.assignOpener(session, target, context.members, now);
    LiveCombat.submit(session, Generics, turn);
    return true;
}

module.exports = { tick, clear, CRITICAL_HP };
