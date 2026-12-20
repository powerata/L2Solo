'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
const Skill = invoke('GameServer/Model/Skill');
const Live = invoke('GameServer/Bot/CombatAI/LiveCombat');
const LiveCasts = invoke('GameServer/Bot/CombatAI/input/LiveCasts');
const Automation = invoke('GameServer/Automation');
const Tracker = invoke('GameServer/Bot/AI/HotPartyCastTracker');
const Geodata = invoke('GameServer/Geodata/GeodataEngine');
const World = invoke('GameServer/World/World');

function skill(selfId, mp, hp = 0) {
    return new Skill({ selfId, level: 1, passive: false, spell: true, hp, mp,
        hitTime: 1000, distance: 900, power: 80 });
}

function member(id, classId, skills = []) {
    const actor = {
        hp: 1000, mp: 1000, x: 0, skillReuseUntil: new Map(),
        fetchId: () => id, fetchSelfId: () => id, fetchClassId: () => classId, fetchLevel: () => 55,
        fetchName: () => 'member_' + id,
        fetchHp: () => actor.hp, fetchMaxHp: () => 1000, fetchMp: () => actor.mp, fetchMaxMp: () => 1000,
        fetchLocX: () => actor.x, fetchLocY: () => 0, fetchLocZ: () => 0, fetchDestId: () => actor.dest,
        fetchCollectiveMAtk: () => 400, fetchCollectiveMDef: () => 200, fetchCollectiveCastSpd: () => 333,
        fetchCollectivePAtk: () => 200, fetchCollectivePDef: () => 100,
        canUseSkill: (s, now) => !(actor.skillReuseUntil.get(s.fetchSelfId()) > now),
        setDestId(id) { actor.dest = id; }, fetchMostHated: () => null, select: ({ id }) => { actor.dest = id; },
        unselect: () => { actor.dest = null; }, isDead: () => actor.hp <= 0,
        backpack: { fetchTotalWeaponKind: () => 'Weapon.Blunt', fetchEquippedArmors: () => [], fetchItems: () => [] },
        skillset: { skills, fetchSkill: id => skills.find(s => s.fetchSelfId() === id) },
        automation: { abortAll() {}, replenishVitals() { actor.regenerating = true; } },
        state: {
            fetchHits: () => !!actor.hits, setHits(v) { actor.hits = v; },
            fetchCasts: () => false, fetchTowards: () => false, fetchDead: () => false,
            fetchSeated: () => !!actor.seated, setSeated(v) { actor.seated = v; },
            fetchPickinUp: () => false, fetchAnimated: () => false, setAnimated() {}
        }
    };
    actor.session = { actor, botSession: true, dataSendToMeAndOthers() {} };
    return actor.session;
}

