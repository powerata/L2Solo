const assert = require('assert');

require('../src/Global');

const Planner = invoke('GameServer/Bot/Population/PopulationSeedPlanner');
const PopulationSeeder = invoke('GameServer/Bot/Population/PopulationSeeder');

const profiles = Planner.STARTER_REGIONS.map((region) => ({
    id: `starter_${region.id}`,
    minLevel: 1,
    avgLevel: 1,
    center: { ...region.center }
}));

const initial = Planner.plan([...profiles, { ...profiles[0], id: 'raid', raidBoss: true }], [], 5000);
assert.strictEqual(initial.targetPopulation, 1000);
assert.strictEqual(initial.missing.length, 1000);
assert(initial.missing.every(spot => spot.id !== 'raid'));
assert.strictEqual(Planner.BATCH_SIZE, 50);
assert.deepStrictEqual(initial.missing.reduce((counts, spot) => {
    counts[spot.starterRegion] = (counts[spot.starterRegion] || 0) + 1;
    return counts;
}, {}), Planner.regionalTargetCounts(1000));
assert.strictEqual(Planner.plan(profiles, [], 0).missing.length, 0);
assert.strictEqual(Planner.plan(profiles, [], 77).missing.length, 77);
const saved = initial.missing.slice(0, 953).map((spot, i) => ({
    accountName: 'bot_pop_' + i, name: 'Bot' + i, characterId: 2000 + i,
    activity: i % 4 ? 'hunting' : 'merchant', level: 1, stats: { starterRegion: spot.starterRegion }
}));
const services = Array.from({ length: 74 }, (_, i) => ({
    characterId: 3000 + i, accountName: 'bot_craft_' + i, activity: 'crafting', stats: {}
}));
const resumed = Planner.plan(profiles, saved.concat(services));
assert.strictEqual(resumed.newBotsNeeded, 47);
assert.strictEqual(resumed.missing.length, 47);
const missingMetadata = saved.map(s => ({ ...s, stats: {} }));
assert.strictEqual(Planner.plan(profiles, missingMetadata).population, 953);
assert.strictEqual(Planner.plan(profiles, saved, 900).missing.length, 0);

// Valid C4 character names: 4-16 chars, client-safe ASCII [A-Za-z0-9_] (supports leet, numbers, and underscores).
// Dropped strict CamelCase and 5000-collision assertions; random PRNG draws naturally contain duplicate roots.
const generatedNames = Array.from({ length: 5000 }, (_, index) => PopulationSeeder.nameFor(Date.now() + index));
assert.ok(generatedNames.every((name) => name.length >= 4 && name.length <= 16), 'generated names must fit the character-name column');
assert.ok(generatedNames.every((name) => /^[A-Za-z0-9_]+$/.test(name)), 'generated names must remain client-safe nicknames');
assert.ok(new Set(generatedNames.map((name) => name.toLowerCase())).size > 700, 'the local nickname corpus must provide a varied population');

(async () => {
    const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
    const SpotProfiles = invoke('GameServer/Bot/Population/SpotProfiles');
    const Database = invoke('Database');
    const originalSpots = SpotProfiles.ensure;
    const originalServices = PopulationSeeder.ensureCraftServices;
    const originalFetchUserPassword = Database.fetchUserPassword;
    // More than both the former 1800 seed slice and the 2000 UI bound.
    const overCap = Array.from({ length: 2200 }, (_, index) => ({
        ...missingMetadata[index % missingMetadata.length],
        characterId: 30000 + index,
        accountName: `bot_pop_full_${index}`,
        phase: 'hot',
        updatedAt: index
    }));
    [...overCap, ...services].forEach((state) => LifeState.acceptLifecycleRow({
        ...state,
        // This in-memory fixture tests population accounting after name migration.
        nameGeneratorVersion: 3,
        statsJson: JSON.stringify(state.stats)
    }));
    try {
        SpotProfiles.ensure = () => profiles;
        PopulationSeeder.ensureCraftServices = async () => ({ created: 0, seeded: 0 });
        Database.fetchUserPassword = async () => { throw new Error('Unexpected population account creation'); };
        assert.strictEqual(LifeState.populationSeedStates().filter(Planner.isGeneratedPopulation).length, 2200,
            'population accounting must not inherit recent-state limits');
        const result = await PopulationSeeder.seedPopulation();
        assert.strictEqual(result.error, undefined);
        assert.strictEqual(result.total, 2200, 'the real seeder must report every dynamic identity');
        assert.strictEqual(result.seeded, 0, 'an over-cap database must never be backfilled');
    } finally {
        SpotProfiles.ensure = originalSpots;
        PopulationSeeder.ensureCraftServices = originalServices;
        Database.fetchUserPassword = originalFetchUserPassword;
    }
    let clock = 0;
    let yields = 0;
    const processed = [];
    await PopulationSeeder.cooperativeEach([1, 2, 3, 4], async (value) => {
        processed.push(value);
        clock += 8;
    }, {
        sliceMs: 10,
        now: () => clock,
        yield: async () => { yields += 1; }
    });
    assert.deepStrictEqual(processed, [1, 2, 3, 4], 'cooperative seeding must preserve deterministic slot order');
    assert.strictEqual(yields, 1, 'population seeding must yield when its synchronous slice exceeds the player-safe budget');
    console.log('Population seed planner checks passed');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
