'use strict';

const Core = require('./core');
const Snapshot = require('./input/LiveSnapshot');
const Executor = require('./execution/LiveExecutor');
const { gap } = require('./core/Area');
const { CONTROL_RETRY_MS } = require('./AggressorMemory');

const id = actor => actor?.fetchId?.();
const camps = new WeakMap();

// A live tick owns one actor's turn. The other members participate in the
// observation and preparation, but only real casts can reserve their actions.
function observe(session, options = {}) {
    const { target, raidPlan, now = Date.now(), owner = session } = options;
    const actors = new Map(), roster = new Map();
    for (const member of options.members || []) {
        if (member?.actor && member.actor.fetchIsOnline?.() !== false) roster.set(id(member.actor), member);
    }
    const bot = session.actor;
    roster.set(id(bot), session);
    const mode = options.mode ?? (raidPlan ? 'raid' : options.pvp ?
        (roster.size > 1 ? 'party_pvp' : 'solo_pvp') : roster.size > 1 ? 'party_pve' : 'solo_pve');
    const members = [];
    for (const member of roster.values()) {
        const actor = member.actor;
        const unit = Snapshot.unit(actor, now);
        if (member === session && mode === 'solo_pve') {
            unit.canEscape = options.canEscape;
            unit.unsafeGround = options.unsafeGround;
        }
        if (mode === 'party_pve' && member.partyCompanion && member.autoTaunt === false) {
            for (const skill of unit.kit.skills.taunt || []) unit.blockedSkills.push(skill.id);
        }
        if (options.requireRaidReadiness) unit.needsRecovery = !require('../AI/RestPolicy').raidReady(actor, unit);
        unit.controlled = member === session || !!(member.botSession || member.playerAutopilot);
        if (member.botStay || member === session && (options.holdPosition || options.inRangeOnly)) unit.immobile = true;
        members.push(unit);
        actors.set(unit.id, actor);
        if (unit.pet) actors.set(unit.pet.id, actor.summon || actor.pet);
    }
    const tank = options.tank || actors.get(members.find(m => m.kit.role === 'tank' && m.hp > 0)?.id);
    const claims = Snapshot.claims([...roster.values()].map(m => m.actor), now);
    const enemies = [];
    function add(actor, kind) {
        const key = id(actor);
        if (!key || actors.has(key)) return;
        actors.set(key, actor);
        if (kind === 'bystander') {
            // Only the footprint matters when excluding bystanders from splash damage.
            enemies.push({ id: key, x: actor.fetchLocX(), y: actor.fetchLocY(), hp: actor.fetchHp(),
                observeOnly: true, pullable: false });
            return;
        }
        const enemy = Snapshot.enemy(actor, now);
        if (kind === 'candidate') enemy.pullCandidate = true;
        if (session.pvpControlRetry?.size) {
            for (const [effect, until] of session.pvpControlRetry) {
                if (until <= now) session.pvpControlRetry.delete(effect);
                else if (effect.startsWith(key + ':')) (enemy.immune ??= []).push(effect.slice(effect.indexOf(':') + 1));
            }
        }
        if (raidPlan && actor !== raidPlan.boss && raidPlan.minions.includes(actor)) {
            enemy.raidMinion = true;
            enemy.healer = invoke('GameServer/Bot/AI/RaidMinionPriority').heals(actor);
        }
        if (actor === raidPlan?.boss) enemy.raidBoss = true;
        if (mode === 'siege' && actor.siegeType) {
            enemy.siegeGuard = actor.siegeType === 'guard';
            const siege = require('../../Siege/Runtime');
            const self = members.find(u => u.id === id(bot));
            enemy.forbiddenSkills = new Set();
            for (const skill of self.kit.byId.values()) {
                if (skill.rule.target === 'enemy' && !siege.canHarm(bot, actor, bot.skillset.fetchSkill(skill.id)))
                    enemy.forbiddenSkills.add(skill.id);
            }
        }
        if (target === actor && (mode === 'solo_pve' || mode === 'party_pve') && enemy.hp > 0) {
            const self = members.find(u => u.id === id(bot));
            self.soulCrystalId = Snapshot.crystal(session, bot, target, now, options.goals);
            enemy.canMark = !!self.soulCrystalId;
        }
        enemies.push(enemy);
    }
    if (raidPlan) {
        add(raidPlan.boss);
        for (const mob of raidPlan.minions) add(mob);
    }
    add(target);
    for (const actor of options.enemies || []) add(actor);
    for (const actor of options.candidates || []) add(actor, 'candidate');
    for (const actor of options.bystanders || []) add(actor, 'bystander');
    const snapshot = { members, mode, enemies, claims, tankId: id(tank), bossId: id(raidPlan?.boss),
        anchorId: id(owner.actor), focusId: raidPlan ? undefined : id(target), turnIds: new Set([id(bot)]),
        raidTank: tank && !roster.has(id(tank)) ? Snapshot.unit(tank, now) : undefined,
        pullInMs: options.pullInMs, fleeing: options.fleeing, avoidAreaDamage: options.avoidAreaDamage,
        protectId: options.protectId, revival: options.revival, revivalPending: options.revivalPending };
    if (options.camp && mode === 'party_pve') {
        const previous = camps.get(owner);
        if (previous && gap(previous.camp, options.camp) < 1200) {
            snapshot.previousHunt = previous.hunt;
            snapshot.lastPull = previous.lastPull;
        }
        snapshot.camp = snapshot.previousHunt?.camp || options.camp;
        snapshot.loot = options.loot;
    }
    return { snapshot, actors, mode, tank, target, now, owner, holdPosition: options.holdPosition, inRangeOnly: options.inRangeOnly };
}

