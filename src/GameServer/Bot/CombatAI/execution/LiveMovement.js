'use strict';

const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const Arena = require('../../../World/GiranArena');
const { distance2d } = require('../../../Actor/AttackRange');
const Retreat = require('../../AI/BotRetreatPlanner');
const Support = require('../../AI/PartySupportMovement');

const location = actor => ({ locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() });
const inArena = point => Arena.isInside(point.locX, point.locY, point.locZ);

function retreat(session, actor, threat, range, context, arena) {
    if (!threat) return false;
    const now = context.now ?? Date.now();
    if (now - (session.lastCasterRetreatAt ?? -Infinity) < 1500) return true;
    session.lastCasterRetreatAt = now;
    const anchor = context.tank || session.followPlayerSession?.actor;
    // The core specifies the desired separation. The path planner expects
    // the length of this movement, measured from the current position.
    const distance = Math.max(100, range - distance2d(actor, threat));
    const options = { distance, requireSafe: true, partyRadius: 800,
        partyAnchor: anchor && anchor !== actor && !anchor.state?.fetchDead?.() ? anchor : null };
    if (arena) {
        options.previewRoute = (from, to) => {
            const previous = session.lastPathfinding, town = session.townRoutePlan;
            try {
                if (inArena(to)) {
                    const plan = actor.moveTo({ from: { ...from }, to: { ...to }, previewOnly: true });
                    if (plan?.routeUsable && !plan.lowLodWarp && plan.route?.every(inArena)) return plan;
                }
                return { routeUsable: false, route: [], routedTo: to };
            } finally {
                session.lastPathfinding = previous;
                session.townRoutePlan = town;
            }
        };
    }
    const plan = Retreat.retreat(session, actor, threat, options);
    return plan.safe && plan.partyMovementAllowed !== false;
}

function destination(from, command, target) {
    const point = target ? location(target) : { locX: command.x, locY: command.y, locZ: command.z ?? from.locZ };
    const range = Math.max(0, command.range ?? 0);
    if (command.reason === 'get_behind') {
        const heading = target.fetchHead() / 65535 * 2 * Math.PI;
        const offset = Math.min(40, range * .8);
        point.locX -= Math.round(offset * Math.cos(heading));
        point.locY -= Math.round(offset * Math.sin(heading));
        return point;
    }
    return Support.castPosition(from, point, range - Math.min(32, range / 4));
}

// Arrival never starts the attack or cast that prompted this approach.
// The next turn sees the actual position, current target and restrictions.
function execute(session, actor, command, target, context) {
    if (context.holdPosition || context.inRangeOnly || session.botStay || !Restrictions.canMove(actor)) return false;
    const arena = Arena.isInsideActor(actor);
    if (command.action === 'retreat') {
        const moving = retreat(session, actor, target ?? context.target, command.range, context, arena);
        if (moving && command.disengage) {
            session.currentTargetId = undefined;
            session.incomingThreatId = undefined;
            session.incomingThreatAt = undefined;
            session.plan = 'fleeing';
            session.recoveryLocked = true;
            session.fleeStart = context.now;
            actor.unselect();
        }
        return moving;
    }
    const from = location(actor);
    const to = destination(from, command, target);
    if (!Number.isFinite(to.locX) || !Number.isFinite(to.locY) || arena && !inArena(to)) return false;
    let routeGuard;
    if (arena) routeGuard = route => route.every(inArena);
    else if (session.partyCompanion && (command.reason === 'gather_for_buff' || command.ability === 'buff'))
        routeGuard = Support.routeGuard(session, actor, to);
    const plan = actor.moveTo({ from, to, targetActor: target, routeGuard,
        allowDeadTarget: !!target?.state?.fetchDead?.() });
    return plan?.routeUsable !== false;
}

module.exports = { execute };
