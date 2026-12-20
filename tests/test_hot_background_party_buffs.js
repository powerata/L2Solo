const assert = require('assert');
require('../src/Global');
invoke('GameServer/DataCache').init();
const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const World = invoke('GameServer/World/World');
const State = invoke('GameServer/Model/State');
const Skillset = invoke('GameServer/Actor/Skillset');
const Store = invoke('GameServer/Effects/EffectStore');
const Snapshot = invoke('GameServer/Bot/CombatAI/input/LiveSnapshot');
const Awareness = invoke('GameServer/Bot/AI/PartyAwareness');
const Revival = invoke('GameServer/Bot/AI/PartyRevivalService');

const saved = [];
function patch(o, k, v) { const old = o[k]; saved.push(() => o[k] = old); o[k] = v; }
const moves = [];
function member(id, classId, skills) {
    const state = new State();
    const skillset = new Skillset();
    skillset.populateSnapshot(skills.map(([selfId, level = 1]) => ({ selfId, level })));
    const actor = {
        state, skillset, x: 0, mp: 100, hp: 100, fetchId: () => id, fetchName: () => 'buff_' + id,
        fetchClassId: () => classId, fetchLevel: () => 56,
        fetchLocX() { return this.x; }, fetchLocY: () => 0, fetchLocZ: () => 0, fetchHead: () => 0,
        fetchIsOnline: () => true, isDead: () => state.fetchDead(), fetchHp() { return this.hp; }, fetchMaxHp: () => 100,
        fetchMp() { return this.mp; }, fetchMaxMp: () => 100, canUseSkill: () => true,
        select() {}, unselect() {}, automation: { abortAll() {}, replenishVitals() {} },
        moveTo({ to, previewOnly }) {
            if (!previewOnly) moves.push({ actor, to });
            return { routeUsable: true, routedTo: to, route: [to] };
        }
    };
    actor.session = {
        actor, accountId: 'bot_hot_buffs_' + id, fetchAccountId() { return this.accountId; },
        botSession: true, hotBackgroundPartyId: 'buffs', dataSendToOthers() {}, dataSendToMeAndOthers() {}
    };
    return actor.session;
}

