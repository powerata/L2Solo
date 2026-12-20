const assert = require('node:assert/strict');
require('../src/Global');
const Heal = invoke('GameServer/Bot/CombatAI/core/Healing');
const Scope = invoke('GameServer/RaidBoss/RaidEncounterScope');
const Index = invoke('GameServer/World/RaidEntityIndex');
const Gear = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const Live = invoke('GameServer/Bot/CombatAI/LiveCombat');
const Skill = invoke('GameServer/Model/Skill');
const Effects = invoke('GameServer/Effects/EffectStore');
const Ticker = invoke('GameServer/Effects/EffectTicker');
const skill = (selfId, level = 1, props = {}) => new Skill({ selfId, level, passive: false, mp: 20, distance: 600, ...props });
function actor(id, classId, hp = 1000) {
    const a = { hp, mp: 1000, x: 0, effects: {}, skills: [], fetchId: () => id, fetchClassId: () => classId,
        fetchClanId: () => 7, fetchHp: () => a.hp, fetchMaxHp: () => 1000, setHp: v => { a.hp = v; },
        fetchMp: () => a.mp, fetchMaxMp: () => 1000, fetchLocX: () => a.x, fetchLocY: () => 0,
        fetchLevel: () => 50, state: { fetchDead: () => a.hp <= 0, fetchCasts: () => a.casting, fetchHits: () => a.hitting },
        skillset: { get skills() { return a.skills; }, fetchSkill: id => a.skills.find(s => s.fetchSelfId() === id) } };
    return a;
}
const enemy = { ...actor(90), fetchSelfId: () => 10484, fetchMostHated: () => null, fetchDestId: () => 2 };
function command(self, members, mode = 'raid') {
    const session = { actor: self };
    return Live.plan(session, { owner: session, mode, target: enemy, tank: members[0],
        members: [session, ...members.map(actor => ({ actor, botSession: true }))],
        raidPlan: mode === 'raid' ? { boss: enemy, minions: [] } : undefined }).command;
}
function land(actor, cast) {
    const s = cast.fetchSemantic();
    return Effects.apply(actor, { id: cast.fetchSelfId(), key: s.effect, type: 'buff', level: cast.fetchLevel(),
        stackFamily: s.stackFamily, stackOrder: s.stackOrder, hot: s.hot && { ...s.hot }, expiresAt: Date.now() + 15000 });
}

for (const [classId, id] of [[52, 1229], [51, 1256]]) {
    const orc = actor(1, classId), tank = actor(2, 33, 200);
    orc.skills = [skill(id)];
    const cast = command(orc, [tank]);
    assert.equal(cast.skillId, id);
    assert(cast.recipients.includes(tank.fetchId()), 'a critical tank receives the native periodic heal');
    land(tank, orc.skills[0]);
    assert.notEqual(command(orc, [tank]).ability, 'heal', 'no redundant HoT of the same rank');
    if (classId === 51) {
        tank.effects = {}; tank.fetchClanId = () => 8;
        assert.notEqual(command(orc, [tank]).ability, 'heal', 'Heart cannot heal another clan');
    }
}