function recordHunt(context, hunt) {
    const { snapshot, owner, now } = context;
    const { camp, members, previousHunt } = snapshot;
    if (!camp) return;
    if (!hunt) { camps.delete(owner); return; }
    const previous = previousHunt && camps.get(owner);
    let pull = previous?.pull, lastPull = previous?.lastPull;
    if (hunt.packIds.length && hunt.phase !== 'prepare') {
        pull ??= { size: 0, deaths: 0, minHp: 1, healerMp: 1 };
        pull.size = Math.max(pull.size, hunt.packIds.length);
        pull.deaths = Math.max(pull.deaths, members.filter(u => u.hp <= 0).length);
        for (const unit of members) {
            pull.minHp = Math.min(pull.minHp, unit.hp / unit.maxHp);
            if (unit.kit.role === 'healer') pull.healerMp = Math.min(pull.healerMp, unit.mp / unit.maxMp);
        }
    } else if (pull && !snapshot.enemies.some(e => e.engaged && e.hp > 0)) {
        lastPull = pull;
        pull = null;
    }
    // A follower's tick must not skip the tank's one-turn hold or pull.
    if (snapshot.turnIds.has(hunt.pullerId) || !previous || !hunt.packIds.length) {
        camps.set(owner, { camp, hunt, lastPull, pull, now });
    }
}

function plan(session, options) {
    const context = observe(session, options);
    const { commands, preparation, hunt } = Core.decideParty(context.snapshot);
    recordHunt(context, hunt);
    return { context, command: commands[0], preparation, hunt };
}

function submit(session, Generics, turn) {
    const { context, command } = turn;
    if (!command) return false;
    const { now, mode } = context;
    session.lastCombatDecision = { ...command, at: now, mode };
    if (command.action === 'wait' && command.reason === 'no_target') return false;
    const accepted = Executor.execute(session, session.actor, Generics, command, context);
    if (accepted && command.action === 'cast' && command.ability === 'control' && command.effect &&
        (mode === 'siege' || mode.endsWith('_pvp'))) {
        const retry = session.pvpControlRetry ??= new Map();
        retry.set(command.targetId + ':' + command.effect, now + CONTROL_RETRY_MS);
    }
    return accepted;
}

function act(session, Generics, options) {
    return submit(session, Generics, plan(session, options));
}

// Admission to the next pull is a group decision. No caller may start a
// new pull while another member is still recovering or applying an effect.
function prepare(session, Generics, options) {
    const turn = plan(session, options);
    if (turn.preparation?.stage === 'await_pull' && turn.command?.reason === 'await_pull') {
        session.lastCombatDecision = { ...turn.command, at: turn.context.now };
        return false;
    }
    if (turn.preparation && turn.preparation.stage !== 'ready') {
        submit(session, Generics, turn);
        return true;
    }
    return submit(session, Generics, turn);
}

module.exports = { plan, submit, act, prepare };
