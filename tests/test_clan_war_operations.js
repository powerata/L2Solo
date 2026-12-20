const assert = require('assert');
require('../src/Global');
invoke('GameServer/DataCache').init();
const Policy = require('../src/GameServer/Clan/ClanWarPolicy');
const Config = require('../src/GameServer/Clan/ClanWarConfig');
const View = require('../src/GameServer/Clan/ClanWarView');
const Geodata = invoke('GameServer/Geodata/GeodataEngine');
const originalHeight = Geodata.getHeight;
Geodata.getHeight = (_x, _y, z) => z;
const at = Date.now(), home = { locX: 145224, locY: 120001, locZ: -4500 };
const target = { ...home, locX: home.locX + 3500 };
const spot = { id: '24_20:antharas_lair', name: 'War ground', center: home, minLevel: 35, maxLevel: 45, avgLevel: 40 };
const wars = new View();
const row = { fromClanId: 10, toClanId: 20, active: 1, revision: 1 };
wars.accept(row); wars.accept({ ...row, fromClanId: 20, toClanId: 10, revision: 2 });
const op = { id: 'war-operation', clanId: 10, enemyClanId: 20, status: 'assembling',
    targetSpotId: spot.id, targetLoc: target, homeSpotId: spot.id, homeLoc: home, expiresAt: at + 900000 };
const party = { partyId: 'war-party', revision: 7, leaderId: 1, memberIds: [1, 2, 3], status: 'hot', spotId: spot.id,
    startedAt: at, nextResolveAt: at, stats: { warOperation: op } };
const members = [1, 2, 3].map(characterId => ({ characterId, name: `WarMember${characterId}`, level: 40,
    accountName: 'bot_war_operation', phase: 'hot', activity: 'grouped', spotId: spot.id,
    loc: { ...home }, party: { partyId: party.partyId, leaderId: 1 }, simulation: { revision: 1 },
    vitals: { hp: 1000, maxHp: 1000, mp: 500, maxMp: 500 }, timing: { nextResolveAt: at },
    inventory: {}, stats: { clanId: 10, role: characterId === 3 ? 'healer' : 'dps' } }));
