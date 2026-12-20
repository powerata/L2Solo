const assert = require('assert');
require('../src/Global');
const Capacity = require('../src/GameServer/Bot/Population/ClanPartyCapacity');
const objective = { status: 'open', priority: 'required', clanId: 77, clanGoalKey: 'clan:77:gear' };
const now = 1000000;
const ordinary = { partyId: 'ordinary', status: 'hot', leaderId: 1, memberIds: [1, 2], updatedAt: 123, revision: 4, stats: {} };
const members = [1, 2].map(characterId => ({ characterId, phase: 'hot', activity: 'grouped',
    party: { partyId: 'ordinary' }, simulation: {}, stats: {} }));
(async () => {
    const calls = [];
    const deps = {
        parties: { admitted: () => [ordinary] },
        life: { statesForParty: async () => members },
        lifecycle: { finish: async (...args) => { calls.push(args); return { ok: true }; } }
    };
    assert.strictEqual(await Capacity.reclaim({ ...objective, priority: 'preferred' }, deps, now), false);
    for (const protectedParty of [
        { ...ordinary, status: 'const_paused' },
        { ...ordinary, stats: { objective: { sourceKind: 'raid' } } },
        { ...ordinary, stats: { objective } },
        { ...ordinary, stats: { objective: { priority: 'required' } } },
        { ...ordinary, stats: { marketAbsences: { 3: { until: now + 1000 } } } }
    ]) assert.strictEqual(Capacity.elective(protectedParty, now), false);
    for (const override of [{ phase: 'offline' },
        { stats: { pvpEncounter: {} } }, { stats: { clanPartyObjective: objective } }]) {
        assert.strictEqual(Capacity.safeMembers(ordinary, [{ ...members[0], ...override }, members[1]]), false);
    }
    assert.strictEqual(await Capacity.reclaim(objective, deps, now), true);
    assert.deepStrictEqual(calls, [['ordinary', 'clan_priority', ordinary.revision]]);
    deps.lifecycle.finish = async () => ({ ok: false, reason: 'party_roster_changed' });
    assert.strictEqual(await Capacity.reclaim(objective, deps, now), false);
    console.log('Clan capacity protects required, absent, busy and stale parties');
})().catch(error => { console.error(error); process.exitCode = 1; });