const leader = member(2000100, 21, [[267]]);
const buffer = member(2000101, 43, [[1040, 3], [1059], [1011]]);
const mage = member(2000102, 40, [[1177]]);
const backup = member(2000103, 17, [[1040, 1]]);
const group = [leader, buffer, mage, backup];
try {
    let now = Date.now();
    patch(Date, 'now', () => now);
    const party = { partyId: 'buffs', status: 'hot', leaderId: leader.actor.fetchId(),
        memberIds: group.map(s => s.actor.fetchId()), stats: {} };
    patch(Parties, 'find', id => id === party.partyId ? party : null);
    patch(World, 'user', { sessions: [], revision: 0 });
    group.forEach(s => World.insertUser(s));
    patch(World, 'npc', { spawns: [] });
    patch(World, 'fetchNpcsInRadius', () => []);
    let incoming = null, danger = false;
    patch(Awareness, 'npcThreateningActor', () => incoming);
    patch(Revival, 'partyCombatInProgress', () => danger);
    const monster = {
        fetchId: () => 3000200, fetchKind: () => 'Monster', fetchSelfId: () => 100,
        fetchLocX: () => 100, fetchLocY: () => 0, fetchLocZ: () => 0,
        fetchHp: () => 100, fetchMaxHp: () => 100, isDead: () => false,
        fetchMostHated: () => incoming && buffer.actor
    };
    const casts = [];
    let defer = false;
    const Generics = {
        skillExec(s, actor, data) {
            const skill = actor.skillset.fetchSkill(data.selfId);
            const target = group.find(m => m.actor.fetchId() === data.id).actor;
            assert.strictEqual(data.ctrl, false);
            casts.push({ s, actor, skill, target });
            if (defer) return;
            actor.state.setCasts(true);
            actor.attack = { activeCast: { target, skill, landsAt: now + 2000 } };
        }
    };
    const tick = s => Hot.tick(s, s.actor, Generics, {}, now);
    const claims = () => Snapshot.claims(group.map(s => s.actor), now);
    const land = () => {
        const { actor, skill, target } = casts.at(-1);
        assert.strictEqual(actor.attack.activeCast.skill, skill);
        now = actor.attack.activeCast.landsAt;
        const sem = skill.fetchSemantic();
        const recipients = skill.fetchTargetKind() === 'party' ? group.map(s => s.actor) : [target];
        if (skill.fetchSelfId() === 1011) target.hp = 100;
        else for (const recipient of recipients) {
            Store.apply(recipient, { key: sem.effect, id: skill.fetchSelfId(), level: skill.fetchLevel(),
                type: 'buff', stats: sem.stats, stackFamily: sem.stackFamily, stackOrder: sem.stackOrder,
                durationMs: sem.durationMs || 1200000 });
            assert(Store.list(recipient).some(e => e.id === skill.fetchSelfId() && e.level === skill.fetchLevel()));
        }
        actor.state.setCasts(false);
        delete actor.attack.activeCast;
    };

    tick(leader);
    assert.strictEqual(leader.lastCombatDecision.reason, 'await_buffs');
    tick(buffer);
    assert.strictEqual(casts.length, 1);
    assert.strictEqual(casts[0].skill, buffer.actor.skillset.fetchSkill(1040));
    assert.deepStrictEqual(claims().map(c => [c.ability, c.effect, c.targetId]), [['buff', 'pDef', leader.actor.fetchId()]]);
    group.forEach(tick);
    assert.strictEqual(casts.length, 1, 'active cast and ownership prevent duplicates and weaker buffs');
    land();

    for (let i = 0; i < 4; i++) {
        const before = casts.length;
        group.forEach(tick);
        assert.strictEqual(casts.length, before + 1);
        land();
    }
    const shields = casts.filter(c => c.skill.fetchSelfId() === 1040);
    assert.deepStrictEqual(shields.map(c => c.target), group.map(s => s.actor));
    assert(shields.every(c => c.s === buffer && c.skill.fetchLevel() === 3));
    assert.deepStrictEqual(casts.filter(c => c.skill.fetchSelfId() === 1059).map(c => c.target), [mage.actor],
        'Empower is reserved for the damage caster');
    assert(!Store.list(leader.actor).some(e => e.key === 'empower'));
    tick(leader);
    assert.strictEqual(leader.lastCombatDecision.reason, 'await_pull', 'short music waits for an actual pull');
    leader.backgroundHuntTarget = monster;
    tick(leader);
    assert.strictEqual(casts.length, 6, 'four shields, one Empower, one native party song');
    assert.strictEqual(casts[5].skill, leader.actor.skillset.fetchSkill(267));
    assert.deepStrictEqual(claims()[0].recipients, group.map(s => s.actor.fetchId()));
    group.forEach(tick);
    assert.strictEqual(casts.length, 6, 'do not recast a song before its effect lands');
    land();
    leader.backgroundHuntTarget = null;
    group.forEach(tick);
    assert.strictEqual(casts.length, 6, 'fresh effects do not trigger rebuff');
    assert.strictEqual(moves.length, 0);

    Store.remove(leader.actor, 'shield');
    leader.actor.hp = 20;
    tick(buffer);
    assert.strictEqual(casts.length, 7);
    assert.strictEqual(casts.at(-1).skill.fetchSelfId(), 1011, 'urgent healing precedes routine buffs');
    assert.strictEqual(casts.at(-1).target, leader.actor);
    land();
    danger = true;
    tick(buffer);
    assert.strictEqual(casts.length, 7, 'party combat blocks preparation');
    danger = false;
    buffer.actor.mp = 20;
    tick(buffer);
    assert.strictEqual(casts.length, 7, 'low MP cannot be spent on a routine buff');
    assert(buffer.actor.state.fetchSeated(), 'the provider regenerates before preparation resumes');
    clearTimeout(buffer.actor.postureTimer);
    buffer.actor.state.setAnimated(false);
    buffer.actor.mp = 100;
    tick(buffer);
    assert(!buffer.actor.state.fetchSeated());
    clearTimeout(buffer.actor.postureTimer);
    buffer.actor.state.setAnimated(false);

    defer = true;
    tick(buffer);
    assert.strictEqual(casts.length, 8);
    assert.strictEqual(casts.at(-1).skill, buffer.actor.skillset.fetchSkill(1040));
    assert.strictEqual(claims()[0].targetId, leader.actor.fetchId());
    tick(buffer); tick(backup);
    assert.strictEqual(casts.length, 8, 'pending native target lookup reserves the missing effect');
    now += 300;
    assert.deepStrictEqual(claims(), [], 'an expired lookup releases the recipient');
    buffer.actor.x = 600;
    tick(buffer);
    assert.strictEqual(buffer.lastCombatDecision.action, 'reposition');
    assert.strictEqual(buffer.lastCombatDecision.ability, 'buff');
    assert.strictEqual(buffer.lastCombatDecision.targetId, leader.actor.fetchId());
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].actor, buffer.actor);
    assert(moves[0].to.locX >= leader.actor.x && moves[0].to.locX < 400);
    assert.strictEqual(casts.length, 8, 'an approach is not a remote cast');
    buffer.actor.x = 0;
    incoming = monster;
    tick(buffer);
    assert.strictEqual(buffer.lastCombatDecision.action, 'retreat', 'an incoming attacker preempts preparation');
    assert.strictEqual(buffer.lastCombatDecision.targetId, monster.fetchId());
    assert.strictEqual(casts.length, 8);
    incoming = null;
    leader.backgroundHuntTarget = null;
    defer = false;
    tick(buffer);
    assert.strictEqual(casts.length, 9);
    assert.strictEqual(casts.at(-1).skill, buffer.actor.skillset.fetchSkill(1040));
    land();
    assert(Store.list(leader.actor).some(e => e.key === 'shield' && e.level === 3));
    console.log('Hot party buffs: preparation, native casts, role utility, healing, movement and defense passed');
} finally {
    for (const s of group) clearTimeout(s.actor.postureTimer);
    saved.reverse().forEach(fn => fn());
}
