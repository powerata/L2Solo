'use strict';
const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
require('../src/Global');
invoke('GameServer/DataCache').init({ validate: false });

const Resources = invoke('GameServer/Clan/ClanResources');
const UI = require('../src/WorldObserver/public/clanResources');
const Wars = require('../src/WorldObserver/public/clanWars');
const Profiles = invoke('GameServer/Bot/Population/SpotProfiles');
const Spots = invoke('GameServer/Bot/AI/SpotService');
const spot = { id: 'plain', name: '<test> & valley', minLevel: 39, maxLevel: 45, avgLevel: 42, density: 12,
    center: { locX: 100, locY: 100, locZ: 5 }, npcEntries: [] };
const at = Date.now(), replacements = [];
function patch(owner, key, value) {
    const old = owner[key];
    replacements.push(() => { owner[key] = old; });
    owner[key] = value;
}
const clan = { id: 21, leaderId: 31, members: [31, 32, 33].map(id => ({ id })) };
const d = { active: true, plans: new Map(), membershipRevision: 1, autonomous: new Set([21]),
    clans: { findById: () => clan }, states: new Map(), parties: { admitted: () => [] },
    territory: { interests: new Map(), camps: new Map(), summaries: () => [] } };
for (const { id } of clan.members) d.states.set(id, { characterId: id, level: 42, phase: 'hot', activity: 'hunting',
    accountName: 'bot_' + id, loc: { ...spot.center }, inventory: {}, adena: 50000, stats: { classId: id === 31 ? 15 : 2,
        equipmentPlan: { status: 'active', target: { selfId: 2 } } } });

