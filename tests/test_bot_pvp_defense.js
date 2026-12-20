const assert = require('assert');
require('../src/Global');
invoke('GameServer/DataCache').init();
// U26 (user, 2026-10-05): can-I-win is a chance with one roll per decision. A fixed
// middle roll (0.49) makes each such decision the author's threshold (willing iff
// chance >= 0.5, i.e. ratio >= threshold); the chance itself is tested in test_visible_strength.
require('../src/GameServer/Bot/AI/TendencyRoll').roll = () => 0.49;
const World = invoke('GameServer/World/World');
const Defense = invoke('GameServer/Bot/AI/BotPvpDefense');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const Risk = invoke('GameServer/Bot/AI/BotPvpRisk');
const BotAI = invoke('GameServer/Bot/BotAI');
const ReceivedHit = invoke('GameServer/Actor/Generics/ReceivedHit');
const GlobalChat = invoke('GameServer/Bot/Population/BotGlobalChat');
const Response = invoke('GameServer/Network/Response');
const GearValue = invoke('GameServer/Item/EquipmentValue');
const Observer = invoke('WorldObserver/WorldObserverServer');

const originalPeace = utils.isInPeaceZone;
utils.isInPeaceZone = (x) => x === 99999;
const originalPromote = BotAI.promoteForPlayerInteraction;
const wakes = [];
BotAI.promoteForPlayerInteraction = session => { wakes.push(session); return true; };
const originalSpeak = Response.speak;
Response.speak = (actor, data) => ({ id: actor.fetchId(), ...data });
const originalAnnounce = GlobalChat.announceAttack;
const globals = [];
GlobalChat.announceAttack = (session, attacker) => { globals.push(attacker.fetchId()); return true; };

function actor(id, options = {}) {
    const value = { id, hp: 100, mp: 100, cp: 0, level: 40, gear: 100000, x: 0, y: 0,
        flag: 0, dead: false, online: true, seated: false, hits: false, casts: false, moving: false,
        skills: [], effects: {}, moveTo({ to }) { return { routedTo: to, route: [to], routeUsable: true }; }, ...options };
    return Object.assign(value, {
        fetchId() { return this.id; }, fetchName() { return `fighter_${this.id}`; },
        fetchLocX() { return this.x; }, fetchLocY() { return this.y; }, fetchLocZ: () => 0,
        fetchHp() { return this.hp; }, setHp(n) { this.hp = n; }, fetchMaxHp: () => 100,
        fetchMp() { return this.mp; }, fetchMaxMp: () => 100,
        fetchCp() { return this.cp; }, setCp(n) { this.cp = n; }, fetchMaxCp: () => 100,
        fetchLevel() { return this.level; }, fetchClassId() { return this.classId || 0; },
        fetchKarma() { return this.karma || 0; }, fetchPvpFlag() { return this.flag; }, fetchDestId() { return this.target; },
        setDestId(id) { this.target = id; },
        fetchIsOnline() { return this.online; }, isDead() { return this.dead; }, canUseSkill: () => true,
        select(data) { this.target = data.id; }, unselect() { this.target = undefined; }, statusUpdateVitals() {},
        state: { fetchDead: () => value.dead, fetchSeated: () => value.seated, setSeated: n => { value.seated = n; },
            fetchHits: () => value.hits, setHits: n => { value.hits = n; }, fetchCasts: () => value.casts,
            setCasts: n => { value.casts = n; }, fetchTowards: () => value.moving,
            fetchCombats: () => true, fetchPickinUp: () => false, fetchAnimated: () => value.animated, setAnimated: n => { value.animated = n; } },
        automation: { abortAll() { value.moving = false; }, replenishVitals() {} },
        skillset: { fetchSkills: () => value.skills, get skills() { return value.skills; }, fetchSkill: id => value.skills.find(skill => skill.fetchSelfId() === id) },
        backpack: { fetchItems: () => [{ fetchSelfId: () => 999999, fetchPrice: () => value.gear, fetchEquipped: () => true,
            fetchSlot: () => 7, fetchRank: () => value.rank || 'none' }],
            fetchEquippedArmors: () => [] }
    });
}

function session(actor, options = {}) {
    const session = { actor, accountId: `bot_${actor.id}`, aiActive: true, botSession: options.accountId !== 'player', plan: 'hunting', packets: [],
        persona: { traits: { caution: 0.3, assertiveness: 0.8, empathy: 0.4, resilience: 0.8 } }, ...options,
        fetchAccountId() { return this.accountId; },
        dataSendToOthers(packet) { this.packets.push(packet); },
        dataSendToMeAndOthers(packet) { this.packets.push(packet); } };
    if (session.accountId === 'player') session.accountId = `player_${actor.id}`;
    actor.session = session;
    return session;
}

let now = Date.now();
let nextId = 2100000;
let karmaWritesLost = 0;
function setup(options = {}, mode = 'hunting') {
    const bot = actor(nextId++, options);
    const own = session(bot, { plan: mode });
    const enemy = actor(nextId++, { flag: 1 });
    const attacker = session(enemy, { accountId: 'player', aiActive: false });
    World.user = { sessions: [], revision: 0 };
    World.insertUser(own); World.insertUser(attacker);
    World.npc = { spawns: [] };
    World.fetchNpcsInRadius = () => [];
    return { bot, own, enemy, attacker };
}

const attacks = [];
const casts = [];
const generics = { skillExec(_s, _b, data) { casts.push(data); }, attackExec(_s, _b, data) { attacks.push(data.id); } };
function tick(own, rng = () => 0.99) {
    return Defense.tick(own, own.actor, generics, BotAI, { now, rng });
}

