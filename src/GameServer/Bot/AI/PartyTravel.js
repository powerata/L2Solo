'use strict';

const { CLIENT_VISIBILITY_RADIUS, inClientView } = require('../../World/WorldConstants');
const Routes = require('../Travel/TravelRoutes');
const Payment = require('../Travel/TripPayment');
const { speech: botText } = require('./BotSpeechLanguage');
const MINUTE = 60000;
const NO_PROGRESS_MS = 5 * MINUTE;

const point = body => ({ locX: body.fetchLocX(), locY: body.fetchLocY(), locZ: body.fetchLocZ() });
const distance = (a, b) => Math.hypot(a.locX - b.locX, a.locY - b.locY);

// Visibility is sufficient for a spontaneous offer. A hunting ground may
// extend beyond it or span several cells. Use the actual floor and pieces.
function localTo(origin) {
    let spot;
    return where => {
        if (!origin || !where) return false;
        if (inClientView(origin.locX, origin.locY, where.locX, where.locY)) return true;
        const spots = invoke('GameServer/Bot/AI/SpotService');
        if (spot === undefined) spot = spots.spots ? spots.findCurrentSpot(origin) || null : null;
        return !!spot && spots.containsLocation(spot, where);
    };
}

const together = (a, b) => localTo(a)(b);

// Compare walking all the way with walking to a real gatekeeper, paying
// each leg of the C4 route, then running from the last landing to the hunt.
function plan(from, to, { adena = 0, karma = 0, speed = 120 } = {}) {
    const ms = units => Math.ceil(units * 1000 / (speed > 0 ? speed : 120));
    const walk = { durationMs: ms(distance(from, to)), fee: 0 };
    if (distance(from, to) <= CLIENT_VISIBILITY_RADIUS || invoke('GameServer/Karma').closesTowns(karma)) return walk;
    const { start, route } = Routes.between(from, to);
    if (!route?.hops || route.fee > adena) return walk;
    const durationMs = ms(distance(from, start) + distance(route.steps.at(-1), to)) + route.hops * 5000;
    return durationMs < walk.durationMs ? { durationMs, fee: route.fee, step: route.steps[0], town: start.name } : walk;
}

function wallet(bot) {
    return { adena: Payment.actorAdena(bot), karma: bot.fetchKarma?.(),
        speed: bot.fetchCollectiveRunSpd?.() || bot.fetchRunSpd?.() };
}

function willingness(from, to, state, bot, { familiar, looking, required, commitment = 0.5 }) {
    if (!from || !to || together(from, to)) return null;
    const purse = bot ? wallet(bot) : { adena: Payment.coldAdena(state), karma: state.stats?.karma };
    const trip = plan(from, to, purse);
    // Compare the journey to the useful time this bot is prepared to invest.
    // Spending an entire wallet carries the same weight as a ten-minute walk.
    const expense = trip.fee / Math.max(1, purse.adena);
    const patience = 3 + 6 * commitment + (looking ? 5 : 0) + (familiar ? 8 : 0) + (required ? 5 : 0);
    if (trip.durationMs / MINUTE + 10 * expense <= patience) return null;
    return expense > 0 && trip.durationMs / MINUTE <= patience ? 'expensive_trip' : 'long_trip';
}

function begin(leader, session) {
    delete session.partyJourney;
    const target = leader.clanCommandParty?.commander?.actor || leader.actor;
    const from = point(session.actor), to = point(target);
    if (distance(from, to) <= CLIENT_VISIBILITY_RADIUS) return;
    session.partyJourney = { progress: Date.now(), to };
}

function arrived(session, leader) {
    delete session.partyJourney;
    invoke('GameServer/Bot/AI/CompanionNavigationRecovery').clear(session);
    invoke('GameServer/Bot/AI/TownNpcApproach').reset(session);
    if (session.playerHunt) require('./PlayerHuntReview').begin(leader, session);
}

