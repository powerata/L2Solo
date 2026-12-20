const assert = require('assert');

require('./helpers/databaseIsolation');
require('../src/Global');

const World = invoke('GameServer/World/World');

// Native ActorModel/World publication follows test_n62_visibility_index.
// This isolated fixture creates no database rows, cold claims or World timers.
const ActorModel = invoke('GameServer/Model/Actor');
const publishedSessions = new Set();
let fixtureWorld;
function clearPublishedSessions() {
    // Disconnect the whole old scene before removing its registrations: no
    // still-connected peer should receive an unrelated clan UI update here.
    for (const session of publishedSessions) session.actor.setIsOnline(false);
    for (const session of publishedSessions) World.removeUser(session);
    publishedSessions.clear();
}
function publishSessions(sessions) {
    clearPublishedSessions();
    if (!fixtureWorld) {
        fixtureWorld = { sessions: [], revision: 0 };
        World.user = fixtureWorld;
    }
    for (const session of sessions) {
        session.actor.session = session;
        World.insertUser(session);
        session.actor.setIsOnline(true);
        publishedSessions.add(session);
    }
}
const BotManager = invoke('GameServer/Bot/BotManager');
const previousMaxPlayingPopulation = process.env.BOT_POPULATION_MAX_PLAYING;
process.env.BOT_POPULATION_MAX_PLAYING = '1700.75';
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
if (previousMaxPlayingPopulation === undefined) delete process.env.BOT_POPULATION_MAX_PLAYING;
else process.env.BOT_POPULATION_MAX_PLAYING = previousMaxPlayingPopulation;
const PopulationService = invoke('GameServer/Bot/Population/PopulationService');
const PopulationStatus = invoke('GameServer/Bot/Population/PopulationStatus');

assert.strictEqual(Config.maxPlayingPopulation, 1000, 'population cap must be normalized to a whole character count');

function actor(id, x, level = 10, karma = 0) {
    // Preserve the original IDs/coordinates/levels/karma and online hot
    // facades, including BotManager-only service rows outside this World scene.
    return new ActorModel({ id, name: `Actor${id}`, username: `Actor${id}`, title: '',
        locX: x, locY: 0, locZ: 0, level, karma, classId: 0, clanId: 0,
        hp: 100, maxHp: 100, isOnline: true });
}

function session(accountId, value, options = {}) {
    return {
        accountId,
        fetchAccountId() { return this.accountId; },
        socket: { write() {}, destroy() {} }, dataSendToMe() {}, dataSendToOthers() {},
        actor: value,
        plan: options.plan || 'hunting',
        populationHotAt: options.populationHotAt,
        coldMarketState: options.coldMarketState,
        coldCraftState: options.coldCraftState
    };
}

const originalUsers = World.user;
const originalSessions = BotManager.sessions;
const originalLifecycleFlags = {
    resolving: PopulationService.resolving,
    partyFormationRunning: PopulationService.partyFormationRunning,
    partyFormationPending: PopulationService.partyFormationPending
};

async function run() {
    const playerSession = session('player_policy', actor(1, 0));
    const nearBotA = session('bot_near_a', actor(2, 1000), { populationHotAt: Date.now() - 300000 });
    const nearBotB = session('bot_near_b', actor(3, 2000), { populationHotAt: Date.now() - 300000 });
    const farBot = session('bot_far', actor(4, 14000), { populationHotAt: Date.now() - 300000 });
    const farCraftBot = session('bot_far_craft', actor(7, 17000), {
        plan: 'merchant',
        coldCraftState: { stats: { craftShop: {} } },
        populationHotAt: Date.now() - 300000
    });
    const farPk = session('bot_far_pk', actor(6, 16000, 10, 720), { plan: 'pk_hunting', populationHotAt: Date.now() - 300000 });
    const ordinaryPk = session('bot_ordinary_pk', actor(8, 18000, 27, 45), { populationHotAt: Date.now() - 300000 });
    const youngFarBot = session('bot_young_far', actor(5, 15000), { populationHotAt: Date.now() - 1000 });

    BotManager.sessions = [nearBotA, nearBotB, farBot, farCraftBot, farPk, ordinaryPk, youngFarBot];
    const populationCounts = PopulationStatus.counts();
    assert.strictEqual(populationCounts.hot, 7, 'raw hot telemetry must retain every materialized bot session');
    assert.strictEqual(populationCounts.merchants, 1, 'merchant telemetry must retain materialized service sessions');
    assert.strictEqual(populationCounts.active, 6, 'field-active telemetry must exclude merchant services');
    assert.strictEqual(populationCounts.services, 1, 'observer service telemetry must expose merchants separately');

    let stoppedReplenish = 0;
    let filledVitals = 0;
    publishSessions([playerSession, ...BotManager.sessions]);
    assert.deepStrictEqual(PopulationService.realPlayerSessions(), [playerSession]);
    assert.deepStrictEqual(PopulationService.realPlayerSessionsNear({ locX: 0, locY: 0, locZ: 0 }, 2000), [playerSession]);
    assert.equal(PopulationService.activateNearPlayers, undefined);
    assert.equal(PopulationService.cooldownEligibleHot, undefined);
    assert.equal(PopulationService.requestPhaseScan, undefined);
    World.removeUser(playerSession);
    assert.equal(PopulationService.realPlayerSessions().length, 0);
    assert.strictEqual(PopulationStatus.counts().hot, 7, 'leaving the area must keep all bots in the world');
    const readyActor = {
        automation: { stopReplenish() { stoppedReplenish++; } },
        fillupVitals() { filledVitals++; },
        state: {
            seated: true,
            setSeated(value) { this.seated = value; }
        }
    };
    assert.strictEqual(BotManager.finalizeReadyActivation({ actor: readyActor }, { readyOnActivation: true }), true);
    assert.strictEqual(stoppedReplenish, 1, 'ready activation must stop the provisional regeneration timer');
    assert.strictEqual(filledVitals, 1, 'ready activation must refill against the final enterWorld stat caps');
    assert.strictEqual(readyActor.state.seated, false, 'ready activation must be standing before its visible CharInfo');

    PopulationService.resolving = true;
    assert.deepStrictEqual(await PopulationService.formBackgroundParties(), [], 'party formation must not overlap a running job');
    PopulationService.resolving = false;
    PopulationService.partyFormationRunning = true;
    assert.deepStrictEqual(await PopulationService.formBackgroundParties(), []);
}

run()
    .then(() => console.log('Bot population policy checks passed'))
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => {
        clearPublishedSessions();
        World.user = originalUsers;
        BotManager.sessions = originalSessions;
        Object.assign(PopulationService, originalLifecycleFlags);
    });
