'use strict';
const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
require('../src/Global');
const Data = invoke('GameServer/DataCache'); Data.init({ validate: false });
const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Supply = require('../src/GameServer/Bot/Population/RaidSupplyPolicy');
const Raid = require('../src/GameServer/Clan/ClanRaidPolicy');
const Estimate = require('../src/GameServer/Clan/ClanRaidEstimate');
const Expedition = require('../src/GameServer/Clan/ClanRaidExpedition');
const Roster = require('../src/GameServer/Clan/ClanRaidRoster');
const Casualty = require('../src/GameServer/Bot/Population/RaidCasualtyPolicy');
Supply.useMarket(require('./helpers/crafterShotBoard').crafterShotMarket());
const fixture = require('./fixtures/raid_priority_world.json'), timestamp = Date.now();
const core = fixture.expected.map(id => {
    const row = fixture.members.find(s => s.characterId === id);
    return { ...row, characterId: id, classId: row.stats.classId, clanId: 77, level: id === 2006587 ? 50 : row.level,
        phase: 'hot', activity: 'hunting', partyId: null, party: {}, adena: 100000000,
        stats: { ...row.stats, clanId: 77, money: [100000000,0,0,0], coldCombat: { ...row.captured,
            skills: Combat.skillSnapshotsFromRecords(row.skills.map(([selfId,level]) => ({selfId,level}))) } },
        inventory: Life.inventorySummaryFromItems(row.items) };
});
const spot = invoke('GameServer/RaidBoss/RaidBossSourceCatalog').findById(`raid:${fixture.bossId}`);
const clan = members => ({ id: 77, members });
const normal = Raid.assessment(clan(core), spot, null, { timestamp, desiredMembers: 9 });
assert(normal.ready, JSON.stringify(normal.raidAssessment));
const dd = core.find(member => Raid.raidRole(member) === 'damage');
const helpers = Array.from({ length: 40 }, (_, i) => ({ ...structuredClone(dd), characterId: 8000000+i }));
const limit = normal.raidAssessment.seconds * .85;
const input = { timestamp, desiredMembers: 9, maxFightSeconds: limit };
assert.equal(Raid.assessment(clan(core), spot, null, input).reason, 'raid_fight_too_long');
const expanded = Raid.assessment(clan([...core,...helpers]), spot, null, input);
assert(expanded.ready, JSON.stringify(expanded.raidAssessment));
assert.equal(expanded.eligible.length, 40, 'one expedition is bounded by the largest C4 clan');
assert.equal(expanded.coreMemberIds.length, 9);
assert(expanded.raidAssessment.seconds < normal.raidAssessment.seconds);
assert.equal(expanded.raidAssessment.defense.tankId, normal.raidAssessment.defense.tankId);
const buffer = core.find(member => Raid.raidRole(member) === 'buffer');
const spareBuffers = Array.from({ length: 3 }, (_, i) => ({ ...structuredClone(buffer), characterId: 8100000 + i }));
const supported = Raid.assessment(clan([...core, ...helpers.slice(0,28), ...spareBuffers]), spot, null, input);
assert.equal(supported.eligible.length, 40);
const supportedGroups = Expedition.groups({ memberIds: supported.eligible.map(s => s.characterId), coreMemberIds: supported.coreMemberIds });
for (const group of supportedGroups.slice(1,4)) assert.equal(group.filter(id => spareBuffers.some(s => s.characterId === id)).length, 1,
    'available support is distributed between helper parties instead of piling into the final group');
const purchased = expanded.eligible.map(state => {
    const next = structuredClone(state);
    next.adena = 0; next.stats.money = [0,0,0,0];
    const plan = expanded.raidAssessment.shotPlans.find(plan => plan.id === next.characterId);
    if (plan) next.inventory[plan.selfId] = { selfId: plan.selfId, amount: plan.required, stackable: true };
    return next;
});
const physical = Estimate.estimate(purchased, spot, new Map(), { timestamp, clanId: 77,
    coreMemberIds: expanded.coreMemberIds, unchargedHelperIds: expanded.unchargedHelperIds, fundSupplies: false, maxFightSeconds: limit });
assert(physical.assessment.ready, JSON.stringify(physical.assessment.reasons));
assert.equal(physical.assessment.grossDps, expanded.raidAssessment.grossDps,
    'spending the wallet on the planned stock cannot downgrade charged helpers at physical opening');
const marker = { clanId: 77, ownerSection: 'goal', goalKey: 'raid:test', generation: 'test',
    sourceId: spot.id, npcId: spot.raidBossTemplateId, raidInstanceId: 'instance',
    memberIds: expanded.eligible.map(s => s.characterId), coreMemberIds: expanded.coreMemberIds, minPartySize: 40, maxPartySize: 40 };
