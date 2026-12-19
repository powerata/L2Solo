'use strict';

const ItemTemplateIndex = require('../../Item/ItemTemplateIndex');
const SkillRankIndex = require('../../Skills/SkillRankIndex');
const DataCache = invoke('GameServer/DataCache');
const SkillModel = invoke('GameServer/Model/Skill');
const PartyAwareness = invoke('GameServer/Bot/AI/PartyAwareness');
const PartyCombatState = invoke('GameServer/Bot/AI/PartyCombatState');

const PARTY_REVIVE_TIMEOUT_MS = 60000;
const PARTY_REVIVE_APPROACH_DISTANCE = 1500;
const APPROACH_STALL_MS = 5000;
const APPROACH_RETRY_MS = 15000;
const ATTEMPT_WAIT_GRACE_MS = 25000;
const REVIVE_ANIMATION_MS = 3000;
const failedApproaches = new WeakMap();

function position(actor) {
    return { locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() };
}

function distance(a, b) {
    return Math.hypot(a.locX - b.locX, a.locY - b.locY, a.locZ - b.locZ);
}

function approachKey(provider, target) {
    return `${provider.actor.fetchId()}:${target.actor.fetchId()}`;
}

function recentlyFailed(leaderSession, provider, target, now) {
    const failures = failedApproaches.get(leaderSession);
    const key = approachKey(provider, target);
    const failure = failures?.get(key);
    if (!failure) return false;
    if (now >= failure.until || failure.provider !== provider.actor || failure.target !== target.actor
        || failure.deathStartedAt !== target.deathTimerStart
        || distance(position(provider.actor), failure.from) >= 64
        || distance(position(target.actor), failure.to) >= 64) {
        failures.delete(key);
        return false;
    }
    return true;
}

function noteFailedApproach(leaderSession, provider, target, now) {
    let failures = failedApproaches.get(leaderSession);
    if (!failures) failedApproaches.set(leaderSession, failures = new Map());
    for (const [key, failure] of failures) if (failure.until <= now) failures.delete(key);
    failures.set(approachKey(provider, target), {
        provider: provider.actor, target: target.actor,
        from: position(provider.actor), to: position(target.actor),
        deathStartedAt: target.deathTimerStart, until: now + APPROACH_RETRY_MS
    });
    // At most nine providers and nine corpses belong to one party.
    if (failures.size > 81) failures.delete(failures.keys().next().value);
}

function castingResurrection(provider, attempt) {
    if (!provider?.actor.state?.fetchCasts?.()) return false;
    const cast = provider.actor.attack?.activeCast;
    return !!cast && Number(cast.target?.fetchId?.()) === Number(attempt.targetId)
        && cast.skill?.fetchTargetKind?.() === 'corpse_player';
}

function noteCastStarted(session, actor, target) {
    const owner = session?.partyCompanion ? session.followPlayerSession
        : session?.hotBackgroundPartyId ? invoke('GameServer/Bot/AI/HotBackgroundParty').partyLeader(session) : null;
    const attempt = owner?.partyRevivalAttempt;
    if (attempt?.providerId !== actor.fetchId() || attempt.targetId !== target.fetchId()) return;
    // A fast native cast can begin and land between two AI ticks. Record
    // acceptance here so its stand-up animation is still protected then.
    attempt.casting = true;
    attempt.castFinishedAt = null;
}

function preserveCast(provider, attempt, now) {
    if (castingResurrection(provider, attempt)) {
        attempt.casting = true;
        attempt.castFinishedAt = null;
        return true;
    }
    if (!attempt.casting) return false;
    // doRevive keeps the corpse flag during its stand-up animation. A
    // completed native cast must not trigger a duplicate resurrection.
    attempt.castFinishedAt ??= now;
    return now - attempt.castFinishedAt < REVIVE_ANIMATION_MS;
}


function withinReviveApproach(provider, target) {
    return Math.hypot(provider.fetchLocX() - target.fetchLocX(), provider.fetchLocY() - target.fetchLocY()) <= PARTY_REVIVE_APPROACH_DISTANCE
        && Math.abs(provider.fetchLocZ() - target.fetchLocZ()) <= 400;
}
const PARTY_DEATH_FRUSTRATION_WINDOW_MS = 10 * 60 * 1000;
const PARTY_DEATH_WARNING_COUNT = 2;
const RESURRECTION_SCROLL_SKILL_ID = 2014;
const PLAYER_RESURRECTION_SCROLLS = new Set([737, 3936, 3959]);

