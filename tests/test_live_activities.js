'use strict';
const assert = require('node:assert/strict');
require('../src/Global');

function huntingBonds() {
    const { sharedHunt } = invoke('GameServer/Bot/Population/BackgroundPartyAffinity');
    const roster = [1, 2, 3].map(id => ({
        session: { actor: { fetchId: () => id }, hotBackgroundPartyId: id === 3 ? 'other' : 'first' }
    }));
    const first = roster[0].session;
    sharedHunt([roster[0]]);
    assert.equal(first.partyHistory, undefined);
    sharedHunt(roster, 100);
    sharedHunt(roster, 200);
    assert.deepEqual(first.partyHistory, { 2: { runs: 1, lastGroupedAt: 100, partyId: 'first' } });
    assert.equal(roster[2].session.partyHistory, undefined);
    first.coldLifeState = { stats: { partyHistory: first.partyHistory } };
    delete first.partyHistory;
    sharedHunt(roster, 300);
    assert.equal(first.partyHistory, undefined, 'restoring the same party does not invent a run');
    for (const { session } of roster) session.hotBackgroundPartyId = 'second';
    sharedHunt(roster, 400);
    assert.equal(first.partyHistory[2].runs, 2);
    assert.equal(first.partyHistory[3].runs, 1);
}

function raidToggles() {
    const { planPreparation } = invoke('GameServer/Bot/CombatAI/core/Preparation');
    const toggle = { id: 256, mp: 0, rule: { operateType: 'toggle' } };
    const kit = { partyPve: new Set(['buff']), skills: { buff: [toggle] }, role: 'fighter', byId: new Map() };
    const members = [1, 2].map(id => ({ id, kit, hp: 100, maxHp: 100, mp: 100, maxMp: 100, effects: [] }));
    const plan = planPreparation({ mode: 'raid', enemies: [] }, members);
    assert.equal(plan.remaining, 0);
    assert.equal(plan.stage, 'ready');
}

function deliveries() {
    const { participant } = invoke('GameServer/Clan/ClanLiveInventory');
    const manager = invoke('GameServer/Bot/BotManager');
    const find = manager.findSessionById;
    let amount = 5, equipped = false;
    const stack = { fetchId: () => 99, fetchSelfId: () => 1419, fetchAmount: () => amount,
        setAmount: value => { amount = value; }, fetchEquipped: () => equipped };
    const bag = { items: [stack], fetchItems() { return this.items; } };
    const session = { actor: { backpack: bag, fetchClanId: () => 41, isDead: () => false,
        fetchPrivateStoreType: () => 0, fetchIsOnline: () => true,
        state: { fetchHits: () => false, fetchCasts: () => false } } };
    try {
        manager.findSessionById = () => session;
        assert.equal(participant(9, 42), null);
        const live = participant(9, 41), item = { id: 99, selfId: 1419 };
        assert(live.canGive(item, 5));
        assert(!live.canGive(item, 6));
        session.activeTrade = true;
        assert(!live.canGive(item, 1));
        session.activeTrade = false;
        equipped = true;
        assert(!live.canGive(item, 1));
        equipped = false;
        live.publish({ selfId: 1419, items: [{ id: 99, amount: 3 }] });
        assert.equal(amount, 3);
        live.publish({ selfId: 1419, items: [] });
        assert.equal(bag.items.length, 0);
        session.actor = null;
        assert(!live.available());
    } finally { manager.findSessionById = find; }
}

async function routes() {
    const defense = invoke('GameServer/Siege/BotDefense');
    const barriers = invoke('GameServer/Siege/Barriers');
    const geo = invoke('GameServer/Geodata/GeodataEngine');
    const pool = invoke('GameServer/Geodata/PathfindingWorkerPool');
    const { canWalkStraight, findPath } = geo, { started, request } = pool, { closedMask } = barriers;
    const tasks = [];
    let mask = 1;
    const siege = { definition: { id: 1 }, active: () => true, participant: () => 'defender',
        state: { battle: { takeover: 1 } }, objects: [] };
    const actor = { fetchLocX: () => 1, fetchLocY: () => 1, fetchLocZ: () => 0 };
    const post = { kind: 'gate', point: { locX: 800, locY: 100, locZ: 0 } };
    const route = () => defense.garrisonRoute(siege, actor, post, true);
    try {
        geo.canWalkStraight = () => false;
        geo.findPath = () => assert.fail('must yield to the pool');
        pool.started = true;
        pool.request = () => new Promise(resolve => tasks.push(resolve));
        barriers.closedMask = () => mask;
        assert.equal(route().kind, 'routing');
        assert.equal(route().kind, 'routing');
        assert.equal(tasks.length, 1);
        mask++;
        assert.equal(route().kind, 'routing');
        tasks[0]([post.point]);
        await Promise.resolve();
        assert.equal(route().kind, 'routing', 'a response for old gates cannot release a defender');
        tasks[1]([post.point]);
        await Promise.resolve();
        assert.equal(route(), post);
        siege.state.battle.takeover++;
        assert.equal(route().kind, 'routing');
        tasks[2](null);
        await Promise.resolve();
        assert.equal(route(), null);
    } finally {
        Object.assign(pool, { started, request });
        Object.assign(geo, { canWalkStraight, findPath });
        barriers.closedMask = closedMask;
    }
}

async function test() {
    huntingBonds();
    raidToggles();
    deliveries();
    await routes();
    console.log('Live hunt, raid preparation, warehouse and siege routes passed');
}
test().catch(error => { console.error(error); process.exitCode = 1; });