// Advance real EffectTicker callbacks one second at a time. EffectStore owns
// stack replacement, including cancellation of the previous periodic action.
{
    const schedule = global.setInterval, clear = global.clearInterval;
    const timers = new Set();
    global.setInterval = (fn, delay) => { assert.equal(delay, 1000); timers.add(fn); return fn; };
    global.clearInterval = fn => timers.delete(fn);
    const tick = () => { for (const fn of timers) fn(); };
    try {
        const orc = actor(1, 51), tank = actor(2, 33, 650);
        const chant = skill(1229, 4, { mp: 103, hitTime: 7000 });
        const heart = skill(1256, 3, { mp: 164, hitTime: 2500 });
        orc.skills = [chant, heart];
        assert.equal(command(orc, [tank]).skillId, 1229, 'the smaller wound gets the economical heal');
        assert(Ticker.applyHot(null, null, tank, land(tank, chant)));
        assert.equal(tank.hp, 650, 'no instant heal');
        tick(); assert.equal(tank.hp, 673);
        tank.hp = 300;
        assert.equal(command(orc, [tank]).skillId, 1256);
        assert(Ticker.applyHot(null, null, tank, land(tank, heart)));
        assert.equal(timers.size, 1, 'Heart replaces Chant and cancels its remaining ticks');
        assert.equal(land(tank, chant), null, 'a weaker party HoT cannot displace an active stronger Heart');
        tick(); assert.equal(tank.hp, 339);
        const visitor = actor(3, 9, 500);
        visitor.fetchClanId = () => 8;
        const wide = command(orc, [tank, visitor]);
        assert.equal(wide.skillId, 1229);
        assert(wide.recipients.includes(3));
        for (let i = 1; i < 15; i++) tick();
        assert.equal(timers.size, 0);
        tank.effects.heart_of_paagrio.expiresAt = Date.now() - 1;
        tank.hp = 650;
        assert.equal(command(orc, [tank]).skillId, 1229);
        assert(Ticker.applyHot(null, null, tank, land(tank, chant)));
        tick(); assert.equal(tank.hp, 673, 'an expired Heart cannot block a new Chant');
        tank.hp = 0;
        tick(); assert.equal(tank.hp, 0, 'periodic healing cannot resurrect');
        assert.equal(timers.size, 0);
    } finally { global.setInterval = schedule; global.clearInterval = clear; }
}

const tank = actor(2, 33), singer = actor(20, 21);
singer.skills = [skill(264)];
singer.hitting = true;
assert.equal(command(singer, [tank]).reason, 'committed', 'never double-dispatch a native attack');
singer.hitting = false;
assert.equal(command(singer, [tank]).skillId, 264, 'renew music when the action slot is free');
singer.casting = true;
assert.equal(command(singer, [tank]).reason, 'committed');

// Profession-specific learned skills and actual landed effects govern
// recipient choice, including the two different mage providers.
for (const [classId, provider, id] of [[9, 17, 1068], [9, 17, 1086], [21, 17, 1068],
    [21, 17, 1086], [12, 17, 1085], [12, 43, 1059]]) {
    const dd = actor(3, classId), buffer = actor(1, provider);
    const buff = skill(id);
    buffer.skills = [buff];
    if (id === 1085) land(buffer, buff);
    buffer.casting = true;
    assert.equal(command(buffer, [tank, dd]).reason, 'committed');
    buffer.casting = false;
    const cast = command(buffer, [tank, dd]);
    assert.equal(cast.skillId, id);
    assert.equal(cast.targetId, dd.fetchId());
    land(dd, buff);
    assert.notEqual(command(buffer, [tank, dd]).targetId, dd.fetchId());
}
for (const id of [1007, 1251]) {
    const orc = actor(1, 52), dd = actor(3, 9);
    orc.skills = [skill(id)];
    assert(command(orc, [tank, dd]).recipients.includes(3));
    dd.x = 2000;
    assert(!command(orc, [tank, dd]).recipients?.includes(3), 'party chant cannot reach a distant member');
}

const economical = { missingHp: 300, maxHp: 1000, power: 300, cost: 30, castMs: 1000 };
assert(Heal.score(economical) > Heal.score({ ...economical, power: 1000, cost: 150 }), 'overhealing is not useful power');
assert(Heal.score({ ...economical, missingHp: 900 }) > Heal.score({ ...economical, missingHp: 900, castMs: 5000 }), 'emergencies prefer fast healing');
assert(Heal.score({ ...economical, missingHp: 900 }) > Heal.score({ ...economical, missingHp: 900, periodic: true, ticks: 15 }));

