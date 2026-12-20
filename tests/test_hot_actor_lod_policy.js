process.env.BOT_DEVELOPER_DIAGNOSTICS = 'true';
const assert = require('assert');

require('../src/Global');

const Policy = invoke('GameServer/Bot/AI/HotActorLodPolicy');
const BotAI = invoke('GameServer/Bot/BotAI');
const BotSession = invoke('GameServer/Bot/BotSession');
const World = invoke('GameServer/World/World');
const HuntingState = invoke('GameServer/Bot/AI/States/HuntingState');

function actor(id, x, options = {}) {
    return {
        fetchId: () => id,
        fetchIsOnline: () => options.online !== false,
        fetchLocX: () => x,
        fetchLocY: () => 0,
        fetchLocZ: () => 0,
        fetchDestId: () => options.destId || 0,
        state: {
            fetchHits: () => options.hits === true,
            fetchCasts: () => options.casts === true,
            fetchCombats: () => options.combat === true,
            fetchDead: () => options.dead === true
        }
    };
}

function botSession(id = 2001, x = 0, options = {}) {
    return {
        accountId: `bot_${id}`,
        actor: actor(id, x, options),
        aiActive: true,
        ...options.session
    };
}

function playerSession(id = 1001, x = 0, options = {}) {
    return {
        accountId: `player_${id}`,
        actor: actor(id, x, options)
    };
}

const player = playerSession(1001, 0);
for (const distance of [0, 1200, 3500, 6000, 7600, 20000]) {
    const session = botSession(2001, distance);
    const context = Policy.evaluate(session, [player], 100000);
    assert.strictEqual(context.tier, 'full');
    assert.strictEqual(context.playerVisible, distance <= 6000);
    assert.strictEqual(Policy.nextTickDelay(session, context, () => 0), distance <= 1200 ? 1000 : 3000);
}
const ambient = botSession(2002, 0);
const isolated = Policy.evaluate(ambient, [], 100000);
assert.strictEqual(isolated.tier, 'full');
assert.strictEqual(isolated.playerVisible, false);
assert.strictEqual(Policy.nextTickDelay(ambient, isolated), 3000);

const companion = botSession(2003, 9000, { session: { partyCompanion: true, followPlayerSession: player } });
assert.strictEqual(Policy.evaluate(companion, [player], 100000).highRisk, true);

const selected = botSession(2004, 5500);
const selectingPlayer = playerSession(1002, 0, { destId: 2004 });
assert.strictEqual(Policy.evaluate(selected, [selectingPlayer], 1000).tier, 'full', 'a player selecting a visible bot promotes it immediately');
selectingPlayer.actor = actor(1002, 0);
assert.strictEqual(Policy.evaluate(selected, [selectingPlayer], 8999).tier, 'full', 'promotion remains full during the hysteresis hold');
assert.strictEqual(Policy.evaluate(selected, [selectingPlayer], 9001).highRisk, false, 'interaction hold ends');

const fighting = botSession(2005, 5000, { hits: true });
assert.strictEqual(Policy.evaluate(fighting, [player], 1000).tier, 'full', 'visible combat cannot be degraded to far-visible thinking');
const stance = botSession(2008, 5000, { combat: true });
assert.strictEqual(Policy.evaluate(stance, [player], 1000).tier, 'full', 'a visible bot in combat stance thinks at full quality');
assert.strictEqual(Policy.nextTickDelay(stance, Policy.evaluate(stance, [player], 1500), () => 0), 1000, 'visible combat keeps the fast cadence');
stance.actor = actor(2008, 5000);
assert.strictEqual(Policy.evaluate(stance, [player], 2000).highRisk, false, 'combat ends with its stance');
// A hot bot out of every player's view (the activation ring past the client's view, or a spot it travelled to)
// that a mob hits answers it at the fight's cadence: before, it took no decision at all and died standing.
const unseen = botSession(2011, 8000, { combat: true });
const unseenContext = Policy.evaluate(unseen, [player], 1000);
assert.deepStrictEqual([unseenContext.tier, unseenContext.playerVisible], ['full', false],
    'an unseen bot in combat thinks at full quality');