// The same price sum powers both the Observer and the decision model.
assert.strictEqual(GearValue.equipmentValue([{ selfId: 999999, price: 123 }]), Observer.equipmentValue([{ selfId: 999999, price: 123 }]));
{
    const { own, bot, enemy } = setup();
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).action, 'fight');
    // U26: the price of his kit and his level are hidden; his weapon grade shows.
    enemy.gear = 100000000; enemy.level = 60;
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).action, 'fight');
    enemy.rank = 'c'; enemy.backpack.visibleLook = null;
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).action, 'flee');
    enemy.gear = bot.gear; enemy.level = bot.level; enemy.rank = 'none'; enemy.backpack.visibleLook = null;
    bot.hp = 20;
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).action, 'flee');
    bot.hp = 100; bot.classId = 10; bot.mp = 5;
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).action, 'flee');
    bot.mp = 100;
    // No never-fight trio (user, 2026-10-05): a cautious, meek, empathic bot follows the threshold.
    own.persona.traits = { caution: 0.9, assertiveness: 0.1, empathy: 0.9, resilience: 0.5 };
    assert.strictEqual(Risk.defenseDecision(own, [enemy]).reasons[0], 'outmatched');
}

// Real damage through CP wakes defenders. All idle/travel plans use the same
// interception; no inherited sitting, movement or NPC attack may consume it.
for (const plan of ['hunting', 'resting', 'shopping', 'getting_buffed', 'following']) {
    const { own, bot, enemy, attacker } = setup({ cp: 100, seated: true, moving: true, hits: true }, plan);
    // Avoid a packet-only stand action in this small damage fixture.
    bot.seated = false;
    ReceivedHit(attacker, bot, 5);
    assert([...invoke('GameServer/Social/InteractionMemoryRuntime').events.pending.values()].some(e =>
        e.sourceId === bot.id && e.targetId === enemy.id && e.type === 'attacked'),
    'native damage updates directed social memory as well as immediate defense');
    bot.seated = true;
    assert.strictEqual(bot.cp, 95);
    assert.strictEqual(bot.hp, 100);
    assert(own.pvpAggressors.has(enemy.id));
    assert(tick(own));
    assert.strictEqual(own.pvpDefense.action, 'fight');
    assert.strictEqual(own.plan, plan, 'transient PvP must not change the persisted activity');
    assert.strictEqual(bot.seated, false);
    // Standing consumes a turn and the native posture lock. Finish the
    // animation in the fixture before asking for the next combat action.
    clearTimeout(bot.postureTimer); bot.state.setAnimated(false);
    tick(own);
    assert.strictEqual(own.currentTargetId, enemy.id);
    assert.strictEqual(attacks.at(-1), enemy.id);
    bot.hp = 20; // the original fight decision must survive worsening odds
    tick(own);
    assert.strictEqual(own.pvpDefense.action, 'fight');
    bot.hp = 10;
    tick(own); // high roll: fight to the end
    tick(own, () => 0); // must not roll again every AI tick
    assert.strictEqual(own.pvpDefense.action, 'fight');
    enemy.dead = true;
    assert.strictEqual(tick(own), false);
    assert.strictEqual(own.plan, plan);
    assert.strictEqual(own.currentTargetId, undefined);
}

// White players can attack a red bot without flagging; only recorded
// aggressors are eligible, and the permission ends when karma is washed.
for (const hp of [100, 20]) {
    const { own, bot, enemy } = setup({ karma: 190, hp });
    enemy.flag = 0;
    bot.moveTo = () => ({ usable: true });
    own.pendingPvpProvocation = { target: enemy, expiresAt: now + 10000 };
    assert.strictEqual(invoke('GameServer/Bot/AI/BotRevenge').flushPending(own, now), false,
        'karma washing takes priority over starting revenge');
    assert.strictEqual(own.pendingPvpProvocation, undefined);
    assert.strictEqual(Threats.canDefendWhileChaotic(own, enemy, now), false);
    Threats.record(bot, enemy, now);
    assert.strictEqual(tick(own), true);
    assert.strictEqual(own.pvpDefense.action, hp === 100 ? 'fight' : 'flee');
    const attack = new (invoke('GameServer/Actor/Attack'))();
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), false);
    assert.strictEqual(Threats.canDefendWhileChaotic(own, enemy, now + Threats.MEMORY_MS + 1), false);
    bot.karma = 0;
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), true);
    assert.strictEqual(tick(own), false);
    assert.strictEqual(own.plan, 'hunting');
}

// Fleeing uses real retreat planning and remains committed until safe.
{
    const { own, bot, enemy } = setup({ hp: 20 }, 'resting');
    const moves = [];
    bot.moveTo = value => { if (!value.previewOnly) moves.push(value); return { routeUsable: true, routedTo: value.to, route: [value.to] }; };
    Threats.record(bot, enemy, now);
    tick(own);
    assert.strictEqual(own.pvpDefense.action, 'flee');
    assert.strictEqual(moves.length, 1);
    bot.hp = 100;
    tick(own);
    assert.strictEqual(own.pvpDefense.action, 'flee');
    enemy.x = 2000;
    tick(own);
    assert.strictEqual(own.plan, 'resting');
}
{
    const { own, bot, enemy } = setup();
    bot.moveTo = () => {};
    Threats.record(bot, enemy, now); tick(own);
    bot.hp = 10; tick(own, () => 0);
    assert.strictEqual(own.pvpDefense.action, 'flee');
}