function isCompanionOf(session, leaderSession) {
    return !!(
        session?.actor &&
        session.followPlayerSession === leaderSession &&
        session.partyCompanion === true
    );
}

function partySessions(leaderSession) {
    if (!leaderSession?.actor) return [];
    return PartyAwareness.partySessions(leaderSession, { includeDead: true });
}

function isRescueMember(session, leaderSession) {
    return leaderSession?.hotBackgroundPartyId && !leaderSession.partyCompanion
        ? partySessions(leaderSession).includes(session)
        : isCompanionOf(session, leaderSession);
}

function isAlive(session) {
    return !!session?.actor && session.actor.fetchIsOnline?.() === true && !session.actor.isDead?.();
}

function deadMembers(leaderSession) {
    return partySessions(leaderSession).filter((session) => (
        session?.actor?.fetchIsOnline?.() === true &&
        session.actor.isDead?.()
    ));
}

function noteCompanionDeath(leaderSession, deadSession, now = Date.now()) {
    if (!isCompanionOf(deadSession, leaderSession)) return { count: 0, warning: false };
    const leaderId = Number(leaderSession.actor?.fetchId?.() || 0);
    const previous = deadSession.partyDeathFrustration;
    const sameLeader = Number(previous?.leaderId || 0) === leaderId;
    const deaths = (sameLeader ? previous?.deaths || [] : [])
        .map(Number)
        .filter((at) => now - at <= PARTY_DEATH_FRUSTRATION_WINDOW_MS);
    deaths.push(now);
    deadSession.partyDeathFrustration = { leaderId, deaths };
    const count = deaths.length;
    return {
        count,
        warning: count === PARTY_DEATH_WARNING_COUNT
    };
}

function partyCombatInProgress(leaderSession, observer) {
    if (leaderSession?.hotBackgroundPartyId && !leaderSession.partyCompanion) {
        const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
        const living = partySessions(leaderSession).filter(isAlive);
        if (living.some(s => Threats.context(s).threats.length > 0)) return true;
        // An autonomous leader's stale selection is not an order to pull
        // another monster while a party member needs resurrection.
        return PartyCombatState.isActive(leaderSession, { ignoreLeaderSelection: true });
    }
    return PartyCombatState.isActive(leaderSession, { observer });
}

function hasResurrection(actor) {
    const kit = require('../CombatAI/input/LiveSnapshot').kitFor(actor);
    return kit.skills.resurrect?.some(skill => skill.rule.target === 'corpse_player') ?? false;
}

function combatResurrectionAllowed(leaderSession) {
    const group = leaderSession?.clanCommandParty;
    if (group?.active) {
        const raid = invoke('GameServer/Bot/AI/BotRaidSafety').syncPlayerPartyRaid(group.commander);
        const tank = raid && partySessions(group.commander).find(s => Number(s.actor.fetchId()) === Number(raid.mainTankId));
        return raid?.phase === 'combat' && isAlive(tank)
            && !partySessions(leaderSession).filter(isAlive).some(s => invoke('GameServer/Bot/AI/BotPvpThreats').context(s).threats.length > 0);
    }
    if (!leaderSession?.hotBackgroundPartyId) {
        const raid = leaderSession?.partyRaidEngagement;
        if (raid?.phase !== 'combat') return false;
        const tank = partySessions(leaderSession).find(s => Number(s.actor.fetchId()) === Number(raid.mainTankId));
        if (!isAlive(tank)) return false;
        const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
        return !partySessions(leaderSession).filter(isAlive).some(s => Threats.context(s).threats.length > 0);
    }
    if (leaderSession.partyCompanion) return false;
    const party = invoke('GameServer/Bot/Population/BackgroundPartyState').find(leaderSession.hotBackgroundPartyId);
    if (party?.status !== 'hot' || party.stats?.raidEncounter?.status === 'failed') return false;
    if (party.stats?.objective?.sourceKind !== 'raid' && party.stats?.objective?.raidBoss !== true) return false;
    const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
    return !partySessions(leaderSession).filter(isAlive).some(s => Threats.context(s).threats.length > 0);
}