assert.strictEqual(Policy.nextTickDelay(unseen, unseenContext, () => 0), 1000, 'at the fight\'s cadence');
unseen.actor = actor(2011, 8000);
assert.strictEqual(Policy.evaluate(unseen, [player], 2000).highRisk, false, 'the accelerated cadence ends after combat');

const targetingPlayer = botSession(2006, 5500, { session: { currentTargetId: 1001 } });
assert.strictEqual(Policy.evaluate(targetingPlayer, [player], 1000).tier, 'full', 'a bot attacking or chasing a real player is promoted');

const statusBot = botSession(2007, 5000);
const statusContext = Policy.evaluate(statusBot, [player], 1000);
assert.strictEqual(Policy.shouldRefreshStatus(statusBot, statusContext, 1000), true);
statusBot.botStatus = { available: true };
Policy.recordStatusRefresh(statusBot, 2, 1000);
assert.strictEqual(Policy.shouldRefreshStatus(statusBot, statusContext, 3999), false);
assert.strictEqual(Policy.shouldRefreshStatus(statusBot, statusContext, 4000), true);

const scanBot = actor(2010, 0);
const denseCandidates = Array.from({ length: 100 }, (_, index) => actor(4000 + index, 100 - index));
assert.strictEqual(HuntingState.limitTargetCandidates({ hotActorLod: { tier: 'full' } }, scanBot, denseCandidates).length, 96, 'near target selection keeps a high but finite candidate budget');
const claimOwner = botSession(2050, 0, { session: { plan: 'hunting', currentTargetId: 4567 } });
assert.deepStrictEqual([...HuntingState.claimedTargetIds(scanBot.session || {}, [claimOwner])], [4567], 'one pass builds the target claim set without rescanning every bot per NPC');

const population = Array.from({ length: 1000 }, (_, i) => botSession(5000 + i, 1000 + (i % 3) * 4500));
assert(population.every(session => Policy.evaluate(session, [player], 20000).tier === 'full'));

let urgentWakeups = 0;
const originalWakeup = BotAI.wakeup;
try {
    BotAI.wakeup = (session, options) => {
        urgentWakeups += 1;
        assert.strictEqual(session, selected);
        assert.strictEqual(options?.urgent, true);
    };
    assert.strictEqual(BotAI.promoteForPlayerInteraction(selected, 'player_selected', player), true);
    assert.strictEqual(urgentWakeups, 1, 'player interaction must event-wake the bot instead of waiting for a scan');
} finally {
    BotAI.wakeup = originalWakeup;
}

const originalUsers = World.user;
try {
    let playerPackets = 0;
    let botPackets = 0;
    const source = new BotSession('bot_packet_source');
    source.actor = actor(3001, 0);
    const realRecipient = playerSession(1100, 100);
    realRecipient.socket = { write: () => { playerPackets += 1; } };
    const botRecipient = botSession(3100, 100);
    botRecipient.socket = { write: () => { botPackets += 1; } };
    World.user = { sessions: [], revision: 1 };
    for (const recipient of [realRecipient, botRecipient]) {
        recipient.fetchAccountId = () => recipient.accountId;
        recipient.actor.session = recipient;
        World.insertUser(recipient);
    }
    const npcInfo = Buffer.alloc(5);
    npcInfo[0] = 0x16;
    npcInfo.writeInt32LE(987654, 1);
    source.dataSendToOthers(npcInfo, source.actor);
    assert.strictEqual(playerPackets, 1, 'visible real clients still receive authoritative bot packets');
    assert.strictEqual(botPackets, 0, 'server-side bots do not consume pointless packet broadcasts');
    assert.strictEqual(realRecipient.knownNpcIds.has(987654), true, 'real-client known-object tracking remains intact');
} finally {
    World.user = originalUsers;
}

Policy.recordSubsystem('testStage', 3, 1);
const subsystemSnapshot = Policy.snapshot([]).subsystems.testStage;
assert.strictEqual(subsystemSnapshot.count, 1, 'hot subsystem telemetry must retain stage sample counts');
assert.strictEqual(subsystemSnapshot.p95Ms, 3, 'hot subsystem telemetry must expose stage p95 duration');
assert.strictEqual(subsystemSnapshot.items, 1, 'hot subsystem telemetry must retain measured stage work');

console.log('Hot actor LOD policy checks passed');