// Only recorded aggressors count. Hidden levels do not change shared focus.
{
    const { own, bot, enemy } = setup();
    const companion = session(actor(nextId++, { hp: 50, classId: 0 }), {
        partyCompanion: true, followPlayerSession: own, plan: 'resting',
        persona: { traits: { caution: 0.9, assertiveness: 0.1, empathy: 0.9, resilience: 0.5 } }
    });
    const weak = actor(nextId++, { level: 10, flag: 1 });
    const bystander = actor(nextId++, { level: 1, flag: 1 });
    [companion, session(weak, { aiActive: false }), session(bystander, { aiActive: false })].forEach(s => World.insertUser(s));
    const wakeCount = wakes.length;
    Threats.record(bot, enemy, now);
    assert.strictEqual(wakes.length - wakeCount, 2);
    tick(companion); assert.strictEqual(companion.currentTargetId, enemy.id);
    Threats.record(companion.actor, weak, now);
    enemy.target = bystander.id;
    tick(companion); tick(own);
    assert.strictEqual(companion.pvpDefense.action, 'fight', 'party loyalty overrides solo aversion');
    assert.strictEqual(companion.currentTargetId, enemy.id);
    assert.strictEqual(own.currentTargetId, enemy.id);
    enemy.x = 1600; // Beyond both the leader's 1500 and companion's 1200 pursuit limit.
    tick(companion); tick(own);
    assert.strictEqual(companion.currentTargetId, weak.id);
    assert.strictEqual(own.currentTargetId, weak.id);
    assert.strictEqual(own.lastCombatDecision.mode, 'party_pvp', 'party leader uses the resolved group combat context');
    assert(!own.lastPvpDecision.targets.includes(bystander.id));
    assert.strictEqual(Threats.record(bot, companion.actor, now), false);
    weak.dead = true; enemy.x = 0; tick(companion);
    assert.strictEqual(companion.currentTargetId, enemy.id);
    bot.dead = true; Defense.clear(own, { dead: true }); tick(companion);
    assert.strictEqual(companion.currentTargetId, enemy.id, 'survivors retain the killing attacker');
    enemy.flag = 0; now += 2000; tick(companion);
    assert.strictEqual(companion.pvpDefense, undefined, 'stop before PKing a now-white opponent');
}

const LiveCombat = invoke('GameServer/Bot/CombatAI/LiveCombat');
const Snapshot = invoke('GameServer/Bot/CombatAI/input/LiveSnapshot');
const Profiles = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Skillset = invoke('GameServer/Actor/Skillset');
function learn(bot, ...ids) {
    bot.skillset = new Skillset();
    bot.skillset.populateSnapshot(ids.map(selfId => ({ selfId, level: 1 })));
}
function pvp(session, target, options = {}) {
    LiveCombat.act(session, generics, { pvp: true, target, now, avoidAreaDamage: true, ...options });
    return session.lastCombatDecision;
}

// Entering defense interrupts a repeating swing. Escape follows an actual
// attack, not a second hostile player's selection or the group focus.
{
    const { own, bot, enemy } = setup({ classId: 40, hits: true, storedAttack: { ctrl: true } });
    learn(bot, 1239);
    const danger = actor(nextId++, { x: 550, classId: 13, flag: 1, hits: true, target: bot.id });
    World.insertUser(session(danger, { aiActive: false }));
    enemy.x = -1200;
    const moves = [];
    bot.moveTo = ({ to, previewOnly }) => {
        if (!previewOnly) moves.push(to);
        return { routeUsable: true, routedTo: to, route: [to] };
    };
    const before = [attacks.length, casts.length];
    bot.effects.silence = { key: 'silence', type: 'debuff' };
    Threats.record(bot, danger, now);
    tick(own);
    assert(!bot.hits);
    assert(!bot.storedAttack);
    assert.strictEqual(own.lastCombatDecision.action, 'retreat');
    assert.strictEqual(own.lastCombatDecision.reason, 'under_fire');
    assert.strictEqual(own.lastCombatDecision.targetId, danger.id);
    assert(moves[0].locX < 0, 'move away from the caster targeting us');
    Threats.record(bot, enemy, now);
    tick(own);
    assert.strictEqual(moves.length, 1, 'do not recalculate the same escape every tick');
    now += 1600;
    bot.effects.root = { key: 'root', type: 'debuff' };
    tick(own);
    assert.strictEqual(moves.length, 1, 'root prevents an escape and cannot enable melee');
    delete bot.effects.root;
    delete bot.effects.silence;
    bot.mp = 0;
    own.botStay = true;
    tick(own);
    assert.strictEqual(moves.length, 1);
    own.botStay = false;
    tick(own);
    assert.strictEqual(own.lastCombatDecision.targetId, danger.id);
    assert.strictEqual(moves.length, 2, 'no mana or nuke also triggers escape');
    assert.deepStrictEqual([attacks.length, casts.length], before, 'a silenced or exhausted caster does not swing');
}
{
    const { own, bot, enemy } = setup({ classId: 40, level: 55, mp: 1000 });
    enemy.x = 400;
    bot.fetchMaxMp = () => 1000;
    learn(bot, 1239);
    bot.skillReuseUntil = new Map([[1239, now + 150]]);
    bot.moveTo = () => assert.fail('no movement for a brief cooldown');
    const before = [attacks.length, casts.length];
    assert.strictEqual(pvp(own, enemy).action, 'wait');
    now += 149;
    assert.strictEqual(pvp(own, enemy).action, 'wait');
    assert.deepStrictEqual([attacks.length, casts.length], before, 'do not hit while waiting for Hurricane');
    now++;
    assert.strictEqual(pvp(own, enemy).action, 'cast');
    assert.deepStrictEqual(casts.at(-1), { id: enemy.id, selfId: 1239, ctrl: true });
}
{
    const { own, bot, enemy } = setup({ hp: 25 });
    const healer = session(actor(nextId++, { classId: 30 }), { partyCompanion: true, followPlayerSession: own });
    learn(healer.actor, 1011, 1069, 1206);
    World.insertUser(healer);
    Threats.record(bot, enemy, now); tick(healer);
    assert.deepStrictEqual(casts.at(-1), { id: bot.id, selfId: 1011, ctrl: false });
    now += 500;
    bot.hp = 100;
    const extra = actor(nextId++, { level: 60, flag: 1, hits: true, target: bot.id });
    World.insertUser(session(extra, { aiActive: false }));
    Threats.record(bot, extra, now);
    tick(healer);
    assert.deepStrictEqual(casts.at(-1), { id: extra.id, selfId: 1069, ctrl: true });
    const count = casts.length;
    tick(healer);
    assert.strictEqual(casts.length, count, 'do not spam a pending control every tick');
    now += 300;
    extra.effects.sleep = { key: 'sleep', type: 'debuff' };
    tick(healer);
    assert.deepStrictEqual(casts.at(-1), { id: enemy.id, selfId: 1206, ctrl: true }, 'Wind Shackle weakens the primary target');
}