// The normal following AI takes over once the recruit can see the leader.
// Every tick recomputes the next leg from the actual body, including after
// a hop or a change of destination. There is no delayed movement callback.
function tick(session, bot, leader, now = Date.now()) {
    const journey = session.partyJourney;
    if (!journey) return false;
    const target = leader.clanCommandParty?.commander?.actor || leader.actor;
    const from = point(bot), to = point(target);
    if (distance(from, to) <= CLIENT_VISIBILITY_RADIUS) {
        arrived(session, leader);
        return false;
    }
    const combat = session.pvpDefense || session.currentTargetId || bot.state?.fetchHits?.() || bot.state?.fetchCasts?.()
        || (session.incomingThreatId && now - session.incomingThreatAt < 5000);
    if (combat || session.botStay || bot.isDead() || session.pendingActorTeleport || target.isDead?.()) {
        journey.progress = now;
        delete journey.interactionReadyAt;
        return false;
    }
    const trip = plan(from, to, wallet(bot));
    const step = trip.step;
    const navigation = invoke('GameServer/Bot/AI/CompanionNavigationRecovery');
    const approach = invoke('GameServer/Bot/AI/TownNpcApproach');
    const key = step ? step.npcId + '/' + step.destinationId : 'walk';
    if (journey.key !== key || distance(journey.to, to) > CLIENT_VISIBILITY_RADIUS) {
        if (journey.key) bot.automation?.abortAll?.(bot);
        navigation.clear(session);
        approach.reset(session);
        delete journey.interactionReadyAt;
        journey.key = key;
        journey.to = to;
        journey.best = Infinity;
    }
    let destination = to, radius = 150;
    if (step) {
        const services = invoke('GameServer/Bot/Economy/TownServiceCatalog');
        const gate = services.targetForNpc(services.ROLES.GATEKEEPER, trip.town, step.npcId, { from });
        if (gate) {
            destination = gate;
            if (distance(from, gate) < CLIENT_VISIBILITY_RADIUS) {
                const interaction = approach.planOpen(session, bot, gate, 'party_meeting', {
                    bodiesNear: invoke('GameServer/Bot/AI/TownNpcBodies').seenBy(bot)
                });
                const ready = interaction?.ready === true && Math.abs(from.locZ - gate.locZ) < 500;
                if (invoke('GameServer/Bot/AI/TownTransitPolicy').interact(journey, bot, ready, now)) {
                    delete journey.interactionReadyAt;
                    if (Payment.payActor(session, bot, { fee: step.fee })) {
                        journey.progress = now;
                        invoke('GameServer/Actor/Generics/TeleportTo')(session, bot, {
                            locX: step.locX, locY: step.locY, locZ: step.locZ
                        }, { followCompanions: false });
                    }
                    return true;
                }
                if (ready) return true;
                destination = interaction?.destination || gate;
                radius = interaction?.arrivalRadius || radius;
            }
        }
    }
    const remaining = distance(from, destination);
    if (remaining + 100 < journey.best) {
        journey.progress = now;
        journey.best = remaining;
    }
    if (now - journey.progress > NO_PROGRESS_MS) {
        invoke('GameServer/Bot/BotManager').botTell(session, leader.clanCommandParty?.commander || leader,
            botText("I cannot reach your camp. I'll try another hunt."));
        invoke('GameServer/Bot/AI/PartyCompanionService').detach(leader, session, { source: 'route_failed' });
        return true;
    }
    const move = navigation.move(session, bot, destination, 'party_meeting', { targetActor: null, arrivalRadius: radius });
    if (move.status === 'exhausted') navigation.clear(session);
    return true;
}

// The player travels manually. Allow the estimated journey and keep the
// seat while they make progress, including a detour towards a gatekeeper.
function leftBehind(guest, actor, owner, now = Date.now()) {
    const from = point(actor), to = point(owner);
    if (together(from, to) || actor.isDead() || owner.isDead()) {
        delete guest.travel;
        return false;
    }
    const remaining = distance(from, to);
    if (!guest.travel) {
        const trip = plan(from, to, wallet(actor));
        guest.travel = { best: remaining, progress: now, from, to, until: now + trip.durationMs + 3 * MINUTE };
    }
    const travel = guest.travel;
    // Measure the player's advance toward the last meeting point. A leader
    // walking past a stationary player must not count as player progress.
    if (distance(from, travel.to) + 100 < travel.best && distance(from, travel.from) > 80) {
        travel.best = remaining;
        travel.progress = now;
        travel.from = from;
        travel.to = to;
    }
    return now >= travel.until && now - travel.progress >= NO_PROGRESS_MS;
}

module.exports = { localTo, together, point, plan, willingness, begin, tick, leftBehind };
