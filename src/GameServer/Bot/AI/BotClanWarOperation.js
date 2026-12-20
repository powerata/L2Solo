'use strict';
const Home = require('../Population/ClanWarHome');
const Policy = require('../../Clan/ClanWarPolicy');
function tick(session, bot, party, now = Date.now(), prepare = null) {
    const op = party?.stats?.warOperation;
    if (!op || !require('../../Clan/ClanWarConfig').enabled) return false;
    if (session.pvpDefense || session.pvpRevenge || session.pvpEncounter) return false;
    const returning = op.status === 'returning' || now >= op.expiresAt || Number(bot.fetchClanId?.()) !== op.clanId
        || !Policy.guard(op)
            && !invoke('GameServer/Clan/ClanWarRuntime').view.between(op.clanId, op.enemyClanId).mutual;
    const spots = invoke('GameServer/Bot/AI/SpotService');
    const savedId = returning ? op.homeSpotId : op.targetSpotId;
    let template = spots.findById(savedId) || invoke('GameServer/Bot/Population/SpotProfiles').findById(savedId);
    const point = returning ? Home.point(op, template) : op.targetLoc;
    // A home sector can be renamed or split between save versions. Its
    // grounded coordinates are still a valid route back to the current cell.
    if (returning && !template && point) template = spots.findCurrentSpot(point);
    if (!point || !template) return true;
    const spotId = template.id;
    const Travel = invoke('GameServer/Bot/AI/BotSpotTravel');
    const trip = session.spotRelocation;
    if (returning && trip && !trip.arrivalPending && trip.spotId === op.targetSpotId
        && (trip.spotId !== spotId || !Home.same(trip.destination, point))) Travel.cancel(session, bot, 'clan_war_recalled');
    if (bot.state?.fetchCasts?.() || !invoke('GameServer/Effects/EffectRestrictions').canUseBasicAction(bot)) return true;
    const loc = { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() };
    const atPoint = returning ? Home.reached(loc, point, 600)
        : Math.hypot(loc.locX - point.locX, loc.locY - point.locY) <= 600
            && Math.abs(loc.locZ - point.locZ) <= 200
            && (!Policy.farmOrder(op) || spots.findCurrentSpot(loc)?.id === spotId);
    if (atPoint && !session.spotRelocation) {
        if (!returning && prepare?.()) return true;
        invoke('GameServer/Bot/AI/BotPvpTactics').stop(session, bot);
        session.lastDecision = { action: returning ? 'clan_war_home' : 'clan_war_hold', operationId: op.id, at: now };
        return true;
    }
    if (session.currentTargetId) {
        invoke('GameServer/Bot/AI/BotPvpTactics').stop(session, bot);
        session.currentTargetId = undefined; bot.unselect?.();
    }
    const started = session.spotRelocation ? Travel.tick(session, bot)
        : Travel.start(session, bot, { ...template, center: point, arrivalPoints: [point] }, point);
    session.lastDecision = { action: started || session.spotRelocation ? 'clan_war_travel' : 'clan_war_wait_route',
        returning, operationId: op.id, spotId, at: now };
    return true;
}
module.exports = { tick };