function resurrectionScrollSkill() {
    const source = ItemTemplateIndex.findNumericRowRequired(DataCache.skills || [], RESURRECTION_SCROLL_SKILL_ID);
    if (!source) {
        // Bot AI may begin a hot-session tick while the datapack cache is
        // still warming. The C4 rules are keyed by selfId, so this sourced
        // fallback preserves the same native scroll cast without waiting for
        // a persistent inventory item.
        return new SkillModel({
            selfId: RESURRECTION_SCROLL_SKILL_ID,
            name: 'Scroll of resurrection',
            passive: false,
            spell: false,
            distance: 400,
            hitTime: 15000,
            reuse: 0,
            power: 1,
            mp: 0,
            hp: 0,
            itemId: 0,
            itemCount: 0,
            level: 1
        });
    }
    const level = Number(source.levels?.[0]?.level) || 1;
    const levelData = SkillRankIndex.find(source.levels ?? [], level) || {};
    return new SkillModel({ ...utils.crushOb(source), ...levelData, level });
}

function playerCanResurrect(leaderSession) {
    const player = leaderSession?.actor;
    if (!isAlive(leaderSession)) return false;
    if (hasResurrection(player)) return true;
    return (player.backpack?.fetchItems?.() || [])
        .some((item) => PLAYER_RESURRECTION_SCROLLS.has(Number(item.fetchSelfId?.())) && Number(item.fetchAmount?.() || 0) > 0);
}

function clearExpiredAttempt(leaderSession, dead, now) {
    const attempt = leaderSession?.partyRevivalAttempt;
    if (!attempt) return;
    const provider = partySessions(leaderSession).find(s => s.actor.fetchId() === attempt.providerId);
    const target = dead.find(s => s.actor.fetchId() === attempt.targetId);
    if (!isAlive(provider)) {
        leaderSession.partyRevivalAttempt = null;
        return;
    }
    if (castingResurrection(provider, attempt)) {
        preserveCast(provider, attempt, now);
        return;
    }
    if (!target) {
        // Also invalidate an old approach if somebody else revived its target.
        cancelAttempt(leaderSession);
        return;
    }
    if (preserveCast(provider, attempt, now)) return;
    if (!withinReviveApproach(provider.actor, target.actor)) {
        cancelAttempt(leaderSession);
        return;
    }
    const current = position(provider.actor);
    attempt.lastProgressAt ??= attempt.startedAt;
    attempt.position ??= current;
    if (distance(current, attempt.position) >= 32) {
        attempt.lastProgressAt = now;
        attempt.position = current;
    }
    const path = provider.lastPathfinding;
    const rejectedPath = path?.at >= attempt.startedAt && path.routeUsable === false
        && !provider.pendingPathRequest && !provider.actor.state?.inMotion?.();
    if (attempt.casting || rejectedPath || now - attempt.lastProgressAt >= APPROACH_STALL_MS) {
        noteFailedApproach(leaderSession, provider, target, now);
        cancelAttempt(leaderSession);
    }
}

function cancelAttempt(leaderSession) {
    const attempt = leaderSession.partyRevivalAttempt;
    if (!attempt) return;
    const provider = partySessions(leaderSession).find(s => s.actor.fetchId() === attempt.providerId);
    if (provider?.actor) {
        const matchesAttempt = request => Number(request?.id) === Number(attempt.targetId)
            && Number(request?.selfId) === Number(attempt.skillId);
        // An unrelated native cast can own the action slot while our request
        // waits behind it. Drop only that queued/stored resurrection so it
        // cannot fire later after a different provider takes over.
        if (provider.actor.attack?.queue?.name === 'skill' && matchesAttempt(provider.actor.attack.queue.data)) {
            provider.actor.attack.resetQueuedEvent();
        }
        if (matchesAttempt(provider.actor.storedSpell)) provider.actor.storedSpell = undefined;
        if (provider.pendingPartyChatResult?.kind === 'resurrection'
            && Number(provider.pendingPartyChatResult.targetId) === Number(attempt.targetId)) {
            provider.pendingPartyChatResult = undefined;
        }
    }
    // Never abort an unrelated cast, weapon swing or defensive movement
    // selected after this rescue lost its route or its patient.
    if (provider?.actor && !provider.actor.state?.fetchCasts?.() &&
        (provider.activeMoveGoal?.targetId === attempt.targetId
            || provider.actor.automation?.fetchDestId?.() === attempt.targetId)) {
        provider.actor.automation.abortAll(provider.actor);
    }
    leaderSession.partyRevivalAttempt = null;
}