const recharger = actor(10, 43), archer = actor(11, 9), secondHealer = actor(12, 16);
recharger.skills = [skill(1013)];
secondHealer.skills = [skill(1011)];
archer.mp = secondHealer.mp = 10;
const recharge = command(recharger, [tank, archer, secondHealer], 'party_pve');
assert.equal(recharge.skillId, 1013);
assert.equal(recharge.targetId, secondHealer.fetchId(), 'restore the empty emergency healing reserve first');

const oldEntities = Index.entitiesForRaid;
const boss = { fetchId: () => 90, fetchSelfId: () => 10484, fetchDestId: () => 1 };
try {
    Index.entitiesForRaid = () => [boss];
    const outsider = actor(8, 9); outsider.fetchDestId = () => 90; outsider.state.fetchHits = () => true;
    const world = { user: { sessions: [{ actor: outsider }] } };
    assert(Scope.otherParticipants(world, boss, [1, 2]), 'an attacking player protects the shared fight');
    outsider.state.fetchHits = () => false;
    assert.equal(Scope.otherParticipants(world, boss, [1, 2]), false, 'an observer merely selecting the boss does not block reset');
    boss.fetchDestId = () => 8;
    assert(Scope.otherParticipants(world, boss, [1, 2]), 'a player being attacked remains a participant between swings');
} finally { Index.entitiesForRaid = oldEntities; }

const source = { sourceKind: 'raid', raidRosterSize: 9, expectedYield: 1,
    raidEstimate: { fightSeconds: 120, preparationSeconds: 90, recoverySeconds: 60, successChance: 0.9 } };
const cheap = Gear.sourceEffort(source);
assert(Gear.sourceEffort({ ...source, raidEstimate: { ...source.raidEstimate, fightSeconds: 300 } }) > cheap);
assert(Gear.sourceEffort({ ...source, raidEstimate: { ...source.raidEstimate, successChance: 0.3 } }) > cheap);
assert(Gear.sourceEffort({ ...source, raidEstimate: { ...source.raidEstimate, preparationSeconds: 300 } }) > cheap);