// Both the asynchronous lookup and the native cast reserve the heal.
// Changing assist or ending PvP must preserve it.
{
    const { own, bot, enemy } = setup({ hp: 25 });
    const healers = [16, 30].map(classId => session(actor(nextId++, { classId }),
        { partyCompanion: true, followPlayerSession: own }));
    const [first, second] = healers;
    for (const healer of healers) {
        learn(healer.actor, 1011);
        World.insertUser(healer);
    }
    const claims = () => Snapshot.claims(healers.map(s => s.actor), now);
    Threats.record(bot, enemy, now);
    const start = casts.length;
    tick(first);
    const closer = actor(nextId++, { flag: 1 });
    World.insertUser(session(closer, { aiActive: false }));
    enemy.flag = 0;
    Threats.record(bot, closer, now);
    tick(first); tick(second);
    assert.strictEqual(first.lastPvpDecision.threatId, closer.id);
    assert.strictEqual(casts.length, start + 1);
    assert.deepStrictEqual(claims().map(c => [c.ability, c.targetId]), [['heal', bot.id]], 'changing focus preserves the request');
    first.actor.casts = true;
    const cast = { skill: first.actor.skillset.fetchSkill(1011), target: bot, landsAt: now + 2000 };
    first.actor.attack = { activeCast: cast, abortCast() { delete this.activeCast; } };
    now += 350;
    tick(first); tick(second);
    assert.strictEqual(first.actor.attack.activeCast, cast);
    assert.deepStrictEqual(claims().map(c => [c.ability, c.targetId]), [['heal', bot.id]]);
    assert.strictEqual(casts.length, start + 1, 'accepted cast replaces the request reservation');
    closer.flag = 0;
    tick(first);
    assert.strictEqual(first.actor.attack.activeCast, cast, 'end of PvP preserves friendly cast');
    first.actor.casts = false;
    delete first.actor.attack.activeCast;
    assert.deepStrictEqual(claims(), [], 'interrupted heals release immediately');
}

// A root prevents walking, not a usable ranged attack. The musician
// profile keeps dances, Ultimate Defense and its ordinary weapon swing.
for (const [classId, weapon, ranged] of [
    [2, 'Weapon.Dual', 6], [48, 'Weapon.DualFist', 54],
    [5, 'Weapon.Sword', 70], [34, 'Weapon.Dual', null]
]) {
    const { own, bot, enemy } = setup({ classId, level: 56, mp: 1000, charges: 5 });
    bot.fetchMaxMp = () => 1000;
    bot.skillset = new Skillset();
    bot.skillset.populateSnapshot(Profiles.skillRecordsFromTree(classId, 56));
    bot.backpack.fetchTotalWeaponKind = () => weapon;
    bot.effects.root = { key: 'root', type: 'debuff', stats: { immobile: true } };
    // This turn follows preparation, with buffs and dances still on reuse.
    bot.skillReuseUntil = new Map(Snapshot.kitFor(bot).skills.buff.map(skill => [skill.id, now + 60000]));
    const moves = [];
    bot.moveTo = ({ to }) => { moves.push(to); return { routeUsable: true }; };
    const act = () => { now += 500; return pvp(own, enemy); };
    enemy.x = 350;
    if (ranged) {
        assert.strictEqual(act().action, 'cast', 'ranged counterattack for class ' + classId);
        assert.deepStrictEqual(casts.at(-1), { id: enemy.id, selfId: ranged, ctrl: true });
    } else assert.strictEqual(act().action, 'wait');
    if (classId === 2) {
        bot.charges = 0;
        assert.strictEqual(act().action, 'wait', 'Sonic Blaster requires a charge');
        bot.charges = 5; bot.mp = 0;
        assert.strictEqual(act().action, 'wait', 'no attack without MP');
        bot.mp = 1000; bot.backpack.fetchTotalWeaponKind = () => 'Weapon.Dagger';
        assert.strictEqual(act().action, 'wait', 'Sonic Blaster requires a compatible weapon');
        bot.backpack.fetchTotalWeaponKind = () => weapon;
        bot.skillReuseUntil.set(6, now + 1000);
        assert.strictEqual(act().action, 'wait', 'cooldown prevents a ranged counterattack');
    }
    enemy.x = 950;
    const before = [attacks.length, casts.length];
    assert.strictEqual(act().action, 'wait', 'no unreachable swing or spell while rooted');
    assert.deepStrictEqual([attacks.length, casts.length], before);
    enemy.x = 25;
    const close = act();
    if (ranged) {
        assert.strictEqual(close.action, 'cast');
        assert(bot.skillset.fetchSkill(casts.at(-1).selfId).fetchDistance() <= 50, 'keep melee priority up close');
    } else {
        assert.strictEqual(close.action, 'basic_attack');
        assert.strictEqual(attacks.at(-1), enemy.id);
    }
    assert.strictEqual(moves.length, 0);
    delete bot.effects.root;
    enemy.x = 950;
    assert.strictEqual(act().action, 'reposition', 'a mobile fighter can approach before attacking');
    assert.strictEqual(moves.length, 1);
    assert(moves[0].locX > 0 && moves[0].locX <= enemy.x);
}

