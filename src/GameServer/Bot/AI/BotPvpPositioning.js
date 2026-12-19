const Roles = invoke('GameServer/Bot/AI/BotRoles');
const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const Retreat = invoke('GameServer/Bot/AI/BotRetreatPlanner');
const Policy = require('./BotPvpPolicy');
const Intent = require('./BotSkillIntent');
const Voice = require('./BotChatVoice');
const Arena = require('../../World/GiranArena');
const Effects = require('../../Effects/EffectStore');
const distance = (a, b) => Math.hypot(a.fetchLocX() - b.fetchLocX(), a.fetchLocY() - b.fetchLocY());
const loc = actor => ({ locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ?.() || 0 });

function anchorFor(session, context) {
    const leader = session.partyCompanion ? invoke('GameServer/Bot/AI/ClanCommandParty').followBody(session)
        : context.members.length > 1 ? context.owner : null;
    return leader && leader !== session && !leader.actor.isDead?.() ? leader.actor : null;
}

function outsidePursuit(session, bot, context, target) {
    const origin = session.pvpDefense?.origin;
    if (session.botStay && session.stayLocation) {
        const { locX, locY } = session.stayLocation;
        if (Math.hypot(target.fetchLocX() - locX, target.fetchLocY() - locY) > 900) return true;
    }
    // Keep fighting within reach, but don't follow a runner indefinitely.
    const leader = anchorFor(session, context);
    const beyond = leader ? distance(target, leader) > 1200
        : origin && Math.hypot(target.fetchLocX() - origin.x, target.fetchLocY() - origin.y) > 1500;
    if (!beyond) return false;
    const reach = bot.backpack?.fetchTotalWeaponKind?.() === 'Weapon.Bow' ? 700
        : Roles.inferRole(bot) === 'mage' ? 600 : 90;
    return distance(bot, target) > reach;
}

function preview(session, bot, from, to) {
    const oldPath = session.lastPathfinding, oldTown = session.townRoutePlan;
    try { return bot.moveTo({ from: { ...from }, to: { ...to }, previewOnly: true }); }
    finally { session.lastPathfinding = oldPath; session.townRoutePlan = oldTown; }
}

function validRoute(plan, arena) {
    return plan?.routeUsable && !plan.lowLodWarp && (!arena || (plan.route || []).every(p => Arena.isInside(p.locX, p.locY, p.locZ)));
}

function move(session, bot, to, action, now, arena = false) {
    if (arena && !Arena.isInside(to.locX, to.locY, to.locZ)) return false;
    const from = loc(bot);
    const plan = preview(session, bot, from, to);
    if (!validRoute(plan, arena)) return false;
    invoke('GameServer/Bot/AI/BotPvpTactics').stop(session, bot);
    bot.moveTo({ from, to });
    session.lastCombatDecision = { action, at: now };
    return true;
}

function regroup(session, bot, context, now) {
    if (!bot.moveTo || !Restrictions.canMove(bot) || session.botStay || bot.state?.fetchTowards?.()
        || bot.state?.fetchCasts?.() || now - (session.lastPvpRegroupAt || 0) < 2000) return false;
    const anchor = anchorFor(session, context);
    if (!anchor || distance(bot, anchor) <= 550) return false;
    session.lastPvpRegroupAt = now;
    const point = loc(anchor);
    const threat = context.focus;
    if (threat) {
        const scale = 200 / Math.max(1, distance(anchor, threat));
        point.locX += Math.round((point.locX - threat.fetchLocX()) * scale);
        point.locY += Math.round((point.locY - threat.fetchLocY()) * scale);
    }
    return move(session, bot, point, 'pvp_regroup', now);
}

function flank(session, bot, target, now, arena) {
    const backstab = bot.skillset?.fetchSkill?.(30);
    if (!backstab || !target?.fetchHead || !bot.attack?.isBehindTarget || bot.state?.fetchHits?.()
        || distance(bot, target) > 220 || target.state?.fetchTowards?.()
        || target.fetchDestId?.() === bot.fetchId() || bot.attack.isBehindTarget(bot, target)
        || !Intent.usable(bot, backstab)) return false;
    session.lastPvpRangeAt = now;
    const heading = target.fetchHead() / 65535 * 2 * Math.PI;
    const point = loc(target);
    point.locX -= Math.round(55 * Math.cos(heading));
    point.locY -= Math.round(55 * Math.sin(heading));
    return move(session, bot, point, 'pvp_flank', now, arena);
}

function reposition(session, bot, context, now = Date.now()) {
    if (!bot.moveTo || session.botStay || !Restrictions.canMove(bot) || bot.state?.fetchCasts?.()
        || bot.state?.fetchTowards?.() || now - (session.lastPvpRangeAt || 0) < 3500) return false;
    const role = Roles.inferRole(bot);
    if (role === 'dagger') return flank(session, bot, context.focus, now, context.arena);
    const bow = role === 'archer' && bot.backpack?.fetchTotalWeaponKind?.() === 'Weapon.Bow';
    const support = Policy.supportOnly(bot);
    if (!bow && !support && role !== 'mage') return false;
    const trigger = (bow ? 450 : support ? 400 : 325) + (Voice.trait(session, 'caution') - 0.5) * 120;
    const threats = context.threats.map(entry => entry.actor);
    let pressure, closest = trigger;
    for (const actor of threats) {
        if (actor.fetchDestId?.() !== bot.fetchId() || Roles.isRanged(actor) || Policy.supportOnly(actor)) continue;
        const range = distance(bot, actor);
        if (range > closest) continue;
        const status = Effects.impairments(actor);
        if (status.disabled || (status.rooted && range > 100)) continue;
        closest = range;
        pressure = actor;
    }
    if (!pressure) return false;
    session.lastPvpRangeAt = now;
    const anchor = anchorFor(session, context);
    const previewRoute = (from, to) => {
        if ((anchor && Math.hypot(to.locX - anchor.fetchLocX(), to.locY - anchor.fetchLocY()) > (support ? 550 : 900))
            || (context.arena && !Arena.isInside(to.locX, to.locY, to.locZ))) {
            return { routeUsable: false, route: [], routedTo: to };
        }
        const route = preview(session, bot, from, to);
        return validRoute(route, context.arena) ? route : { routeUsable: false, route: [], routedTo: to };
    };
    const plan = Retreat.plan(bot, pressure, { distance: bow ? 500 : 375, threats, previewRoute });
    if (!plan.safe) return false;
    invoke('GameServer/Bot/AI/BotPvpTactics').stop(session, bot);
    bot.moveTo({ from: plan.from, to: { ...plan.requestedTo } });
    session.lastCombatDecision = { action: 'pvp_kite', intent: 'restore_firing_distance', reason: 'melee_pressure',
        targetId: pressure.fetchId(), at: now };
    return true;
}
module.exports = { reposition, outsidePursuit, regroup };
