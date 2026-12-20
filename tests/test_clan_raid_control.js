'use strict';
const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
require('../src/Global');
invoke('GameServer/DataCache').init({ validate: false });
const Control = require('../src/GameServer/Clan/ClanRaidControl');
const Economics = require('../src/GameServer/Clan/ClanRaidEconomics');
const Deployment = require('../src/GameServer/Clan/ClanDeployment');
const Grand = require('../src/GameServer/RaidBoss/GrandBossRules');
const Catalog = invoke('GameServer/RaidBoss/RaidBossSourceCatalog');
const World = invoke('GameServer/World/World');
const Index = invoke('GameServer/World/RaidEntityIndex');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
const { OpportunisticRaidDirector } = require('../src/GameServer/Bot/Population/OpportunisticRaidDirector');
const fixture = require('./fixtures/raid_priority_world.json');
const at = fixture.at, spot = Catalog.findById('raid:' + fixture.bossId);
const members = fixture.expected.map(id => {
    const row = fixture.members.find(s => s.characterId === id);
    return { ...structuredClone(row), level: id === 2006587 ? 50 : row.level, phase: 'hot', clanId: 7,
        accountName: 'bot_' + id, party: {}, updatedAt: at,
        stats: { ...row.stats, clanId: 7, coldCombat: { ...row.captured,
            skills: Combat.skillSnapshotsFromRecords(row.skills.map(([selfId, level]) => ({ selfId, level }))) } },
        inventory: Object.fromEntries(row.items.map(item => [item.selfId, item])) };
});
const clan = { id: 7, members: members.map(s => ({ id: s.characterId })) };
const states = new Map(members.map(s => [s.characterId, s]));
const parties = [], sightings = [], replacements = [];
const d = { plans: new Map(), active: true, canContinue: () => true, canWork: () => true,
    autonomous: new Set([7]), states, ownMembers: () => members, clans: { findById: () => clan,
        clanOfMember: id => states.has(id) ? clan : null },
    territory: { summaries: () => [], orders: () => [], interests: new Map() }, war: { view: { between: () => ({ mutual: false }) } },
    parties: { admitted: () => parties, active: () => parties, find: id => parties.find(p => p.partyId === id) } };
function patch(obj, key, value) {
    const previous = obj[key];
    replacements.push(() => { obj[key] = previous; });
    obj[key] = value;
}
let nearby = false, boss, treaty = false, lookups = 0;
const body = (id, clanId = 7) => ({ fetchId: () => id, fetchClanId: () => clanId,
    fetchLevel: () => 50, fetchIsOnline: () => true, isDead: () => false,
    fetchLocX: () => spot.center.locX + (nearby ? 0 : 20000), fetchLocY: () => spot.center.locY,
    fetchLocZ: () => spot.center.locZ });
const sessions = members.map(m => ({ actor: body(m.characterId), accountId: m.accountName, plan: 'hunting' }));
const rival = { actor: { ...body(51, 8), fetchDestId: () => 99 } };
const scout = sessions[0];
const minute = 60000;