{
    const { own, bot, enemy } = setup();
    const bishop = session(actor(nextId++, { classId: 16, level: 56, party: { partyId: 1 } }),
        { partyCompanion: true, followPlayerSession: own });
    learn(bishop.actor, 1177);
    World.insertUser(bishop);
    Threats.record(bot, enemy, now);
    const sent = [];
    const act = () => Defense.tick(bishop, bishop.actor, {
        skillExec: (_s, _b, data) => sent.push(data.selfId), attackExec: () => sent.push('attack')
    }, BotAI, { now, rng: () => 0.99 });
    act();
    assert.strictEqual(bishop.lastCombatDecision.action, 'wait');
    bot.dead = true;
    act();
    assert.deepStrictEqual(sent, [1177], 'the only survivor may use solo attacks');
    assert.strictEqual(bishop.lastCombatDecision.mode, 'solo_pvp');
    bot.dead = false;
    now += 500;
    act();
    assert.strictEqual(sent.length, 1, 'stop attacking when the leader returns');
    assert.strictEqual(bishop.lastCombatDecision.mode, 'party_pvp');
    assert.strictEqual(bishop.lastCombatDecision.action, 'wait');
    bishop.actor.effects.silence = { key: 'silence', type: 'debuff' };
    Object.assign(enemy, { hits: true, target: bishop.actor.id, classId: 13, x: 550 });
    const escape = [];
    bishop.actor.moveTo = ({ to, previewOnly }) => {
        if (!previewOnly) escape.push(to);
        return { routeUsable: true, routedTo: to, route: [to] };
    };
    act();
    assert.strictEqual(bishop.lastCombatDecision.action, 'retreat');
    assert(escape[0].locX < 0 && escape[0].locX >= -550, 'retreat from ranged pressure inside the support leash');
    assert.deepStrictEqual(sent, [1177]);
}

// Exercise the real skill tree in both orders. Damage skills can justify
// movement, but a root on its own cannot trigger a chase.
for (const reverse of [false, true]) {
    const { own, bot, enemy } = setup({ classId: 17, level: 56, mp: 1000 });
    bot.fetchMaxMp = () => 1000;
    bot.skillset = new Skillset();
    const records = Profiles.skillRecordsFromTree(17, 56);
    bot.skillset.populateSnapshot(reverse ? records.reverse() : records);
    Object.assign(enemy, { classId: 20, x: 650, moving: true, target: bot.id });
    const plan = () => LiveCombat.plan(own, { pvp: true, target: enemy, now }).command;
    assert.notStrictEqual(plan().ability, 'control', 'no chase to apply a root');
    enemy.x = 600;
    enemy.effects.root = { key: 'root', type: 'debuff' };
    assert.notStrictEqual(plan().ability, 'control', 'skip existing root and never sleep focus');
    enemy.effects = {};
    enemy.moving = false;
    assert.notStrictEqual(plan().ability, 'control', 'no root on stationary melee or irrelevant curse');
    enemy.moving = true;
    assert.strictEqual(pvp(own, enemy).skillId, 1201);
    assert.strictEqual(casts.at(-1).selfId, 1201);
    const archer = session(actor(nextId++, { classId: 9 }));
    learn(archer.actor, 101);
    archer.actor.backpack.fetchTotalWeaponKind = () => 'Weapon.Bow';
    const shot = () => LiveCombat.plan(archer, { pvp: true, target: enemy, now, members: [own, archer] }).command;
    assert.notStrictEqual(shot().reason, 'interrupt_cast', 'no routine interrupt during pending Dryad Root');
    now += 300;
    assert.notStrictEqual(plan().skillId, 1201, 'no repeated root after lookup');
    enemy.effects.resist_shock = { key: 'resist_shock', type: 'buff', level: 4 };
    enemy.target = archer.actor.id;
    assert.notStrictEqual(shot().reason, 'interrupt_cast');
    enemy.casts = true;
    assert.strictEqual(pvp(archer, enemy, { members: [own, archer] }).reason, 'interrupt_cast');
    assert.strictEqual(casts.at(-1).selfId, 101);
}