assert(Roster.valid(marker));
assert.deepEqual(Expedition.groups(marker).map(group => group.length), [9, 9, 9, 9, 4]);
assert(!Roster.valid({ ...marker, memberIds: [...marker.memberIds, 9000000], minPartySize: 41, maxPartySize: 41 }));
assert(Roster.valid({ ...marker, unchargedHelperIds: marker.memberIds.filter(id => !marker.coreMemberIds.includes(id)) }));
assert(!Roster.valid({ ...marker, coreMemberIds: marker.coreMemberIds.slice(1) }));
assert(!Roster.same(marker, { ...marker, coreMemberIds: [...marker.coreMemberIds.slice(1),helpers[0].characterId] }));
const regrouped = structuredClone(marker);
[regrouped.memberIds[9], regrouped.memberIds[18]] = [regrouped.memberIds[18], regrouped.memberIds[9]];
assert(!Roster.same(marker, regrouped), 'the same participants assigned to different parties require a new admission');
const helper = expanded.eligible.find(member => !marker.coreMemberIds.includes(member.characterId));
const owned = expanded.eligible.map(s => ({ ...s, stats: { ...s.stats, clanPartyObjective: { fullRoster: marker } } }));
assert.equal(Expedition.partyMembers(owned, marker, helper).length, 9);
assert.equal(Expedition.partyMembers(owned, marker, core[0]).length, 9);
assert(Expedition.partyMembers(owned, marker, helper).every(s => !marker.coreMemberIds.includes(s.characterId)));
for (const group of Expedition.groups(marker)) for (const id of group) {
    assert.deepEqual(Expedition.partyMembers(owned, marker, id).map(s => s.characterId), group,
        'support never crosses a helper party boundary, including the final four');
}
const retained = Raid.assessment(clan([...core, ...helpers].reverse()), spot, { assignedMemberIds: marker.memberIds },
    { ...input, coreMemberIds: marker.coreMemberIds, preferredMemberIds: marker.memberIds });
assert.deepEqual(retained.eligible.filter(s => !marker.coreMemberIds.includes(s.characterId)).map(s => s.characterId),
    marker.memberIds.filter(id => !marker.coreMemberIds.includes(id)), 'revalidation preserves helper party membership');
const Forecast = require('../src/GameServer/Bot/Population/RaidCombatAssessment');
const preparedGroups = Expedition.groups(marker).map(ids => Forecast.prepared(owned.filter(s => ids.includes(s.characterId)), timestamp));
assert(preparedGroups.every(group => group.ready));
assert.equal(preparedGroups.flatMap(group => group.states).length, 40);
const helperHealer = { ...owned.find(s => s.characterId === helper.characterId), classId: 16,
    stats: { ...owned.find(s => s.characterId === helper.characterId).stats, classId: 16 } };
assert.equal(Casualty.disposition(helperHealer, { previousDamageCasualties: 50 }), 'continue');
assert.equal(Casualty.disposition(owned.find(s => Raid.raidRole(s) === 'tank')), 'fail_critical_role');
const poor = helpers.slice(0,2).map(s => ({ ...s, adena: 0, inventory: {}, stats: { ...s.stats, money: [0,0,0,0] } }));
const poorEstimate = Estimate.estimate([...core,...poor], spot, new Map(), { timestamp, clanId: 77, coreMemberIds: core.map(s => s.characterId) });
assert(poorEstimate.assessment.ready, JSON.stringify(poorEstimate.assessment.reasons));
assert(!poorEstimate.assessment.reasons.includes('raid_equipment'), 'helper armor is optional');
assert(!poorEstimate.assessment.reasons.includes('raid_consumables_funds'), 'uncharged helper attacks need no purchase authority');
assert(!poorEstimate.assessment.shotPlans?.some(plan => poor.some(s => s.characterId === plan.id)));
const tooHigh = helpers.map(s => ({ ...s, level: spot.avgLevel+9 }));
assert.equal(Raid.assessment(clan([...core,...tooHigh]), spot, null, input).reason, 'raid_fight_too_long');
const foreign = helpers.map(s => ({ ...s, clanId: 88 }));
assert.equal(Raid.assessment(clan([...core,...foreign]), spot, null, input).reason, 'raid_fight_too_long');
const RaidCombat = require('../src/GameServer/Bot/AI/PartyRaidCombat');
const mainTank = { actor: { fetchId: () => core.find(s => Raid.raidRole(s) === 'tank').characterId, fetchClassId: () => 4 } };
const helperTank = { actor: { fetchId: () => helper.characterId, fetchClassId: () => 4 } };
assert.equal(RaidCombat.mainRaidTank([helperTank,mainTank], { leaderId: helper.characterId, stats: { objective: { fullRoster: marker } } }), mainTank);
const lifecycle = require('node:child_process').spawnSync(process.execPath, ['--require', require.resolve('./helpers/databaseIsolation'),
    require.resolve('./test_clan_full_raid_roster'), '--helpers'], { stdio: 'inherit', env: process.env });
assert.equal(lifecycle.status, 0, 'the expanded native roster passes atomic live opening and single reward regressions');
const forming = require('node:child_process').spawnSync(process.execPath, ['--require', require.resolve('./helpers/databaseIsolation'),
    require.resolve('./test_clan_full_raid_roster'), '--forms'], { stdio: 'inherit', env: process.env });
assert.equal(forming.status, 0, 'an expedition of forty far members forms through the worker');
console.log('PASS clan helper selection, party scope, ordinary attacks, recovery, main tank and expanded native lifecycle');