async function run() {
    for (const drop of Grand.data.epicDrops) {
        const epic = Catalog.findById('raid:' + drop.npcId);
        const value = Economics.loot(epic, 7, epic.avgLevel, at);
        assert(value.expectedLoot > 0 && value.best.units > 0 && value.strategicValue > value.expectedLoot);
        const valuation = Economics.evaluate(epic, 7, members.map(m => ({ ...m, level: epic.avgLevel })), {}, at);
        assert(valuation.chance > 0 && valuation.chance < 1);
        assert.equal(value.best.itemId, drop.itemId);
        const window = Economics.windowFor(drop.npcId, at);
        assert.equal(window.expectedFrom, at + Grand.respawnDelayMs(drop.npcId, () => 0));
        assert.equal(window.expectedTo, at + Grand.respawnDelayMs(drop.npcId, () => 1));
        assert(window.expectedTo > window.expectedFrom);
    }
    patch(Catalog, 'all', () => [spot]);
    patch(Catalog, 'liveTemplateIds', () => assert.fail('raid planning must not query server-wide live bosses'));
    patch(World, 'registeredActorById', id => {
        const session = sessions.find(s => s.actor.fetchId() === id);
        return session && { session, actor: session.actor };
    });
    patch(World, 'fetchVisibleUsers', () => [...sessions, rival]);
    patch(Index, 'bossByTemplateId', () => { lookups++; return boss; });
    patch(Threats, 'visible', () => true);
    patch(invoke('GameServer/Geodata/GeodataEngine'), 'hasLineOfSight', () => true);
    patch(require('../src/GameServer/Clan/ClanResources'), 'event', e => sightings.push(e));
    patch(require('../src/GameServer/Clan/ClanResourceDiplomacy'), 'allowed', () => treaty);
    patch(require('../src/GameServer/Clan/BotAlliance'), 'allied', () => false);
    Control.tick(d, at);
    assert.equal(lookups, 0);
    assert.equal(Control.source(7, spot, at), null);
    const task = Deployment.prepare(d, clan, {}, at, []);
    assert.equal(task.intel.kind, 'raid_scout');
    assert.equal(task.selected.length, 3);
    nearby = true;
    Control.tick(d, at + 1);
    assert.equal(Control.inspect(7, at + 1)[0].status, 'absent');
    assert.equal(Control.inspect(7, at + 1)[0].killedAt, undefined, 'an empty spawn is not a witnessed kill');
    boss = { ...body(99), fetchSelfId: () => fixture.bossId, fetchHp: () => 5000, raidInstanceId: 'native_one' };
    Control.tick(d, at + 2);
    assert.equal(Control.source(7, spot, at + 2).raidInstanceId, 'native_one');
    assert.equal(Control.source(8, spot, at + 2), null);
    assert.equal(Control.source(7, spot, at + 9 * minute), null);
    const operation = { id: 'guard', clanId: 7, kind: 'raid_intercept', targetSpotId: spot.id, targetLoc: spot.center,
        startedAt: at + 2, expiresAt: at + 10 * minute };
    assert(Control.orders(clan, d, at + 2).some(op => op.kind === 'raid_intercept'));
    parties.push({ partyId: 'protect', memberIds: [scout.actor.fetchId()], stats: { warOperation: operation } });
    scout.hotBackgroundPartyId = 'protect';
    const order = { spotId: spot.id, clanId: 7, targetId: 51, targetClanId: 8, operationId: operation.id };
    assert(Control.allowed(order, scout.actor, rival.actor, at + 3));
    treaty = true;
    assert(!Control.allowed(order, scout.actor, rival.actor, at + 3));
    treaty = false;
    parties.pop();
    delete scout.hotBackgroundPartyId;
    assert(!Control.allowed(order, scout.actor, rival.actor, at + 3));

    let formed;
    const service = new OpportunisticRaidDirector({ now: () => at + 4, canWork: () => true, catalog: Catalog,
        config: { opportunisticRaidExpeditionMs: 1800000, opportunisticRaidMemberCooldownMs: 60000 },
        life: { cachedState: id => states.get(id), statesByIds: async ids => ids.map(id => states.get(id)) },
        memory: { ensureMany: async () => {}, assess: () => ({ ready: true, disposition: 'neutral' }) },
        bossFree: () => assert.fail('a known competitor does not reserve this boss'),
        assess: async () => ({ ready: true, supplies: [] }),
        form: async (roster, goal) => {
            formed = goal;
            return { partyId: 'raid', memberIds: roster.map(m => m.characterId), startedAt: at + 4 };
        } });
    service.pool = states;
    await service.discover(at + 4, [], { current: () => true });
    await service.forecastOne(at + 4, [], () => true);
    assert(formed.resourceRaid && formed.clanId === 7 && formed.spotId === spot.id);
    parties.push({ partyId: 'raid', memberIds: fixture.expected, spotId: spot.id, stats: { objective: formed } });
    Control.tick(d, at + 5);
    assert(Control.orders(clan, d, at + 5).some(o => o.kind === 'raid_cover'));
    boss.raidInstanceId = 'native_two';
    assert.equal(Control.raidDecision(7, members, spot, at + 6), 'cancel', 'new spawn requires another report');
    boss.raidInstanceId = 'native_one';
    boss.raidMemoryAttackers = new Map([[51, false]]);
    scout.hotBackgroundPartyId = 'raid';
    const outcomes = [];
    patch(invoke('Database'), 'recordBotRaidOutcome', row => { outcomes.push(row); return Promise.resolve(); });
    await invoke('GameServer/Bot/AI/BotRaidMemory').recordHotVictory(boss, scout, [], at + 7);
    Control.victory(boss, scout, [scout.actor.fetchId()], at + 8);
    assert.equal(Control.winnerPartyId(fixture.bossId, at), 'raid');
    assert.equal(sightings.filter(e => e.type === 'raid_won').length, 1);
    assert.equal(sightings.filter(e => e.type === 'raid_lost' && e.clanId === 8).length, 1);
    assert.deepEqual(outcomes[0].winningParticipantIds, [scout.actor.fetchId()]);
    assert.equal(boss.fetchHp(), 5000, 'observing a death never changes world HP');
    const reports = Control.review(d, clan, {});
    assert.equal(reports[0].expectedFrom, at + 7 + 300 * minute);
    assert.equal(reports[0].expectedFrom, reports[0].expectedTo);
    d.plans.set(7, { raidIntel: reports });
    Control.clear(); nearby = false; parties.length = 0;
    Control.tick(d, at + 9);
    assert.equal(Control.inspect(7, at + 9)[0].status, 'killed');
    assert.equal(Control.orders(clan, d, at + 9).length, 0);
    const prep = reports[0].expectedFrom - 3 * minute;
    Control.tick(d, prep);
    assert.equal(Control.raidDecision(7, members, spot, prep), 'wait');
    assert(Control.orders(clan, d, prep).some(o => o.kind === 'raid_scout'));
    nearby = true;
    boss.raidInstanceId = 'native_two';
    const intercept = { ...operation, startedAt: prep, expiresAt: prep + 10 * minute };
    parties.push({ partyId: 'protect', memberIds: [scout.actor.fetchId()], stats: { warOperation: intercept } });
    scout.hotBackgroundPartyId = 'protect';
    patch(World, 'fetchVisibleUsers', () => Array.from({ length: 20 }, (_, i) => ({ actor: body(60 + i, 9) })));
    Control.tick(d, prep + 1);
    assert(!Control.active(intercept, d, prep + 1), 'outnumbered guards withdraw');
    assert.deepEqual(Control.inspect(7, prep + 1)[0].competitors, [9, 8], 'retain previous competitors');
    console.log('Clan raid scouting, economic priority, rivalry, allied access, preparation and single victory passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    Control.clear();
    for (const restore of replacements.reverse()) restore();
});