try {
    const Table = invoke('GameServer/Bot/AI/SpotValueTable');
    const quotes = invoke('GameServer/AfkTrade/AfkTradeService');
    const arsenal = invoke('GameServer/Bot/Economy/StaticMerchantPricing');
    patch(quotes, 'offers', () => [{ price: 1800 }]);
    patch(arsenal, 'botBuyPrice', () => 10);
    patch(Profiles, 'cache', [spot, { ...spot, id: 'mine' }, { ...spot, id: 'boss', raidBoss: true }]);
    patch(Profiles, 'spotHunters', () => { throw Error('cannot observe competitors remotely'); });
    patch(Spots, 'findCurrentSpot', () => spot);
    patch(Table, 'roleFor', () => 'dps');
    patch(Table, 'rankedSpotIds', () => ['plain', 'mine', 'boss']);
    patch(invoke('GameServer/Bot/Economy/WalkBack'), 'tripHours', () => 0);
    patch(invoke('GameServer/Bot/Population/PartyProgressComparison'), 'prepare', (members, { objective }) => ({
        rows: new Map(members.map(s => [s.characterId, { kills: 12, riskHours: 0, adena: 2000, loot: 200,
            costs: objective.spotId === 'plain' ? 100 : 1300 }])) }));
    patch(invoke('GameServer/Bot/Economy/SpotEconomics'), 'create', () => (target, shots, hour) => hour);
    Resources.tick(d, at);
    Resources.rank(clan, d, at);
    for (let n = 1; n <= 4; n++) Resources.tick(d, at + n);
    const ranked = Resources.rank(clan, d, at + 5);
    assert.deepEqual(ranked.map(r => [r.spotId, r.netPerHour]), [['plain', 6300], ['mine', 2700]]);
    assert.equal(ranked[0].partySize, 3);
    assert(Resources.itemValue(2, 21, at).need > 0);
    assert(Resources.itemValue(2, 21, at).demand > 0);
    assert.equal(Resources.itemValue(2, 22, at).need, 0);
    const contested = Resources.rank(clan, d, at + 6, [{ spotId: 'plain', members: 3, rivals: 10 }]);
    assert.equal(contested[0].spotId, 'mine', 'a reported need for guards can change priorities');
    const diplomacy = invoke('GameServer/Clan/ClanResourceDiplomacy');
    patch(diplomacy, 'interruptions', () => new Map([['plain', { amount: 4900, deaths: 1 }]]));
    const afterLoss = Resources.rank(clan, d, at + 7);
    assert.equal(afterLoss[0].spotId, 'mine', 'recent losses change priorities after enemies leave');
    assert(afterLoss[1].recentLoss > 4900);
    d.territory.interests.set(21, ranked);
    d.territory.camps.set(21, new Map([['plain', { held: true, updatedAt: at }]]));
    const npc = { fetchLocX: () => 100, fetchLocY: () => 100, fetchLocZ: () => 5, fetchSelfId: () => 100 };
    const item = {}, session = { actor: { ...npc, fetchClanId: () => 21 }, onFarmLoot: () => 'autopilot' };
    assert.equal(Resources.award(session, item), session.onFarmLoot, 'ignore player drops');
    Resources.markDrop(item, npc);
    const success = Resources.award(session, item);
    assert.equal(Resources.inspect(21).metrics.net, 0, 'uncollected items do not earn income');
    assert.equal(success(57, [{ amount: 125 }]), 'autopilot');
    const unit = Resources.itemValue(2, 21).price;
    assert(unit > 0);
    Resources.award(session, npc, true)(2, [{ amount: 1 }, { amount: 1 }]);
    Resources.expense(session, 1835, 3);
    Resources.award({ actor: {} }, item)(2, [{ amount: 2 }]);
    Resources.bossKill(session, npc);
    Resources.bossKill({ actor: {} }, npc);
    Resources.event({ type: 'lost', clanId: 21, enemyClanId: 22, spotId: 'plain', at });
    d.territory.summaries = () => [{ spotId: 'plain', memberIds: [31, 32, 33], members: 3, held: true }];
    d.parties.admitted = () => [
        { partyId: 'farm', memberIds: [31, 32, 90], spotId: 'plain' },
        { partyId: 'expedition', memberIds: [34], stats: { objective: { sourceKind: 'raid', spotId: 'raid:1', clanId: 21 } } },
        { partyId: 'foreign', memberIds: [91], spotId: 'plain' }
    ];
    const data = Resources.inspect(21);
    assert.deepEqual(data.operations.map(r => [r.kind, r.members]), [['farming', 2], ['raid', 1]]);
    assert.equal(data.metrics.bossShare, 0.5);
    assert.equal(data.metrics.lootShare, 0.5);
    assert.equal(data.metrics.guardedIncome, 95 + unit * 2);
    assert.equal(data.metrics.defenseCosts, 30);
    assert.equal(data.actual[0].net, 95 + unit * 2);
    assert.equal(data.metrics.lost, 1);
    data.raids = [{ spotId: 'raid:1', name: 'Core', status: 'alive', grandBoss: true, chance: 0.65, expectedLoot: 8300,
        competitors: [22], best: { itemId: 123, alternatives: 0 } }];
    data.diplomacy.agreements = [{ partnerId: 22, kind: 'joint_raid', share: 25, until: at + 60000 }];
    const html = UI.render(data, { relative: () => 'now', clans: [{ id: 22, name: '<partner>' }], expanded: ['spots'] });
    assert(html.includes('50%') && html.includes('65%') && html.includes('Core') && html.includes('Joint raid'));
    assert(html.includes('Observed rivals') && html.includes('0 other sources'));
    assert(html.includes('&lt;test&gt; &amp; valley') && html.includes('&lt;partner&gt;') && !html.includes('<partner>'));
    assert(html.includes('data-resources="spots" open'));
    const war = Wars.render({ campaigns: { operations: [{ clanId: 21, kind: 'capture_spot', targetSpotId: 'plain', enemyClanId: 0 }] } }, 21);
    assert(war.includes('Capture a hunting ground') && !war.includes('/clans/0'));
    Resources.stop(d);
    assert.equal(Resources.inspect(21), null);
    console.log('Clan forecasts, income attribution, dominance shares and Observer passed');
} finally {
    Resources.stop(d);
    for (const restore of replacements.reverse()) restore();
}
