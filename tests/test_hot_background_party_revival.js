const assert = require('assert');
require('../src/Global');
invoke('GameServer/DataCache').init();
const Skillset = invoke('GameServer/Actor/Skillset');
const Snapshot = invoke('GameServer/Bot/CombatAI/input/LiveSnapshot');
const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty');
const Revival = invoke('GameServer/Bot/AI/PartyRevivalService');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const World = invoke('GameServer/World/World');
const State = invoke('GameServer/Model/State');
const Effects = invoke('GameServer/Skills/C4SkillEffects');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const saved = [];
function patch(o, k, v) { const old = o[k]; saved.push(() => o[k] = old); o[k] = v; }
const resurrection = { selfId: 1016, level: 1 };
function member(id, skills = [], classId = 0) {
    const state = new State();
    const skillset = new Skillset();
    skillset.populateSnapshot(skills);
    const actor = { state, x: 0, mp: 100, fetchLevel: () => 50, fetchId: () => id, fetchName: () => `test_${id}`,
        fetchLocX() { return this.x; }, fetchLocY: () => 0, fetchLocZ: () => 0, fetchHead: () => 0,
        fetchIsOnline: () => true, isDead: () => state.fetchDead(), fetchClassId: () => classId,
        hp: 100, fetchHp() { return this.hp; }, setHp(value) { this.hp = value; }, fetchMaxHp: () => 100, fetchMaxMp: () => 100, fetchMp() { return this.mp; },
        canUseSkill: () => true, skillset, fetchDestId() { return this.dest; },
        select({id}) { this.dest = id; }, unselect() { this.dest = undefined; },
        automation: { abortAll() {}, replenishVitals() {} }, attack: { clearTimers() {}, resetQueuedEvent() {} } };
    const s = { actor, accountId: `bot_test_${id}`, botSession: true, arenaEphemeral: true, hotBackgroundPartyId: 'revival',
        fetchAccountId() { return this.accountId; },
        dataSendToOthers() {}, dataSendToMe() {}, packets: [], dataSendToMeAndOthers(p) { this.packets.push(p); } };
    actor.session = s;
    return s;
}
try {
    assert(!Snapshot.kitFor(member(2000099, [resurrection], 0).actor).skills.resurrect,
        'a mismatched book cannot reserve a resurrection for a profession that the executor will reject');
    const leader = member(2000100, [resurrection], 16);
    const healer = member(2000101, [resurrection], 16);
    const fallen = member(2000102);
    const group = [leader, healer, fallen];
    const stats = {};
    patch(Parties, 'find', id => id === 'revival' ? { partyId: id, status: 'hot', leaderId: 2000100,
        memberIds: group.map(s => s.actor.fetchId()), stats } : null);
    patch(World, 'user', { sessions: [], revision: 0 });
    group.forEach(session => World.insertUser(session));
    patch(World, 'npc', { spawns: [] });
    patch(World, 'fetchNpcsInRadius', () => []);
    let danger = false;
    patch(Threats, 'context', () => ({ threats: danger ? [{}] : [] }));
    const requests = [];
    const Generics = { skillExec(s, a, data) { requests.push({s, a, data}); a.state.setCasts(true); } };
    const AI = { executeCombat() { throw Error('A rescue must not start another hunt'); } };
    const tick = s => Hot.tick(s, s.actor, Generics, AI);
    let now = Date.now();
    patch(Date, 'now', () => now);
    // A corpse with positive HP is already playing its stand-up animation.
    const die = s => { s.actor.setHp(0); s.actor.state.setDead(true); s.deathTimerStart = now; };
    const restore = s => { s.actor.setHp(100); s.actor.state.setDead(false); s.deathTimerStart = undefined; };
    die(fallen); fallen.deathTimerStart = now - 13000;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now), false, 'background corpse must survive the solo 12-second deadline');
    tick(healer);
    assert.strictEqual(healer.lastDecision.action, 'party_wait_resurrection', 'other members hold the camp for the elected provider');
    tick(leader); tick(healer);
    assert.strictEqual(requests.length, 1, 'only one provider starts the native skill request');
    assert.strictEqual(requests[0].data.selfId, 1016, 'native Resurrection is used instead of a scroll');
    assert.strictEqual(requests[0].data.id, fallen.actor.fetchId());
    assert.strictEqual(requests[0].s, leader, 'an autonomous leader can resurrect too');
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 20000), false);
    fallen.deathTimerStart = now - 61000;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now), false, 'in-flight rescue owns the target past the safe-wait deadline');
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 26000), true, 'a failed attempt cannot hold a corpse forever');

    // Run the actual resurrection effect and stand-up callback, rather than
    // treating a skill selection as evidence that the target revived.
    const nativeTimers = [];
    fallen.hotRaidCasualtyAt = now;
    fallen.hotRaidCasualtyRole = 'damage';
    patch(global, 'setTimeout', fn => { nativeTimers.push(fn); return 0; });
    const result = Effects.execute(leader, leader.actor, fallen.actor, leader.actor.skillset.fetchSkill(1016));
    assert.strictEqual(result.resurrected, true);
    assert(fallen.packets.some(p => p[0] === 0x07));
    nativeTimers.forEach(fn => fn());
    assert.strictEqual(fallen.actor.isDead(), false);
    assert.strictEqual(fallen.actor.fetchHp(), 70, 'C4 doRevive: a resurrection gives 70% of max HP');
    assert.strictEqual(fallen.deathTimerStart, undefined);
    assert.strictEqual(fallen.hotRaidCasualtyAt, undefined, 'a real resurrection returns a tolerated casualty to the raid');
    assert.strictEqual(fallen.hotRaidCasualtyRole, undefined);
    assert.strictEqual(fallen.actor.x, 0, 'native resurrection keeps the corpse location');
    saved.pop()();
    leader.actor.state.setCasts(false);

    now += 3000;
    die(leader);
    tick(healer);
    assert.strictEqual(requests.at(-1).data.id, leader.actor.fetchId(), 'dead leader remains the rescue anchor and is revived first');
    die(healer); healer.actor.state.setCasts(false);
    assert.strictEqual(Revival.shouldTownRespawn(leader, healer, now), true, 'no living provider means normal town recovery');
    assert.strictEqual(Revival.tick(fallen, leader, Generics).handled, false, 'an unskilled survivor cannot conjure a resurrection scroll');
    now += 3000;
    restore(leader); leader.partyRevivalAttempt = null;
    leader.actor.skillset = new Skillset(); restore(healer);
    die(fallen);
    healer.actor.mp = 0;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 13000), false, 'allow a nearby learned provider time to regenerate MP');
    const before = requests.length;
    tick(healer);
    assert.strictEqual(requests.length, before, 'no MP does not fall back to a free scroll');
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 61000), true, 'safe waiting has a finite budget');
    healer.actor.mp = 100; healer.actor.x = 2000;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now), true, 'remote providers do not trap a corpse');
    healer.actor.x = 0;
    danger = true;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 10000), false);
    assert.strictEqual(Revival.tick(healer, leader, Generics).handled, false, 'PvP prevents an unsafe resurrection');
    danger = false;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 90000), false, 'combat time does not consume the safe resurrection budget');
    die(leader); die(healer);
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now), true, 'a wipe releases the group for town recovery');

    // An ongoing autonomous raid can rescue a DPS without stopping everyone.
    const tank = member(2000199, [], 5);
    group.push(tank);
    World.insertUser(tank);
    const boss = {
        fetchId: () => 3000010, fetchSelfId: () => 1, fetchLevel: () => 50, fetchKind: () => 'Boss',
        fetchHp: () => 1000, fetchMaxHp: () => 1000, fetchIsRaidBoss: () => true, isDead: () => false,
        fetchMostHated: () => tank.actor, fetchDestId: () => tank.actor.fetchId(), raidInstanceId: 'instance',
        fetchLocX: () => 0, fetchLocY: () => 0, fetchLocZ: () => 0
    };
    World.npc.spawns = [boss];
    stats.objective = { sourceKind: 'raid', npcId: boss.fetchSelfId() };
    leader.backgroundHuntTarget = boss;
    const raidPlan = invoke('GameServer/Bot/AI/BotRaidSafety').botClanRaidCombatPlan(leader, boss);
    assert.strictEqual(raidPlan.boss, boss);
    const combatRevive = s => Revival.tick(s, leader, Generics, { raidPlan, tank: tank.actor }).handled;
    leader.raidPreparationComplete = true;
    restore(leader); restore(healer);
    clearTimeout(healer.actor.postureTimer);
    healer.actor.state.setSeated(false);
    healer.actor.state.setAnimated(false);
    leader.actor.fetchClassId = () => 43;
    healer.actor.fetchClassId = () => 17;
    leader.actor.skillset.populateSnapshot([resurrection]);
    fallen.hotRaidCasualtyAt = now;
    fallen.deathTimerStart = now - 13000;
    fallen.partyReviveCombatPausedMs = undefined;
    leader.partyRevivalAttempt = null;
    patch(invoke('GameServer/Bot/AI/PartyCombatState'), 'isActive', () => true);
    let attacked = false;
    patch(invoke('GameServer/Bot/AI/PartyAwareness'), 'underDirectNpcAttack', () => attacked);
    boss.fetchMostHated = () => leader.actor;
    assert.strictEqual(combatRevive(healer), false, 'wait for the tank to regain control before rescuing a damage dealer');
    boss.fetchMostHated = () => tank.actor;
    assert.strictEqual(combatRevive(leader), false, 'the healer yields resurrection to a non-healer');
    tick(healer);
    assert.strictEqual(healer.lastDecision.action, 'raid_resurrect', 'hot raid routing includes tolerated casualties');
    assert.strictEqual(requests.at(-1).s, healer, 'the non-healer owns the single rescue cast');
    assert.strictEqual(requests.at(-1).data.id, fallen.actor.fetchId());
    leader.partyRevivalAttempt = null; healer.actor.state.setCasts(false);
    now += 1000;
    fallen.hotRaidCasualtyAt = undefined;
    assert.strictEqual(combatRevive(healer), false, 'combat rescue cannot override critical-death classification');
    fallen.hotRaidCasualtyAt = now;
    attacked = true;
    assert.strictEqual(combatRevive(healer), false, 'an attacked provider cannot start a long resurrection');
    attacked = false;
    healer.actor.mp = 0;
    leader.actor.fetchHp = () => 40;
    assert.strictEqual(combatRevive(leader), false, 'low-HP healer keeps healing duty');
    leader.actor.fetchHp = () => 100;
    assert.strictEqual(combatRevive(leader), true, 'a healthy healer is the fallback when no non-healer can cast');
    assert.strictEqual(requests.at(-1).s, leader);
    assert.strictEqual(requests.at(-1).data.id, fallen.actor.fetchId());
    leader.partyRevivalAttempt = null; leader.actor.state.setCasts(false);
    now += 1000;
    assert.strictEqual(Revival.shouldTownRespawn(leader, fallen, now + 61000), true, 'combat resurrection waiting remains bounded');
    danger = true;
    assert.strictEqual(Revival.combatResurrectionAllowed(leader), false, 'raid objectives do not bypass PvP safety');
    danger = false;
    stats.raidEncounter = { status: 'failed' };
    assert.strictEqual(combatRevive(leader), false, 'a failed raid cannot restart resurrection in combat');
    // A helper party keeps its own resurrection anchor, even while that
    // anchor is the corpse. Tank/loot ownership remains on the main leader.
    const coreFillers = Array.from({ length: 6 }, (_, i) => member(2000200 + i));
    const helperProvider = member(2000300, [resurrection], 16);
    group.push(...coreFillers, helperProvider);
    [...coreFillers, helperProvider].forEach(session => World.insertUser(session));
    const marker = { clanId: 77, ownerSection: 'goal', goalKey: 'helper-rescue', generation: 'native',
        sourceId: 'raid:1', npcId: 1, raidInstanceId: 'instance', memberIds: group.map(s => s.actor.fetchId()),
        coreMemberIds: [leader,healer,tank,...coreFillers].map(s => s.actor.fetchId()), minPartySize: 11, maxPartySize: 11 };
    stats.objective.fullRoster = marker; stats.raidEncounter = { status: 'active' };
    stats.raidAdmission = { partyId: 'revival', marker, openedAt: now, startedAt: now,
        members: marker.memberIds.map(id => [id,0,50,'fixture']) };
    group.forEach(session => { session.actor.state.setCasts(false); session.raidPreparationComplete = true; });
    // The previous safety case deliberately exhausted the main healer. Keep
    // that group's idle-rest gate out of this subgroup-resurrection scenario.
    healer.actor.mp = 100;
    helperProvider.actor.hp = 100; helperProvider.actor.mp = 100;
    fallen.actor.state.setDead(true); fallen.hotRaidCasualtyAt = now; fallen.deathTimerStart = now;
    assert.strictEqual(Hot.partyLeader(helperProvider), fallen, 'the fallen helper leader remains the subgroup anchor');
    assert.strictEqual(Hot.leader(helperProvider), leader, 'the main leader keeps shared raid/loot ownership');
    assert.strictEqual(Revival.shouldTownRespawn(Hot.partyLeader(fallen), fallen, now), false,
        'an available helper provider keeps the corpse for resurrection');
    tick(helperProvider);
    assert.strictEqual(helperProvider.lastDecision.action, 'raid_resurrect');
    assert.strictEqual(fallen.partyRevivalAttempt.providerId, helperProvider.actor.fetchId());
    assert.strictEqual(leader.partyRevivalAttempt, null);
    assert.strictEqual(requests.at(-1).s, helperProvider, 'a helper resurrects its own subgroup without borrowing the core');
    assert.strictEqual(requests.at(-1).data.id, fallen.actor.fetchId());
    console.log('Hot background party resurrection checks passed');
} finally { saved.reverse().forEach(fn => fn()); }
