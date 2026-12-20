'use strict';
const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
require('../src/Global');
invoke('GameServer/DataCache').init();

const Travel = invoke('GameServer/Bot/AI/PartyTravel');
const Spots = invoke('GameServer/Bot/AI/SpotService');
const Review = invoke('GameServer/Bot/AI/PlayerHuntReview');
const Teleport = invoke('GameServer/Actor/Generics/TeleportTo');
const towns = invoke('GameServer/World/TownRespawn').towns;
const { giran_town: giran, dion_town: dion, aden_town: aden } = towns;
const minutes = n => n * 60000;

function actor(at, cash = 0) {
    const money = { fetchId: () => 777, fetchAmount: () => cash };
    return {
        at: { ...at }, moves: [], state: {}, fetchId: () => 123,
        fetchLocX() { return this.at.locX; }, fetchLocY() { return this.at.locY; }, fetchLocZ() { return this.at.locZ; },
        isDead: () => false, fetchRunSpd: () => 120, moveTo(order) { this.moves.push(order); },
        backpack: { fetchItemFromSelfId: id => id === 57 ? money : null, deleteItem(_s, id, amount) {
            assert.equal(id, 777);
            assert(amount <= cash);
            cash -= amount;
        } }
    };
}

const start = { ...giran, locX: giran.locX + 950 };
const route = Travel.plan(start, dion, { adena: 100000 });
assert.equal(route.step.npcId, 7080);
assert.equal(route.fee, 8100);
assert.equal(Travel.plan(start, dion, { adena: 8000 }).fee, 0);
assert.equal(Travel.plan(start, dion, { adena: 100000, karma: 50 }).fee, 0);
assert.equal(Travel.willingness(start, dion, { adena: 8100 }, null, { commitment: 0 }), 'expensive_trip');
assert.equal(Travel.willingness(start, dion, { adena: 8100 }, null, { commitment: 1, looking: true }), null);
assert.equal(Travel.willingness(start, dion, { adena: 0 }, null, { commitment: 0 }), 'long_trip');

const leader = { actor: actor(dion) };
const companion = { actor: actor(start, 30000) };
const bot = companion.actor;
const left = () => bot.backpack.fetchItemFromSelfId(57).fetchAmount();
const now = Date.now();
Review.begin(leader, companion, now);
Travel.begin(leader, companion);
assert.equal(Review.reason(leader, companion, now + minutes(20)), null);
assert.equal(Teleport.syncPartyCompanions(leader, aden, {}, [companion]), 0, 'a leader teleport cannot summon a pending recruit');
const hops = [];
const cached = require.cache[require.resolve('../src/GameServer/Actor/Generics/TeleportTo')];
const original = cached.exports;
try {
    cached.exports = (_session, body, destination, options) => {
        assert.equal(options.followCompanions, false);
        hops.push(destination);
        body.at = destination;
        return true;
    };
    const advance = time => Travel.tick(companion, bot, leader, now + time);
    assert(advance(0));
    assert(bot.moves.length);
    assert.equal(left(), 30000, 'the gatekeeper collects nothing before interaction');
    bot.at = { ...companion.townNpcApproach.destination };
    advance(5000);
    assert(companion.partyJourney.interactionReadyAt);
    companion.currentTargetId = 200;
    assert.equal(advance(12000), false, 'combat interrupts the gatekeeper');
    delete companion.currentTargetId;
    advance(13000);
    assert.equal(hops.length, 0);
    advance(17000);
    assert.deepEqual(hops, [{ locX: route.step.locX, locY: route.step.locY, locZ: route.step.locZ }]);
    assert.equal(left(), 30000 - route.fee);
    assert.equal(advance(20000), false);
    assert.equal(hops.length, 1);
    assert.equal(companion.partyJourney, undefined);

    // Dion to Aden requires a transfer. Each landing has a different
    // gatekeeper and the backpack must be charged exactly once per leg.
    const farLeader = { actor: actor(aden) }, traveler = { actor: actor(dion, 100000) };
    const fullRoute = invoke('GameServer/Bot/Travel/TravelRoutes').between(dion, aden).route;
    assert(fullRoute.hops > 1);
    Travel.begin(farLeader, traveler);
    for (let i = 0; i < 18 && traveler.partyJourney; i++) {
        const before = hops.length;
        Travel.tick(traveler, traveler.actor, farLeader, now + 3000 * i);
        if (hops.length === before && traveler.partyJourney && traveler.townNpcApproach)
            traveler.actor.at = { ...traveler.townNpcApproach.destination };
    }
    assert.equal(traveler.partyJourney, undefined);
    assert.equal(hops.length, 1 + fullRoute.hops);
    assert.equal(traveler.actor.backpack.fetchItemFromSelfId(57).fetchAmount(), 100000 - fullRoute.fee);

    const redirected = { actor: actor(start, 40000) };
    Travel.begin(leader, redirected);
    Travel.tick(redirected, redirected.actor, leader, now);
    redirected.actor.at = { ...redirected.townNpcApproach.destination };
    Travel.tick(redirected, redirected.actor, leader, now + 5000);
    assert(redirected.partyJourney.interactionReadyAt);
    assert.equal(Travel.tick(redirected, redirected.actor, { actor: actor(start) }, now + 8000), false);
    assert.equal(redirected.actor.backpack.fetchItemFromSelfId(57).fetchAmount(), 40000,
        'if the leader comes back before the hop, no obsolete ticket is bought');
} finally { cached.exports = original; }

const walker = { actor: actor(start) };
Travel.begin(leader, walker);
Travel.tick(walker, walker.actor, leader);
assert.equal(walker.actor.moves[0].to.locX, dion.locX, 'without a fare the recruit runs');
assert.equal(walker.actor.at.locX, start.locX);

const guest = {}, player = actor(start);
assert.equal(Travel.leftBehind(guest, player, leader.actor, now), false);
assert.equal(Travel.leftBehind(guest, player, leader.actor, now + minutes(2)), false);
player.at.locX -= 20000;
assert.equal(Travel.leftBehind(guest, player, leader.actor, now + minutes(15)), false, 'progress extends the trip');
assert.equal(Travel.leftBehind(guest, player, leader.actor, now + minutes(21)), true, 'a stalled player eventually leaves');
player.at = { ...dion, locX: dion.locX + 5900 };
assert.equal(Travel.leftBehind(guest, player, leader.actor, now + minutes(22)), false);
assert.equal(guest.travel, undefined);

const spot = { id: '0_0', center: { locX: 3000, locY: 3000, locZ: 0 } };
Spots.spots = [spot];
const first = { locX: 10, locY: 10, locZ: 0 }, opposite = { locX: 5980, locY: 5980, locZ: 0 };
assert(Travel.together(first, opposite), 'opposite corners of a single spot can still group');
assert(!Travel.together(first, { ...opposite, locX: 6900 }));
console.log('Party travel, C4 fare, guest travel time and spot coverage passed');