{
    const { own, bot, enemy } = setup({ classId: 13 });
    learn(bot, 1069, 1064);
    const extra = actor(nextId++, { classId: 16, casts: true, x: 600, target: bot.id });
    const act = () => pvp(own, enemy, { enemies: [extra] });
    assert.strictEqual(act().reason, 'interrupt_cast');
    assert.deepStrictEqual(casts.at(-1), { id: extra.id, selfId: 1064, ctrl: true });
    now += 300;
    extra.casts = false; extra.hits = true;
    assert.strictEqual(act().skillId, 1069);
    assert.deepStrictEqual(casts.at(-1), { id: extra.id, selfId: 1069, ctrl: true });
    const peer = session(actor(nextId++, { x: 600 }));
    const peerAttack = () => LiveCombat.plan(peer, { pvp: true, members: [own, peer], target: extra, now }).command;
    assert.strictEqual(peerAttack().action, 'wait', 'pending sleep protects the target from a party swing');
    bot.casts = true;
    bot.attack = { activeCast: { skill: bot.skillset.fetchSkill(1069), target: extra, landsAt: now + 2000 } };
    now += 900;
    assert(Threats.protectedTarget(own, extra, now), 'cast protects beyond lookup');
    assert.strictEqual(peerAttack().action, 'wait');
    bot.casts = false;
    delete bot.attack.activeCast;
    assert(!Threats.protectedTarget(own, extra, now), 'resist releases the target');
    assert.strictEqual(peerAttack().action, 'basic_attack');
    assert.strictEqual(act().action, 'wait', 'caster still backs off');
}

{
    const Retreat = invoke('GameServer/Bot/AI/BotRetreatPlanner');
    const saved = Retreat.retreat;
    Retreat.retreat = () => ({ safe: false });
    try {
        for (const count of [2, 8]) {
            const { own, bot, enemy } = setup({ classId: 9 });
            own.coldLifeState = { party: { partyId: 'auto', leaderId: bot.id } };
            const peer = session(actor(nextId++, { classId: 17 }), { coldLifeState: own.coldLifeState });
            World.insertUser(peer);
            World.refreshPartyMemberships([own, peer]);
            const enemies = [enemy];
            while (enemies.length < count) {
                const other = actor(nextId++, { flag: 1 });
                World.insertUser(session(other, { aiActive: false }));
                enemies.push(other);
            }
            own.pvpAggressors = new Map(enemies.map(e => [e.id, { at: now, victimId: bot.id }]));
            tick(own);
            if (count === 2) {
                assert.strictEqual(own.pvpDefense.action, 'fight');
                peer.actor.dead = true;
                tick(own);
                assert.deepStrictEqual(own.pvpDefense.reasons, ['party_losses']);
            } else assert.deepStrictEqual(own.pvpDefense.reasons, ['outnumbered']);
            assert.strictEqual(own.pvpDefense.action, 'flee');
        }
    } finally { Retreat.retreat = saved; }
}

// PvP consumes successive owned potions, including quick healing under HoT;
// cooldowns, empty inventory, and active HoT remain enforced. A second bottle
// on the same target is no longer capped: the potion HoT and the item reuse
// limit it (E70).
{
    const { own, bot, enemy } = setup({ hp: 20 });
    const amount = new Map([[1060, 4]]);
    const bottles = [];
    bot.backpack.fetchItemFromSelfId = id => amount.has(id) && {
        fetchAmount: () => amount.get(id), fetchId: () => 10000 + id
    };
    bot.backpack.buildItemSkill = row => ({ fetchSelfId: () => row.skillId, fetchSemantic: () => ({}) });
    bot.backpack.useItem = (session, itemId) => {
        assert.strictEqual(session, own);
        const id = itemId - 10000;
        assert(amount.get(id) > 0);
        amount.set(id, amount.get(id) - 1);
        bottles.push(id);
    };
    const potion = () => pvp(own, enemy).itemId;
    assert.strictEqual(potion(), 1060);
    assert.strictEqual(potion(), 1060, 'no per-target cap on a second bottle');
    assert.strictEqual(potion(), 1060);
    const skillId = invoke('GameServer/Items/C4ItemSkills').resolve(1060).skillId;
    bot.skillReuseUntil = new Map([[skillId, now + 500]]);
    assert.strictEqual(potion(), undefined);
    assert.strictEqual(amount.get(1060), 1);
    now += 500;
    assert.strictEqual(potion(), 1060);
    assert.strictEqual(potion(), undefined, 'empty inventory');
    amount.set(1060, 2);
    bot.effects.healing_potion = { key: 'healing_potion', expiresAt: now + 10000 };
    assert.strictEqual(potion(), undefined, 'do not refresh an active healing potion');
    amount.set(1540, 2);
    assert.strictEqual(potion(), 1540);
    assert.deepStrictEqual(bottles, [1060, 1060, 1060, 1060, 1540]);
}

{
    const { own, bot, enemy } = setup();
    invoke('GameServer/Bot/AI/BotChatterBudget').reset();
    Threats.record(bot, enemy, now); tick(own);
    assert.strictEqual(own.packets.at(-1).kind, 0, 'threats must be local, including companions');
    const count = own.packets.length;
    tick(own); assert.strictEqual(own.packets.length, count);
    Defense.clear(own); own.nextPvpChatAt = 0;
    tick(own, () => 0);
    assert(globals.includes(enemy.id));
    enemy.x = 99999;
    assert.strictEqual(Threats.record(bot, enemy, now), false);
    tick(own); assert.strictEqual(own.pvpDefense, undefined);
    enemy.x = 0; enemy.session.arenaDuelId = 'test';
    assert.strictEqual(Threats.record(bot, enemy, now), false);
    delete enemy.session.arenaDuelId;
    Threats.record(bot, enemy, now);
    now += Threats.MEMORY_MS + 1;
    assert.strictEqual(tick(own), false);
}

