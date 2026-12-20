const assert = require('node:assert/strict');
require('../src/Global');
const Data = invoke('GameServer/DataCache');
const Lifecycle = require('../src/GameServer/Bot/Population/BackgroundPartyLifecycle');
const Boundary = require('../src/GameServer/Bot/Population/RaidSoloBoundary');
const Hot = invoke('GameServer/Bot/Population/HotPartyLifecycle');
const Control = require('../src/GameServer/Clan/ClanRaidControl');
const { OpportunisticRaidDirector } = require('../src/GameServer/Bot/Population/OpportunisticRaidDirector');
Data.init();
const at = Date.now();
const objective = { sourceKind: 'raid', raidBossTemplateId: 10484, npcId: 10484 };
const spot = invoke('GameServer/RaidBoss/RaidBossSourceCatalog').findById('raid:10484');
const state = { characterId: 1, name: 'Completion', phase: 'hot', activity: 'grouped', level: 50,
    spotId: spot.id, loc: { ...spot.center }, exp: 10000, sp: 10, adena: 100,
    inventory: {}, party: { partyId: 'raid-test', leaderId: 1 },
    vitals: { hp: 5000, maxHp: 5000, mp: 1000, maxMp: 1000 },
    timing: { nextResolveAt: at }, stats: { classId: 0, clanPartyObjective: objective,
        equipmentPlan: { status: 'active', next: { ...objective, spotId: spot.id } },
        pveEncounter: { mob: { selfId: 10484 }, hp: 1 }, clanGoalKey: 'keep-clan-goal' } };
const original = structuredClone(state);
for (const reason of ['raid_defeated', 'raid_unavailable', 'raid_failed', 'party_session_rotation', 'party_break']) {
    const released = Lifecycle.releaseMember(state, at, reason, objective);
    assert.equal(released.party.partyId, null);
    assert.equal(released.spotId, null);
    assert.equal(released.activity, 'hunting');
    assert.equal(released.stats.clanPartyObjective, null);
    assert.equal(released.stats.equipmentPlan, null);
    assert.equal(released.stats.pveEncounter, null);
    assert.equal(released.stats.clanGoalKey, 'keep-clan-goal');
    assert.equal(released.exp, state.exp);
    assert.deepEqual(released.inventory, state.inventory);
    assert.deepEqual(released.loc, state.loc, 'release must not teleport the bot');
    assert(released.timing.nextResolveAt > at);
}
assert.deepEqual(state, original, 'release must not mutate the leased base snapshot');
for (const activity of ['dead', 'resting', 'shopping', 'crafting']) {
    assert.equal(Lifecycle.releaseMember({ ...state, activity }, at, 'raid_defeated', objective).activity, activity);
}
const normal = { ...state, spotId: 'field', stats: { equipmentPlan: { next: { sourceKind: 'drop' } },
    clanPartyObjective: { sourceKind: 'drop' } } };
assert.deepEqual(Lifecycle.releaseMember(normal, at, 'party_break').stats.equipmentPlan, normal.stats.equipmentPlan);

{
    const solo = { ...state, party: { partyId: null } };
    for (const input of [
        { state: solo, spot, targetNpcId: 671 }, // observed ordinary goal target + stale raid spot
        { state: { ...solo, spotId: null, stats: {} }, spot: { ...spot, raidBoss: false } },
        { state: { ...solo, spotId: 'field', stats: {} }, spot: { id: 'field' }, targetNpcId: 10484 },
        { state: { ...solo, spotId: 'field', stats: { pveEncounter: state.stats.pveEncounter } }, spot: { id: 'field' } },
        { state: solo, spot: { id: 'field' } },
        { state: solo, spot: null }
    ]) {
        assert(Boundary.blocked(input.state, input.spot, input.targetNpcId));
        const cleared = Boundary.clear(input.state);
        assert.equal(cleared.stats.pveEncounter, null);
        assert.equal(cleared.exp, solo.exp);
        assert.deepEqual(cleared.inventory, solo.inventory);
    }
    assert(!Boundary.blocked({ ...solo, stats: {}, spotId: 'field' }, { id: 'field' }, 671));
}

async function run() {
    const Index = invoke('GameServer/World/RaidEntityIndex');
    const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
    const Safety = invoke('GameServer/Bot/AI/BotRaidSafety');
    const originalBoss = Index.bossByTemplateId, find = Parties.find;
    const killer = { hotBackgroundPartyId: 'raid-test', actor: { fetchId: () => 1 } };
    const boss = { raidInstanceId: 'old-spawn', fetchSelfId: () => 10484, fetchId: () => 77,
        fetchIsRaidBoss: () => true, fetchHp: () => 0, fetchMaxHp: () => 500000, isDead: () => true };
    const party = { status: 'hot', partyId: 'raid-test', memberIds: [1], startedAt: at, revision: 1,
        stats: { objective: { ...objective, raidInstanceId: 'old-spawn', opportunisticRaid: true } } };
    let current = null, ready = false;
    const active = [party, { ...party, partyId: 'other', stats: { objective: { ...objective,
        fullRoster: { raidInstanceId: 'old-spawn' } } } }];
    const finished = [];
    const director = new OpportunisticRaidDirector({
        parties: { admitted: () => [...active] }, sessions: () => [],
        bossFor: () => current, defeated: () => null, canFinish: () => ready,
        hot: { finish(id, reason, rev) {
            assert.equal(rev, 1);
            finished.push([id, reason]);
            active.splice(active.findIndex(p => p.partyId === id), 1);
        } }
    });
    director.active = true;
    try {
        Index.bossByTemplateId = () => current;
        Parties.find = id => active.find(p => p.partyId === id);
        assert.equal(Hot.snapshotForConstPause(party).stats.raidEncounter.status, 'unavailable',
            'a missing NPC alone does not prove a kill');
        await invoke('GameServer/Bot/AI/BotRaidMemory').recordHotVictory(boss, killer, [], at + 1);
        const ended = Hot.snapshotForConstPause(party);
        assert.equal(ended.stats.raidEncounter.status, 'defeated');
        assert.equal(ended.stats.raidEncounter.winnerPartyId, party.partyId);
        assert.equal(ended.stats.raidEncounter.raidInstanceId, 'old-spawn');
        assert.equal(Control.winnerPartyId(10484, at, 'new-spawn'), null);
        assert.equal(Control.winnerPartyId(10484, at + 2), null);
        await director.maintain(at + 2);
        assert.deepEqual(finished, [], 'wait for native looting and combat to finish');
        current = { ...boss, raidInstanceId: 'new-spawn', fetchHp: () => 500000, isDead: () => false,
            setHp() { throw Error('a stale raid cannot touch a new spawn'); },
            abortCombatState() { throw Error('a stale raid cannot pause a new spawn'); } };
        assert(!Safety.canEngageBotClanRaid(killer, current));
        assert(!Safety.canEngageBotClanRaid({ hotBackgroundPartyId: 'other' }, current));
        assert.deepEqual(Hot.snapshotForConstPause(ended).stats.raidEncounter, ended.stats.raidEncounter);
        ready = true;
        await director.maintain(at + 3);
        await director.maintain(at + 4);
        assert.deepEqual(finished, [['raid-test', 'raid_defeated'], ['other', 'raid_defeated']]);
        assert.equal(current.fetchHp(), 500000);
        assert.deepEqual(state, original);
    } finally { Index.bossByTemplateId = originalBoss; Parties.find = find; Control.clear(); }
    console.log('Raid completion: solo boundary, clean detachment, terminal live victory and respawn isolation passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