const casts = [];
const Generics = {
    skillExec(_session, _actor, data) { casts.push(data); },
    attackExec() { assert.fail('a recovering mage must not start a melee attack'); }
};
const tank = member(1, 5, [skill(28, 20)]);
const heal = member(2, 16, [skill(1218, 120), skill(1219, 1)]);
heal.partyCompanion = true;
const se = member(3, 43, [skill(1013, 50), skill(1217, 100)]);
const ee = member(4, 30, [skill(1217, 100)]);
const boss = member(90, 0).actor;
boss.fetchIsRaidBoss = () => true;
boss.x = 600;
boss.dest = tank.actor.fetchId();
const add = member(91, 0).actor;
const plan = { boss, minions: [add] };
const context = { owner: tank, tank: tank.actor, target: boss, raidPlan: plan, members: [] };
let now = Date.now();
const turn = (session, options = context) => Live.plan(session, { ...options, now });
const peek = (session, options) => turn(session, options).command;
const tick = (session, options, generics = Generics) => {
    now += 1000;
    const next = turn(session, options);
    Live.submit(session, generics, next);
    return next.command;
};
const Snapshot = invoke('GameServer/Bot/CombatAI/input/LiveSnapshot');
const Executor = invoke('GameServer/Bot/CombatAI/execution/LiveExecutor');
const original = { approach: Automation.needsGeodataApproach, height: Geodata.getHeight, nearby: World.fetchNpcsInRadius };
const actors = [];
try {
    Automation.needsGeodataApproach = () => false;
    Geodata.getHeight = (_x, _y, z) => z;
    World.fetchNpcsInRadius = () => [];
    for (const [classId, nuke] of [[40, 1239], [13, 1148]]) {
        const mage = member(classId, classId, [skill(nuke, 50), skill(1159, 40), skill(1157, 0, 150)]);
        const bot = mage.actor;
        actors.push(bot);
        const members = context.members = [tank, heal, mage, ee];
        bot.mp = 500;
        bot.hp = 600;
        tick(mage);
        assert.deepEqual(casts.pop(), { id: classId, selfId: 1157, ctrl: false });
        assert.equal(mage.lastCombatDecision.intent, 'prepare_cdl');
        assert.equal(LiveCasts.latest(bot, now).target.deref(), bot);
        assert.equal(peek(mage).reason, 'committed', 'a dispatched action occupies the native lookup slot');
        assert.notEqual(peek(heal).ability, 'heal');
        tank.actor.hp = 700;
        tick(heal);
        assert.equal(casts.pop().selfId, 1218, 'a cheap group heal would undo a safe Death Link setup');
        tank.actor.hp = 1000;
        bot.hp = 210;
        bot.backpack.fetchItemFromSelfId = id => id === 1540 ? { fetchAmount: () => 1 } : null;
        bot.backpack.buildItemSkill = row => skill(row.skillId, 0);
        bot.backpack.useItem = () => assert.fail('a potion must not undo the sacrifice');
        assert(Snapshot.unit(bot, now).potions.some(potion => potion.id === 1540));
        tick(mage);
        assert.equal(casts.pop().selfId, 1159, 'the real attack selector receives the low-HP strategy');
        assert.equal(mage.lastCombatDecision.intent, 'maintain_cdl');
        delete bot.backpack.fetchItemFromSelfId;
        bot.skillReuseUntil.set(1157, now + 5000);
        bot.mp = 10;
        tick(mage);
        assert(bot.seated && bot.regenerating);
        assert.equal(mage.lastCombatDecision.action, 'sit');
        bot.skillReuseUntil.clear();
        bot.hp = 420;
        bot.mp = 80;
        tick(mage);
        assert(bot.seated && !casts.length, 'enough mana for one spell does not wake a resting mage');
        add.dest = classId;
        tick(mage);
        assert(!bot.seated, 'an add on the mage breaks rest');
        tick(heal);
        assert.equal(casts.pop().id, classId);
        assert(LiveCasts.pending(heal.actor, now));
        assert.notEqual(peek(ee).ability, 'heal', 'a pending heal reserves its patient');
        const active = { skill: heal.actor.skillset.fetchSkill(1218), target: bot, landsAt: now + 1500 };
        heal.actor.attack = { activeCast: active };
        heal.actor.state.fetchCasts = () => true;
        now += 500;
        assert(!LiveCasts.pending(heal.actor, now));
        assert.equal(Snapshot.claims([heal.actor], now)[0].targetId, classId);
        assert.notEqual(peek(ee).ability, 'heal', 'the native cast still owns that patient after lookup');
        heal.actor.state.fetchCasts = () => false;
        delete heal.actor.attack;
        assert.equal(peek(ee).patientId, classId, 'an aborted cast releases its claim');
        add.dest = null;
        assert.notEqual(peek(heal).ability, 'heal', 'a new turn recomputes the hold after the threat leaves');

        // A direct player order dispatches a requested heal through its native
        // executor, without requiring the automatic party planner to pick it.
        mage.botSession = false;
        assert(Executor.requestHeal(heal, heal.actor, Generics, bot, active.skill));
        assert.equal(casts.pop().id, classId);
        mage.botSession = true;
        now += 1000;
        tank.actor.mp = 39;
        assert.equal(peek(se, { ...context, members: [...members, se] }).targetId, tank.actor.fetchId(),
            'the tank has less than two taunts');
        bot.mp = 0;
        bot.skillReuseUntil.set(1157, now + 5000);
        tick(mage);
        assert(bot.seated, 'safe rest is possible while the tank recovers MP');
        tank.actor.mp = 40;
        tick(mage);
        assert(bot.seated, 'rest survives a newly restored taunt reserve');
        assert.notEqual(peek(heal).ability, 'heal');
        boss.dest = ee.actor.fetchId();
        assert.equal(peek(heal).patientId, classId, 'aggro loss releases healing');
        tick(mage);
        assert(!bot.seated, 'a boss leaving the tank breaks rest before any new attack');
        boss.dest = tank.actor.fetchId();
        tank.actor.hp = 0;
        assert.equal(peek(heal).patientId, classId, 'a dead tank cannot secure a low-HP strategy');
        tank.actor.hp = 1000;
        tank.actor.mp = 1000;
        assert.equal(peek(heal, { mode: 'party_pvp', members, target: add }).patientId, classId,
            'PvP immediately releases healing');
        assert.equal(peek(heal, { mode: 'party_pve', members, target: add }).patientId, classId,
            'a new encounter inherits no hold');
        bot.hp = 700;
        bot.mp = 80;
        bot.skillReuseUntil.clear();
        const mob = member(92, 0).actor;
        tick(mage, { target: mob });
        assert.equal(casts.pop().selfId, 1157, 'ordinary safe PvE can use BTM');
        now += 1000;
        mob.dest = classId;
        assert.equal(peek(mage, { target: mob }).action, 'retreat', 'direct pressure cancels BTM');
    }

    const necro = member(55, 13, [skill(1159, 40), skill(1157, 0, 150)]);
    let selfCast;
    necro.actor.dest = boss.fetchId();
    necro.actor.attack = { remoteHit(session, target, skill) { selfCast = { session, target, skill }; } };
    context.members = [tank, necro];
    const conversion = tick(necro, context, { skillExec: invoke('GameServer/Actor/Generics/SkillExec') });
    assert.equal(conversion.ability, 'btm', 'a necromancer without bones may prepare Death Link even at full MP');
    assert.equal(selfCast.target, necro.actor);
    assert.equal(selfCast.skill.fetchSelfId(), 1157);
    assert.equal(necro.actor.dest, boss.fetchId(), 'a native self cast keeps the boss selected');

    for (const [classId, nuke] of [[12, 1230], [27, 1235]]) {
        const session = member(classId, classId, [skill(nuke, 50)]);
        actors.push(session.actor);
        context.members = [tank, session];
        session.actor.mp = 0;
        tick(session);
        assert(session.actor.seated);
        session.actor.mp = 999;
        tick(session);
        assert(session.actor.seated, 'a long fight requires twenty more nukes');
        session.actor.mp = 1000;
        tick(session);
        assert(!session.actor.seated);
        boss.hp = 90;
        session.actor.mp = 0;
        tick(session);
        session.actor.mp = 499;
        tick(session);
        assert(session.actor.seated);
        session.actor.mp = 500;
        tick(session);
        assert(!session.actor.seated, 'ten nukes suffice below ten percent boss HP');
        boss.hp = 1000;
    }

    const solo = member(61, 27, [skill(1235, 50)]);
    const wizard = solo.actor;
    actors.push(wizard);
    const pursuer = member(94, 0).actor;
    pursuer.hp = 1;
    pursuer.x = 20;
    const moves = [];
    wizard.moveTo = ({ to, previewOnly }) => previewOnly ? { routeUsable: true, routedTo: to } : moves.push(to);
    wizard.mp = 0;
    wizard.hits = true;
    const soloTick = () => tick(solo, { target: pursuer });
    assert.equal(soloTick().reason, 'committed');
    wizard.hits = false;
    soloTick();
    assert(wizard.seated && !wizard.hits, 'a mage with no MP sits after its previous swing ends');
    pursuer.dest = wizard.fetchId();
    soloTick();
    assert(!wizard.seated);
    soloTick();
    assert.equal(solo.lastCombatDecision.action, 'retreat');
    assert(moves[0].locX < 0, 'an attacker at point blank makes the mage move away');
    soloTick();
    assert.equal(moves.length, 1, 'never restart a retreat on every tick');
    wizard.mp = 1000;
    pursuer.dest = null;
    wizard.effects = { silence: { key: 'silence', type: 'debuff' } };
    soloTick();
    soloTick();
    assert(wizard.seated, 'silence does not produce stand/sit loops at full MP');
    delete wizard.effects.silence;
    soloTick();
    soloTick();
    assert.equal(casts.pop().selfId, 1235, 'the point-blank finish remains a spell');
    context.members = [tank, solo];
    wizard.mp = 0;
    solo.lastCasterRetreatAt = undefined;
    boss.dest = wizard.fetchId();
    tick(solo);
    assert(!wizard.hits && !wizard.seated && moves.length === 2, 'the raid caster withdraws from the boss');
    boss.dest = tank.actor.fetchId();

    const destroyer = member(46, 46, [skill(121, 10), skill(176, 20), skill(139, 20)]);
    destroyer.actor.hp = 280;
    context.members = [tank, heal, destroyer];
    assert.notEqual(peek(heal).ability, 'heal');
    tick(destroyer);
    assert.equal(casts.pop().selfId, 176, 'Frenzy precedes Battle Roar');
    const second = member(93, 0).actor;
    plan.minions.push(second);
    add.dest = second.dest = destroyer.actor.fetchId();
    assert.equal(peek(heal).patientId, 46, 'two active attackers release healing');
    tick(destroyer);
    assert.equal(casts.pop().selfId, 121, 'a critical self-heal wins once the safe sacrifice ends');
    destroyer.actor.skillReuseUntil.set(121, now + 5000);
    tick(destroyer);
    assert.equal(casts.pop().selfId, 139, 'use Guts when two adds attack and Battle Roar is on cooldown');
    add.dest = second.dest = tank.actor.fetchId();
    tick(destroyer, { mode: 'party_pve', target: add, enemies: [second], members: context.members });
    assert.equal(casts.pop().selfId, 176, 'two NPCs on the tank do not require Guts on the damage dealer');
    destroyer.actor.state.fetchCasts = () => true;
    destroyer.actor.attack = { activeCast: { skill: destroyer.actor.skillset.fetchSkill(176),
        target: destroyer.actor, landsAt: now + 1000 } };
    assert.notEqual(peek(heal).ability, 'heal', 'Frenzy is already starting');
    assert.equal(peek(heal, { mode: 'party_pvp', target: add, members: context.members }).patientId, 46,
        'PvP releases an in-progress PvE activation');
    destroyer.actor.state.fetchCasts = () => false;
    destroyer.actor.skillReuseUntil.set(176, now + 5000);
    assert.equal(peek(heal).patientId, 46, 'a cooldown cannot indefinitely block heals');

    const dd = member(60, 12, [skill(1230, 30)]);
    const link = skill(1159, 40);
    const fatal = new Skill({ selfId: 314, level: 1, spell: false, power: 100 });
    const fullHpDamage = Tracker.expectedDamage(dd.actor, boss, link);
    assert(fullHpDamage > 0);
    assert.equal(Tracker.expectedDamage(dd.actor, boss, fatal), 0);
    dd.actor.hp = 150;
    assert(Tracker.expectedDamage(dd.actor, boss, link) > fullHpDamage);
    assert(Tracker.expectedDamage(dd.actor, boss, fatal) > 0);
    tank.actor.mp = 39;
    heal.actor.mp = 220;
    ee.actor.mp = 50;
    dd.actor.mp = 0;
    const members = [dd, ee, heal, tank, se];
    assert.equal(peek(se, { ...context, members }).skillId, 1217, 'emergency healing takes priority over Recharge');
    dd.actor.hp = 1000;
    for (const expected of [tank, heal, ee, dd]) {
        assert.equal(tick(se, { ...context, members }).skillId, 1013);
        assert.equal(casts.pop().id, expected.actor.fetchId(), 'restore taunts, Bishop, secondary healer, then DD');
        expected.actor.mp = 1000;
    }
    console.log('Live combat resources, native skill dispatch, healing and Recharge checks passed');
} finally {
    for (const actor of actors) clearTimeout(actor.postureTimer);
    Automation.needsGeodataApproach = original.approach;
    Geodata.getHeight = original.height;
    World.fetchNpcsInRadius = original.nearby;
}