// Native landing guards distinguish harmful actions from friendly support.
{
    now = Date.now();
    const { own, bot, enemy, attacker } = setup();
    const Attack = invoke('GameServer/Actor/Attack');
    const attack = new Attack();
    const marker = invoke('GameServer/Actor/PvpFlag');
    const mark = marker.mark;
    let flagged = 0;
    marker.mark = (_session, actor) => { actor.flag = 1; flagged++; };
    enemy.flag = 0;
    assert.strictEqual(attack.recordPlayerAggression(attacker, enemy, bot), true);
    assert(own.pvpAggressors.has(enemy.id), 'a missed hit or resisted control still alerts the victim party');
    // C4 updatePvPStatus: the attack's start flags the acting player, a
    // summon's or pet's owner, unless the target has karma.
    assert.strictEqual(marker.attack(attacker, enemy, bot), true);
    assert.strictEqual(flagged, 1, 'an attack on a white character flags the aggressor');
    const pet = { fetchKind: () => 'Pet', fetchIsSummon: () => true, fetchOwnerId: () => enemy.id, fetchId: () => 100001 };
    assert.strictEqual(marker.attack(attacker, pet, bot), true);
    assert.strictEqual(flagged, 2, 'a pet\'s attack flags its owner');
    bot.karma = 500;
    assert.strictEqual(marker.attack(attacker, enemy, bot), false);
    assert.strictEqual(marker.attack(attacker, pet, bot), false);
    assert.strictEqual(flagged, 2, 'an attack on a character with karma flags nobody');
    bot.karma = 0;
    const questMonster = { fetchKind: () => 'Monster', fetchOwnerId: () => enemy.id, fetchId: () => 100002 };
    assert.strictEqual(marker.attack(attacker, questMonster, bot), false, 'an owned quest monster is not its owner\'s summon');
    ReceivedHit(attacker, bot, 1, { source: pet });
    tick(own);
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), false);
    enemy.flag = 0;
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), true, 'cancel already queued damage when the enemy goes white');
    learn(bot, 1011);
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy, bot.skillset.fetchSkill(1011)), false,
        'a friendly support cast is not subject to hostile target checks');
    enemy.flag = 1; enemy.x = 99999;
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), true);
    enemy.x = 0; attacker.partyCompanion = true; attacker.followPlayerSession = own;
    assert.strictEqual(attack.blockedPvpDefense(own, bot, enemy), true, 'a new party member is no longer an enemy');
    marker.mark = mark;
}