const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Estimate = invoke('GameServer/Clan/ClanRaidEstimate');
// Clan economics now consume an admitted shared forecast, rather than the
// old soft estimate made from incomplete synthetic combat profiles. Actual
// damage/cache/shot parity is exercised in test_clan_raid_assessment; native
// mage cast speed/reuse/MP/shot budgets in test_clan_raid_mage_offense, and
// native healing cast timing and HoT budgets in test_raid_healing_estimate.
invoke('GameServer/DataCache').init();
const actualSpot = invoke('GameServer/RaidBoss/RaidBossSourceCatalog').findById('raid:10372');
// Owned characters fight with their learned kit only (113e1791); the roster
// carries the database-learned skills a level 40 member of each class has.
const actualEstimate = Estimate.estimate([4, 15, 52, 9, 21, 34, 2].map((classId, index) => {
    const state = { characterId: index + 100, level: 40, stats: { classId }, inventory: {} };
    state.stats.coldCombat = Combat.legacySnapshot(state, Combat.skillRecordsFromTree(classId, 40));
    return state;
}), actualSpot);
assert.equal(actualEstimate.assessment.ready, false, 'learned skills do not manufacture missing worn equipment');
assert(actualEstimate.assessment.reasons.includes('raid_equipment'));
assert.equal(actualEstimate.estimate, null, 'a rejected native roster has no profitable raid route');
// Exercise the live failure route against a single shared NPC. Stub only
// registration, the database write, AI scheduling and minion publication.
async function contestedRaid() {
    const Life = invoke('GameServer/Bot/Population/BotLifeState');
    const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
    const Hot = invoke('GameServer/Bot/Population/HotPartyLifecycle');
    const World = invoke('GameServer/World/World');
    const AI = invoke('GameServer/Bot/BotAI');
    const Minions = invoke('GameServer/World/RaidBossMinionManager');
    const restores = [];
    function patch(object, key, value) {
        const previous = object[key];
        restores.push(() => { object[key] = previous; });
        object[key] = value;
    }
    const raids = ['a', 'b'].map((partyId, i) => ({ partyId, revision: 1, startedAt: 1, status: 'hot',
        leaderId: i * 2 + 1, memberIds: [i * 2 + 1, i * 2 + 2], stats: { objective: { sourceKind: 'raid',
            raidBossTemplateId: 10484, raidInstanceId: 'spawn-one' } } }));
    const sessions = raids.flatMap(p => p.memberIds.map(id => ({
        actor: { ...actor(id, 33), fetchDestId: () => 90, state: { fetchHits: () => true } },
        hotBackgroundPartyId: p.partyId
    })));
    const partyFor = id => raids.find(p => p.partyId === id);
    let hp = 400, resets = 0;
    const shared = { ...boss, fetchDestId: () => 1, raidInstanceId: 'spawn-one', fetchHp: () => hp, fetchMaxHp: () => 1000,
        setHp: value => { hp = value; resets++; }, isDead: () => hp === 0 };
    try {
        patch(Index, 'entitiesForRaid', () => [shared]);
        patch(Index, 'bossByTemplateId', () => shared);
        patch(World, 'user', { sessions });
        patch(World, 'actorSpatialIndex', null);
        patch(World, 'registeredActorById', id => ({ actor: sessions[id - 1].actor, session: sessions[id - 1] }));
        patch(Parties, 'find', partyFor);
        patch(Parties, 'acceptRow', row => row);
        patch(Life, 'cachedState', id => ({ characterId: id, phase: 'hot', stats: {}, inventory: {},
            party: { partyId: sessions[id - 1].hotBackgroundPartyId } }));
        patch(Life, 'settleWrites', async () => {});
        patch(invoke('Database'), 'transitionBackgroundParty', async input => {
            const party = partyFor(input.partyId);
            party.stats = JSON.parse(input.statsJson);
            assert.equal(party.stats.raidEncounter.status, 'failed');
            assert.equal(party.stats.raidEncounter.hp, 400);
            return { ok: true, party, rows: [] };
        });
        patch(AI, 'stop', () => {});
        patch(AI, 'init', () => {});
        patch(invoke('GameServer/Bot/AI/BotPvpTactics'), 'stop', () => {});
        patch(invoke('GameServer/Bot/AI/BotRaidSafety'), 'retreat', () => {});
        patch(Minions, 'removeMinions', () => {});
        patch(Minions, 'attachBoss', () => {});
        assert((await Hot.abandonRaid(sessions[0], 'raid_no_progress', 1000)).ok);
        assert.equal(hp, 400, 'another clan still fighting keeps the same boss HP');
        assert.equal(resets, 0);
        assert((await Hot.abandonRaid(sessions[2], 'raid_no_progress', 2000)).ok);
        assert.equal(hp, 1000);
        assert.equal(resets, 1, 'only the last departing group resets a normal boss');
        const prior = { ...raids[0], stats: { objective: raids[0].stats.objective } };
        hp = 0;
        const ended = Hot.snapshotForConstPause(prior);
        assert.equal(ended.stats.raidEncounter.status, 'defeated');
        shared.raidInstanceId = 'spawn-two'; hp = 1000;
        assert.equal(Hot.snapshotForConstPause(ended).stats.raidEncounter.raidInstanceId, 'spawn-one');
        assert.equal(Hot.snapshotForConstPause(prior).stats.raidEncounter.status, 'unavailable');
        const next = { ...prior, stats: { objective: { ...prior.stats.objective, raidInstanceId: 'spawn-two' } } };
        assert.equal(Hot.snapshotForConstPause(next).stats.raidEncounter.status, 'active');
        assert.equal(hp, 1000);
        assert.equal(resets, 1);
    } finally { restores.reverse().forEach(fn => fn()); }
}
contestedRaid().then(() => {
    console.log('Raid strategy: native orc healing, heal economy, contested resets, respawn generations and opportunity cost passed');
}).catch(error => { console.error(error); process.exitCode = 1; });
