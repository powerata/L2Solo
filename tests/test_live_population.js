'use strict';
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
require('../src/Global');

const Format = require('../src/WorldFormat');
const BotSession = invoke('GameServer/Bot/BotSession');
const manager = invoke('GameServer/Bot/BotManager');
const population = name => invoke('GameServer/Bot/Population/' + name);
const config = population('PopulationConfig');
const loader = population('PopulationLoader');
const planner = population('PopulationSeedPlanner');
const seed = population('PopulationSeeder');
const life = population('BotLifeState');
const parties = population('BackgroundPartyState');
const activation = population('HotActivation');

function format() {
    const db = new DatabaseSync(':memory:');
    try {
        Format.check(db);
        db.exec("CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE bot_life_state (characterId INTEGER)");
        Format.check(db);
        db.exec('ALTER TABLE bot_life_state ADD COLUMN nextResolveAt INTEGER');
        assert.throws(() => Format.check(db), /new world/, 'an empty legacy table is still incompatible');
        db.exec('INSERT INTO bot_life_state(characterId) VALUES (7)');
        assert.throws(() => Format.check(db), /new world/);
        assert.equal(db.prepare('SELECT characterId FROM bot_life_state').get().characterId, 7);
        Format.stamp(db);
        Format.check(db);
        db.exec("UPDATE world_meta SET value='other'");
        assert.throws(() => Format.check(db), /new world/);
    } finally { db.close(); }
}

function followers() {
    const first = {}, second = {};
    const companion = new BotSession('bot_pop_companion');
    companion.actor = {};
    manager.sessions = [companion];
    companion.followPlayerSession = first;
    assert.deepEqual(manager.companionsFor(first), []);
    companion.partyCompanion = true;
    assert.deepEqual(manager.companionsFor(first), [companion]);
    companion.followPlayerSession = second;
    assert.deepEqual(manager.companionsFor(first), []);
    assert.deepEqual(manager.companionsFor(second), [companion]);
    companion.followPlayerSession = null;
    assert.deepEqual(manager.companionsFor(second), []);
    let dead = false;
    companion.actor = { state: { fetchDead: () => dead } };
    const taken = (id, self = {}, eligible = () => true) => BotSession.claimedByOther(id, self, eligible);
    companion.currentTargetId = 12;
    assert(taken(12));
    assert(!taken(12, companion));
    assert(!taken(12, {}, () => false));
    dead = true;
    assert(!taken(12));
    dead = false;
    companion.currentTargetId = 21;
    assert(!taken(12));
    assert(taken(21));
    companion.currentTargetId = undefined;
    assert(!taken(21));
    manager.sessions = [];
}

const turn = () => new Promise(resolve => setImmediate(resolve));
async function boot() {
    const rows = new Map(), calls = new Map(), batches = [];
    let pending = 0, peak = 0;
    function add(id) {
        rows.set(id, { characterId: id, accountName: 'bot_pop_' + id, phase: 'hot' });
    }
    for (let id = 1; id <= 17; id++) add(id);
    parties.init = async () => true;
    life.populationSeedStates = () => [...rows.values()];
    life.cachedState = id => rows.get(id);
    seed.ensureCraftServices = async () => {};
    seed.seedPopulation = async () => {
        const size = Math.min(config.maxPlayingPopulation - rows.size, planner.BATCH_SIZE);
        batches.push(size);
        for (let i = 0; i < size; i++) add(rows.size + 1);
        return { total: rows.size, seeded: size };
    };
    activation.activate = async (state, reason) => {
        assert.equal(reason, 'population_start');
        const id = state.characterId;
        calls.set(id, (calls.get(id) || 0) + 1);
        peak = Math.max(peak, ++pending);
        await turn();
        pending--;
        if (id === 3 && calls.get(id) === 1) return { ok: false, reason: 'transient placement' };
        const session = { actor: { fetchId: () => id } };
        manager.sessions.push(session);
        return { ok: true, session };
    };
    const load = async () => {
        const job = loader.start(Promise.resolve(true));
        for (let i = 0; i < 1000 && !job.ready; i++) await turn();
        assert.equal(job.ready, true);
        await job.stop();
    };
    config.maxPlayingPopulation = 124;
    await load();
    assert.deepEqual(batches, [50, 50, 7]);
    assert.equal(peak, 8);
    assert.equal(calls.get(3), 2);
    assert.equal(new Set(manager.sessions.map(s => s.actor.fetchId())).size, 124);
    manager.sessions = [];
    config.maxPlayingPopulation = 10;
    await load();
    assert.equal(manager.sessions.length, 124, 'lowering the target preserves characters');
    assert.equal(rows.size, 124);
    manager.sessions = [];
    const early = loader.start(Promise.resolve(true));
    await turn();
    await early.stop();
    assert.equal(pending, 0);
    const count = manager.sessions.length;
    await turn();
    assert.equal(count, manager.sessions.length);
    assert(count <= 8);
}

format();
followers();
boot().then(() => console.log('Live population checks passed')).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
