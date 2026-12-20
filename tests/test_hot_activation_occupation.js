'use strict';
const assert = require('node:assert/strict');
require('../src/Global');

const Activation = invoke('GameServer/Bot/Population/HotActivation');
const Placement = invoke('GameServer/Bot/Population/ActivationPlacement');
const Manager = invoke('GameServer/Bot/BotManager');
const Spots = invoke('GameServer/Bot/AI/SpotService');
const World = invoke('GameServer/World/World');
const { STARTER_REGIONS } = invoke('GameServer/Bot/Population/PopulationSeedPlanner');

async function run() {
    const saved = [Placement.resolve, Manager.loadAndSpawnBot, World.registeredActorById, Spots.findById, Spots.ensureIndexed];
    const start = STARTER_REGIONS[0];
    const loc = { locX: 100, locY: 210, locZ: 5 };
    const state = { characterId: 71, accountName: 'bot_pop_71', name: 'Fighter', phase: 'hot',
        spotId: 'original', loc, activity: 'resting', timing: { lastHotAt: 1000 },
        vitals: { hp: 123, mp: 78 }, stats: { starterRegion: start.id, equipmentPlan: { status: 'active' } } };
    const entered = [];
    let registered;
    try {
        World.registeredActorById = () => registered;
        Manager.loadAndSpawnBot = async (account, data) => {
            entered.push(data);
            registered = { session: { accountId: account, actor: { fetchId: () => 71 } } };
            return registered.session;
        };
        const activate = (s = state, anchors) => Activation.activate(s, 'population_start', { anchors });
        Placement.resolve = value => value.loc === loc && value.spotId === null ? { loc } : null;
        assert.equal((await Activation.activate(state, 'invite')).reason, 'bot_starting');
        const first = activate();
        assert.equal(Activation.holdForPlayerInvite([71]), null);
        const duplicate = activate();
        const [one, two] = await Promise.all([first, duplicate]);
        assert.equal(one.session, two.session);
        assert.equal((await activate()).count, 0);
        assert.equal(entered.length, 1);
        assert.equal(entered[0].plan, 'resting');
        assert.equal(entered[0].spawnReady, false);
        assert.equal(entered[0].coldLifeState, state);
        assert.equal(entered[0].locX, loc.locX);

        registered = null;
        const nearby = { ...loc, locX: loc.locX + 32 };
        Placement.resolve = value => value.loc?.locX === nearby.locX ? { loc: nearby } : null;
        assert((await activate()).ok);
        assert.equal(entered.at(-1).locX, nearby.locX, 'a wall at the save point does not force a return to town');

        registered = null;
        Spots.findById = () => null;
        Spots.ensureIndexed = () => [];
        Placement.resolve = () => null;
        assert.equal((await activate()).reason, 'no_safe_activation_placement');
        assert.equal(Activation.pending.size, 0);
        const same = { ...loc, locY: 700 }, region = { ...loc, locY: 810 };
        const anchors = { spots: new Map([['original', same]]), regions: new Map([[start.id, region]]) };
        Placement.resolve = value => [same, region].includes(value.loc) ? { loc: value.loc } : null;
        assert((await activate(state, anchors)).ok);
        assert.equal(entered.at(-1).locY, same.locY);
        registered = null;
        anchors.spots.clear();
        assert((await activate(state, anchors)).ok);
        assert.equal(entered.at(-1).locY, region.locY);

        registered = null;
        Spots.ensureIndexed = () => [{ id: 'regional', center: start.center, minLevel: 1 }];
        Placement.resolve = value => value.spotId === 'regional' ? { loc: value.loc } : null;
        assert((await activate()).ok);
        assert.equal(entered.at(-1).locX, start.center.locX);
        assert.deepEqual(state.loc, loc);
    } finally {
        [Placement.resolve, Manager.loadAndSpawnBot, World.registeredActorById, Spots.findById, Spots.ensureIndexed] = saved;
    }
}

run().then(() => console.log('Live restore, duplicate containment, placement fallback and retry passed'))
    .catch(error => { console.error(error); process.exitCode = 1; });