// Distance, party membership, recent route failures and raid authority
// are world facts. CombatAI/core/Revival ranks only the eligible pairs.
function opportunities(leader, members, dead, background, combat, boss, now) {
    const attempt = leader.partyRevivalAttempt;
    const providers = new Map();
    const curse = boss && invoke('GameServer/RaidBoss/RaidCurse');
    const alliance = invoke('GameServer/Bot/AI/ClanAllianceSupportAI');
    for (const candidate of members) {
        if (!isAlive(candidate) || candidate.playerClanParty || alliance.leaderFor(candidate)
            || !background && candidate === leader || background && !hasResurrection(candidate.actor)
            || boss && curse.isAboveRaidThreshold(candidate.actor, boss)
            || combat && PartyAwareness.underDirectNpcAttack(candidate)) continue;
        const id = candidate.actor.fetchId();
        if (attempt && attempt.providerId !== id) continue;
        for (const patient of dead) {
            // The async raid casualty transaction owns the outcome until
            // it marks this slot recoverable. A wipe must stay a wipe.
            if (background && combat && !patient.hotRaidCasualtyAt) continue;
            const key = patient.actor.fetchId();
            if (attempt && attempt.targetId !== key || !withinReviveApproach(candidate.actor, patient.actor)
                || recentlyFailed(leader, candidate, patient, now)) continue;
            if (!providers.has(key)) providers.set(key, []);
            providers.get(key).push(id);
        }
    }
    return providers;
}

function tick(session, leaderSession, Generics, { raidPlan, tank, now = Date.now() } = {}) {
    if (!isRescueMember(session, leaderSession) || !isAlive(session)) return { handled: false };
    const background = !!leaderSession.hotBackgroundPartyId && !leaderSession.partyCompanion;
    const dead = deadMembers(leaderSession);
    clearExpiredAttempt(leaderSession, dead, now);
    if (!dead.length) {
        failedApproaches.delete(leaderSession);
        return { handled: false, dead };
    }
    const members = partySessions(leaderSession);
    const attempt = leaderSession.partyRevivalAttempt;
    const providerId = session.actor.fetchId();
    if (attempt) {
        const provider = members.find(s => s.actor.fetchId() === attempt.providerId);
        if (preserveCast(provider, attempt, now) || attempt.providerId !== providerId)
            return { handled: attempt.providerId === providerId, waiting: true, targetId: attempt.targetId };
    }
    const combat = background
        ? { active: partyCombatInProgress(leaderSession), reason: 'party_combat' }
        : PartyCombatState.combatState(leaderSession, { observer: session, ignoreLeaderSelection: !!raidPlan });
    if (combat.active && (!raidPlan || !combatResurrectionAllowed(leaderSession))) {
        cancelAttempt(leaderSession);
        return { handled: false, dead, blockedBy: combat.reason, threat: combat.target };
    }

    const providers = opportunities(leaderSession, members, dead, background, combat.active, raidPlan?.boss, now);
    if (!providers.size) {
        if (attempt) cancelAttempt(leaderSession);
        return { handled: false, dead };
    }
    const revival = { providers, leaderId: leaderSession.actor.fetchId(), combat: combat.active };
    const scroll = !background && resurrectionScrollSkill();
    if (scroll) {
        revival.scroll = {
            id: scroll.fetchSelfId(), level: scroll.fetchLevel(), ability: 'resurrect', rule: scroll.fetchSemantic(),
            range: scroll.fetchDistance(), power: scroll.fetchPower(), magic: false, mp: 0, hp: 0
        };
    }

    const Live = require('../CombatAI/LiveCombat');
    const turn = Live.plan(session, { owner: leaderSession, members, tank, now, raidPlan, revival, revivalPending: true });
    const { command } = turn;
    if (command?.need !== 'revive') {
        if (attempt && command?.reason !== 'committed') cancelAttempt(leaderSession);
        // Under pressure let the normal battle turn see all nearby threats.
        // During recovery let a higher-priority heal or mana rest proceed.
        if (combat.active || !command || command.action === 'wait' && command.reason !== 'committed')
            return { handled: false, dead };
        return { handled: Live.submit(session, Generics, turn), dead };
    }
    if (command.action === 'stand') return { handled: Live.submit(session, Generics, turn), dead };

    const target = turn.context.actors.get(command.targetId);
    if (!target || !target.state.fetchDead()) return { handled: false, dead };
    const skill = command.scroll ? scroll : session.actor.skillset.fetchSkill(command.skillId);
    if (!skill) return { handled: false, dead };
    const current = leaderSession.partyRevivalAttempt = attempt || {
        providerId, targetId: command.targetId, startedAt: now, lastProgressAt: now, position: position(session.actor)
    };
    current.source = command.scroll ? 'scroll' : 'skill';
    current.skillId = command.skillId;
    if (command.action === 'cast') {
        invoke('GameServer/Bot/AI/BotPartyChat').expectSkillResult(session, { target, skill, kind: 'resurrection' });
        if (command.scroll) turn.context.revivalScroll = scroll;
    }
    if (!Live.submit(session, Generics, turn)) {
        const patient = dead.find(s => s.actor === target);
        if (patient && command.action === 'reposition') noteFailedApproach(leaderSession, session, patient, now);
        cancelAttempt(leaderSession);
        return { handled: false, dead };
    }
    return { handled: true, target, source: current.source };
}