// The real hot dispatcher intercepts rest before the ordinary state handler.
{
    const { own, bot, enemy } = setup({ seated: true }, 'resting');
    Threats.record(bot, enemy);
    const lod = invoke('GameServer/Bot/AI/HotActorLodPolicy');
    const refresh = lod.shouldRefreshStatus;
    const executor = invoke('GameServer/Bot/CombatAI/execution/LiveExecutor');
    const combat = executor.execute;
    lod.shouldRefreshStatus = () => false;
    executor.execute = (s, a, _generics, command, context) => combat(s, a, generics, command, context);
    BotAI.tick(own);
    assert.strictEqual(own.pvpDefense.action, 'fight');
    assert.strictEqual(bot.seated, false);
    clearTimeout(bot.postureTimer); bot.state.setAnimated(false);
    BotAI.tick(own);
    assert.strictEqual(own.currentTargetId, enemy.id);
    assert.strictEqual(own.pvpDefense.action, 'fight');
    lod.shouldRefreshStatus = refresh;
    executor.execute = combat;
}
// A state that throws on every hot tick gets the cold step's answer (BotFaultHold): each fault
// is counted (the first logged with its stack) and holds the state off longer, 1 s, 5 s, 30 s,
// 2 min; at the fifth in a row the bot leaves that plan for its own, which runs at once, and its
// held decision is taken again. A state tick that returns ends the run.
{
    const { own } = setup({}, 'resting');
    const FailureLog = invoke('FailureLog');
    const DecisionEvents = invoke('GameServer/Bot/AI/DecisionEvents');
    const Resting = invoke('GameServer/Bot/AI/States/RestingState');
    const Hunting = invoke('GameServer/Bot/AI/States/HuntingState');
    const lod = invoke('GameServer/Bot/AI/HotActorLodPolicy');
    const Upgrade = invoke('GameServer/Bot/AI/BotEquipmentUpgrade');
    const saved = { tick: Resting.tick, hunt: Hunting.tick, refresh: lod.shouldRefreshStatus, warn: utils.infoWarn,
        upgrade: Upgrade.applyBestUpgrades, now: Date.now };
    const count = site => FailureLog.snapshot()?.[site] || 0;
    const logged = [], before = count('ai.state.resting'), leftBefore = count('ai.state_left');
    let clock = saved.now(), restTicks = 0, huntTicks = 0;
    try {
        Date.now = () => clock;
        Upgrade.applyBestUpgrades = () => {};
        Resting.tick = () => { restTicks++; throw new TypeError('resting state broken'); };
        Hunting.tick = () => { huntTicks++; };
        lod.shouldRefreshStatus = () => false;
        utils.infoWarn = (...line) => { if (line.join(' ').includes('ai.state.resting')) logged.push(line.join(' ')); };
        BotAI.tick(own); BotAI.tick(own); BotAI.tick(own);
        assert.strictEqual(restTicks, 1, 'a state that threw is held off, not run on the next ticks');
        assert.strictEqual(count('ai.state.resting') - before, 1, 'the fault is counted');
        assert.strictEqual(logged.length, before ? 0 : 1, 'only the first failing tick is logged');
        if (!before) assert.match(logged[0], /resting state broken/);
        for (const hold of [1000, 5000, 30000]) {
            clock += hold - 1; BotAI.tick(own);
            clock += 1; BotAI.tick(own);
        }
        assert.strictEqual(restTicks, 4, 'each fault in a row holds the state longer: 1 s, 5 s, 30 s');
        assert.strictEqual(own.plan, 'resting', 'four faults in a row keep the plan');
        clock += 120000; BotAI.tick(own);
        assert.strictEqual(restTicks, 5);
        assert.strictEqual(count('ai.state.resting') - before, 5, 'every fault is counted');
        assert.strictEqual(own.plan, 'hunting', 'the fifth fault in a row leaves the plan for the bot\'s own');
        assert.strictEqual(count('ai.state_left') - leftBefore, 1, 'leaving the plan is counted');
        assert(invoke('GameServer/Bot/Situations').woken({ woken: 0, ...DecisionEvents.statsFor(own) }, 'build'), 'the held decision is taken again');
        BotAI.tick(own);
        assert.strictEqual(huntTicks, 1, 'the bot\'s own plan runs at once');
        assert.strictEqual(own.stateFault, null, 'a state tick that returns ends the run');
    } finally {
        Resting.tick = saved.tick; Hunting.tick = saved.hunt; lod.shouldRefreshStatus = saved.refresh;
        utils.infoWarn = saved.warn; Upgrade.applyBestUpgrades = saved.upgrade; Date.now = saved.now;
    }
}
{
    const { own, bot, enemy } = setup();
    own.coldLifeState = { party: { partyId: 'background_test', leaderId: bot.id } };
    const ally = session(actor(nextId++), { coldLifeState: { party: { partyId: 'background_test', leaderId: bot.id } } });
    World.insertUser(ally);
    Threats.record(bot, enemy, now);
    tick(ally);
    assert.strictEqual(ally.currentTargetId, enemy.id, 'materialized autonomous party members also defend one another');
    assert.strictEqual(Threats.record(bot, ally.actor, now), false);
}
{
    const { own, enemy, attacker } = setup();
    const config = invoke('GameServer/Bot/Population/PopulationConfig');
    const enabled = config.globalChatEnabled;
    config.globalChatEnabled = true;
    GlobalChat.reset();
    invoke('GameServer/Bot/AI/BotChatterBudget').reset();
    const received = [];
    attacker.socket = { write() {} };
    attacker.dataSendToMe = packet => received.push(packet);
    assert.strictEqual(originalAnnounce(own, enemy, now), true);
    assert.strictEqual(received[0].kind, 1);
    assert(received[0].text.includes(enemy.fetchName()));
    assert.strictEqual(originalAnnounce(own, enemy, now + 1), false, 'global complaints obey the shared traffic budget');
    config.globalChatEnabled = enabled;
    GlobalChat.reset();
}

{
    const { bot, own, enemy, attacker } = setup({ hp: 10, flag: 1 });
    const Generics = invoke(path.actor), Database = invoke('Database');
    const saved = { die: Generics.die, update: Database.updateCharacterPvpPkKarma,
        userInfo: Response.userInfo, charInfo: Response.charInfo, relation: Response.relationChanged };
    try {
        Generics.die = (_session, victim) => { victim.dead = true; };
        // The tally's write fails: the fight still settles, the lost write is counted (status swallowed=).
        karmaWritesLost = invoke('FailureLog').snapshot()?.['db.write:character_karma'] || 0;
        Database.updateCharacterPvpPkKarma = () => Promise.reject(new Error('disk I/O error'));
        Response.userInfo = Response.charInfo = Response.relationChanged = () => Buffer.alloc(0);
        own.dataSendToMe = attacker.dataSendToMe = () => {};
        enemy.fetchPvp = enemy.fetchPk = () => 0;
        enemy.setPvp = enemy.setPk = enemy.setKarma = () => {};
        bot.setPvpFlag = flag => { bot.flag = flag; };
        ReceivedHit(attacker, bot, 20);
        assert(bot.dead);
        const events = [...invoke('GameServer/Social/InteractionMemoryRuntime').events.pending.values()]
            .filter(e => e.sourceId === bot.id && e.targetId === enemy.id);
        assert.deepStrictEqual(events.map(e => e.type), ['attacked', 'killed'],
            'fatal native damage records both the attack episode and death before corpse cleanup');
    } finally {
        Generics.die = saved.die; Database.updateCharacterPvpPkKarma = saved.update;
        Response.userInfo = saved.userInfo; Response.charInfo = saved.charInfo; Response.relationChanged = saved.relation;
    }
}
utils.isInPeaceZone = originalPeace;
BotAI.promoteForPlayerInteraction = originalPromote;
Response.speak = originalSpeak;
GlobalChat.announceAttack = originalAnnounce;
// The tally write's rejection settled before this microtask.
queueMicrotask(() => {
    assert.strictEqual(invoke('FailureLog').snapshot()['db.write:character_karma'] - karmaWritesLost, 1, 'a failed PvP tally write is counted');
    console.log('Bot PvP defense checks passed');
});