try {
    const Admission = require('../src/GameServer/Bot/Population/PartyAdmission').PartyAdmission;
    const admission = new Admission(), budget = { maxPlayingPopulation: 8 };
    assert.equal(admission.reserveWar([{}, {}], budget, 10, at), null, 'war cannot exceed the shared party cap');
    assert.equal(admission.reserve([{}], budget, { now: at + 1 }), null, 'ordinary formation cannot consume the next slot promised to a ready war party');
    const release = admission.reserveWar([{}], budget, 10, at + 1);
    assert.equal(typeof release, 'function'); assert.equal(admission.pending, 1);
    release(); assert.equal(admission.pending, 0);
    admission.reserveWar([{}, {}], budget, 20, at + 2);
    const expired = admission.reserve([{}], budget, { now: at + 60003 });
    assert.equal(typeof expired, 'function', 'abandoned demand expires without blocking ordinary formation'); expired();
    assert(Policy.available(members[0], at));
    assert(!Policy.available({ ...members[0], stats: { ...members[0].stats, partyMarketReturn: {
        partyId: 'another-war-party', warOperationId: 'another-operation', until: at + 60000 } } }, at),
    'a member returning from supplies cannot be stolen by a different war roster');
    assert(!Policy.available({ ...members[0], stats: { ...members[0].stats, tradeMeeting: {} } }, at));
    assert(!Policy.available({ ...members[0], phase: 'offline' }, at));
    const role = s => s.stats.role;
    assert.equal(Policy.roster(members, role).length, 3);
    assert.equal(Policy.roster(members.filter(s => role(s) !== 'healer'), role).length, 0);
    assert.equal(Policy.roster(members.map(s => role(s) === 'healer' ? { ...s, level: 75 } : s), role).length, 0,
        'a low-level assault cannot borrow a healer from an unrelated level band');
    wars.accept({ ...row, active: 0, revision: 3 });
    assert.equal(Policy.operationOutcome(op, members, wars.between(10, 20), at), 'war_ended');
    assert.equal(Policy.operationOutcome(op, [members[0], members[1], { ...members[2], vitals: { hp: 0 } }], { mutual: true }, at), 'losses');
    assert.equal(Policy.operationOutcome(op, members, { mutual: true }, op.expiresAt), 'time_limit');
    assert(!Policy.accepts({ traits: { caution: 1, assertiveness: 0 }, ownMembers: 3, enemyMembers: 9, hostility: 90 }));
    assert.equal(Config.hostilityThreshold, 25);
    assert.equal(Config.minHarmEpisodes, 3);
    assert.equal(Policy.threshold(), 25, 'the policy fallback uses the configured default base');
    const aggressive = { caution: 0, assertiveness: 1 }, cautious = { caution: 1, assertiveness: 0 };
    assert.equal(Policy.threshold(aggressive, Config.hostilityThreshold), 20);
    assert.equal(Policy.threshold(cautious, Config.hostilityThreshold), 30);
    const evidence = [1, 2, 3].map(id => ({ episode: `threshold-${id}`, category: 'harm', weight: 1, at }));
    const grievance = (hostility, traits, episodes = evidence) => Policy.grievance({ at, halfLife: 86400000,
        hostility, trust: 0, fear: 0, familiarity: 0, evidence: episodes }, traits, at, Config);
    for (const [traits, boundary] of [[aggressive, 20], [{}, 25], [cautious, 30]]) {
        assert(grievance(boundary, traits).ready, 'three distinct harm episodes admit a declaration at the leader threshold');
        assert(!grievance(boundary - 0.01, traits).ready, 'hostility below the leader threshold still refuses');
        assert(!grievance(100, traits, evidence.slice(0, 2)).ready, 'even maximal hostility cannot replace the third episode');
        assert(!grievance(100, traits, evidence.map(e => ({ ...e, episode: 'same-fight' }))).ready,
            'multiple reports of one fight cannot impersonate three episodes');
    }
    const sourceConfig = options.default.ClanWars;
    try {
        options.default.ClanWars = { ...sourceConfig, hostilityThreshold: 25 };
        assert.equal(Config.reload().hostilityThreshold, 25, 'configuration no longer clamps the new base back to thirty');
    } finally { options.default.ClanWars = sourceConfig; Config.reload(); }
    assert.equal(Policy.threshold({}, 70), 70, 'a configured threshold is not silently clamped back to the default personality band');
    const Runtime = invoke('GameServer/Clan/ClanWarRuntime');
    const NativeMove = invoke('GameServer/Bot/AI/BotClanWarOperation');
    const Travel = invoke('GameServer/Bot/AI/BotSpotTravel'), Tactics = invoke('GameServer/Bot/AI/BotPvpTactics');
    const Spots = invoke('GameServer/Bot/AI/SpotService'), Restrictions = invoke('GameServer/Effects/EffectRestrictions');
    const oldStart = Travel.start, oldStop = Tactics.stop, oldSpot = Spots.findById, oldCanUse = Restrictions.canUseBasicAction;
    let nativeLocation = home; const destinations = [];
    const actor = { fetchClanId: () => 10, fetchLocX: () => nativeLocation.locX,
        fetchLocY: () => nativeLocation.locY, fetchLocZ: () => nativeLocation.locZ, state: { fetchCasts: () => false } };
    const session = { actor };
    try {
        Runtime.view.replace([row, { ...row, fromClanId: 20, toClanId: 10, revision: 2 }]);
        Travel.start = (_session, _actor, _spot, destination) => { destinations.push(destination); return true; };
        Tactics.stop = () => {}; Spots.findById = () => spot; Restrictions.canUseBasicAction = () => true;
        assert(NativeMove.tick(session, actor, party, at));
        assert.deepEqual(destinations[0], target, 'visible parties travel through the native spot-travel owner');
        nativeLocation = target;
        assert(NativeMove.tick(session, actor, party, at)); assert.equal(session.lastDecision.action, 'clan_war_hold');
        assert(NativeMove.tick(session, actor, party, op.expiresAt + 1));
        assert.deepEqual(destinations.pop(), home, 'an expired war order travels home through normal live movement');
        Runtime.view.accept({ ...row, active: 0, revision: 3 });
        assert(NativeMove.tick(session, actor, party, at)); assert.deepEqual(destinations[1], home);
        session.pvpDefense = {};
        assert(!NativeMove.tick(session, actor, party, at), 'an operation cannot replace an active native PvP action');
    } finally {
        Travel.start = oldStart; Tactics.stop = oldStop; Spots.findById = oldSpot; Restrictions.canUseBasicAction = oldCanUse;
        Runtime.view.replace([]);
    }
    // Exercise the real live-party entry point: a distant healer with a
    // pending group buff must not keep the scouts from using transport.
    const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty'), Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
    const World = invoke('GameServer/World/World'), Awareness = invoke('GameServer/Bot/AI/PartyAwareness');
    const LiveCombat = require('../src/GameServer/Bot/CombatAI/LiveCombat');
    const saved = [];
    function patch(object, key, value) {
        const old = object[key]; saved.push(() => { object[key] = old; }); object[key] = value;
    }
    try {
        const group = party.memberIds.map(id => {
            const body = { ...actor, fetchId: () => id, fetchLocX() { return this.x; }, x: home.locX - id * 10000 };
            return { actor: body, hotBackgroundPartyId: party.partyId };
        });
        const live = group[0], tick = now => Hot.tick(live, live.actor, {}, {}, now || at);
        const calls = [];
        patch(Parties, 'find', () => party);
        patch(World, 'registeredActorById', id => ({ actor: group[id - 1].actor, session: group[id - 1] }));
        patch(Awareness, 'npcThreateningActor', () => null);
        patch(Tactics, 'stop', () => {});
        patch(Spots, 'findById', id => ({ ...spot, id }));
        patch(Spots, 'findCurrentSpot', () => spot);
        patch(Restrictions, 'canUseBasicAction', () => true);
        patch(Travel, 'start', (_, __, destination) => { calls.push(destination.id); return true; });
        patch(Travel, 'tick', () => { calls.push('travel_tick'); return true; });
        patch(Travel, 'cancel', s => { delete s.spotRelocation; calls.push('cancel'); return true; });
        patch(LiveCombat, 'prepare', (_, __, options) => {
            assert.deepEqual(options.members, group);
            calls.push('prepare');
            return true;
        });
        for (const kind of ['raid_scout', 'guard_spot', 'capture_spot']) {
            party.stats.warOperation = { ...op, kind, enemyClanId: 0, homeSpotId: 'home' };
            group.forEach((s, i) => { s.actor.x = home.locX - i * 10000; });
            assert(tick()); assert.equal(calls.pop(), spot.id, kind + ' travels before preparing');
            live.spotRelocation = { spotId: spot.id, destination: target };
            assert(tick()); assert.equal(calls.pop(), 'travel_tick');
            delete live.spotRelocation;
            live.actor.x = target.locX;
            assert(tick()); assert.equal(calls.length, 0, 'first arrivals do not buff distant members');
            group.forEach(s => { s.actor.x = target.locX; });
            assert(tick()); assert.equal(calls.pop(), 'prepare', 'the rallied group prepares for combat');
            assert(tick(op.expiresAt)); assert.equal(calls.pop(), 'home', 'preparation cannot delay withdrawal');
            live.spotRelocation = { spotId: spot.id, destination: target };
            party.stats.warOperation.status = 'returning';
            assert(tick()); assert.deepEqual(calls.splice(0), ['cancel', 'home'], 'a recall cancels the obsolete outgoing route');
        }
    } finally { saved.reverse().forEach(restore => restore()); }
    console.log('Clan war operations: coherent roster, busy-member exclusion, witnessed same-sector travel, holding, losses and physical return passed');
} finally { Geodata.getHeight = originalHeight; }