function shouldTownRespawn(leaderSession, deadSession, now = Date.now()) {
    if (!isRescueMember(deadSession, leaderSession) || !leaderSession?.actor?.fetchIsOnline?.()) return true;
    const attempt = leaderSession.partyRevivalAttempt;
    const members = partySessions(leaderSession);
    if (attempt?.targetId === deadSession.actor.fetchId()) {
        const provider = members.find(s => s.actor.fetchId() === attempt.providerId);
        if (isAlive(provider) && preserveCast(provider, attempt, now)) return false;
    }
    // A remote courier cannot be rescued by this group. A fight elsewhere
    // must not pause its town recovery or send support across the map.
    const background = !!leaderSession.hotBackgroundPartyId && !leaderSession.partyCompanion;
    const living = members.filter(s => isAlive(s) && withinReviveApproach(s.actor, deadSession.actor));
    if (!living.some(s => !background && s === leaderSession ? playerCanResurrect(s)
        : !s.playerClanParty && (!background || hasResurrection(s.actor)))) return true;

    // A resurrection provider cannot safely cast while the party is still
    // fighting. Pause the actual wait budget instead of letting wall-clock
    // time expire behind the fight and forcing an immediate town restart as
    // soon as combat ends.
    if (partyCombatInProgress(leaderSession, deadSession) && !combatResurrectionAllowed(leaderSession)) {
        if (!deadSession.partyReviveCombatPauseStartedAt) {
            deadSession.partyReviveCombatPauseStartedAt = now;
        }
        return false;
    }
    if (deadSession.partyReviveCombatPauseStartedAt) {
        deadSession.partyReviveCombatPausedMs = Number(deadSession.partyReviveCombatPausedMs || 0) +
            Math.max(0, now - Number(deadSession.partyReviveCombatPauseStartedAt));
        deadSession.partyReviveCombatPauseStartedAt = undefined;
    }

    // A cast accepted before the deadline must be allowed to land, including
    // the native stand-up animation. Failed attempts remain time-bounded.
    if (attempt?.targetId === deadSession.actor.fetchId()
        && now - Number(attempt.startedAt || 0) < ATTEMPT_WAIT_GRACE_MS
        && living.some(s => s.actor.fetchId() === attempt.providerId)) return false;

    const waitedMs = now - Number(deadSession.playerClanParty?.fallenAt || deadSession.deathTimerStart || now) -
        Number(deadSession.partyReviveCombatPausedMs || 0);
    return waitedMs >= PARTY_REVIVE_TIMEOUT_MS;
}

module.exports = {
    PARTY_REVIVE_APPROACH_DISTANCE,
    PARTY_REVIVE_TIMEOUT_MS,
    PARTY_DEATH_FRUSTRATION_WINDOW_MS,
    PARTY_DEATH_WARNING_COUNT,
    partySessions,
    deadMembers,
    partyCombatInProgress,
    combatResurrectionAllowed,
    noteCastStarted,
    playerCanResurrect,
    tick,
    noteCompanionDeath,
    shouldTownRespawn
};
