const assert = require('node:assert/strict');
require('../src/Global');
invoke('GameServer/DataCache').init({ validate: false });
const Profiles = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Choices = require('./helpers/attackDecision');
const Utility = invoke('GameServer/Bot/AI/BotCombatUtility');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const Selection = invoke('GameServer/Bot/CombatAI/profiles/Professions');
const Allowed = invoke('GameServer/Bot/CombatAI/AllowedActions');
const ClassPolicy = invoke('GameServer/Bot/AI/BotClassPolicy');
const Progression = invoke('GameServer/ClassProgression');
const Skillset = invoke('GameServer/Actor/Skillset');

const now = 12345;
const mob = { maxHp: 5000, pDef: 400, mDef: 300, vulnerabilities: {} };
const bones = { 2508: { amount: 1 } };

// Each class, including the third transfers, must have an explicit action
// list. Class changes and equipment swaps cannot grant a mage a staff swing.
const classes = structuredClone(require('../data/Templates/templates.json'));
Progression.expandTemplates(classes);
assert.equal(classes.length, 89);
for (const { classId } of classes) {
    const actor = { classId };
    const mage = Roles.inferRole(actor) === 'mage';
    const support = Roles.isHealer(actor) || Roles.roleClassId(actor) === 17;
    for (const context of [{}, { party: true }, { party: true, raid: true }, { pvp: true }, { pvp: true, party: true }]) {
        const actions = Allowed.forActor(actor, context);
        assert(Object.isFrozen(actions));
        assert.equal(actions, ClassPolicy.profileFor(actor, context).actions, 'shared action list ' + classId);
        assert(actions.includes('retreat') && actions.includes('wait'));
        assert.equal(actions.includes('sit'), !context.pvp);
        assert.equal(actions.includes('basic_attack'), !mage && !support,
            'weapon policy class ' + classId + ' ' + JSON.stringify(context));
        for (const [action, skillId] of [['btm', 1157], ['cdl', 1159], ['frenzy', 176], ['guts', 139],
            ['recharge', 1013], ['taunt', 28]]) {
            assert.equal(actions.includes(action), ClassPolicy.hasSkill(classId, skillId, 80),
                action + ' on class ' + classId);
        }
    }
}
assert(Allowed.allows(2, 'charge') && Allowed.allows(48, 'charge'));
assert(!Allowed.allows(40, 'charge'));
assert(Allowed.allows(14, 'summon') && Allowed.allows(13, 'summon'));
const custom = { classId: 900, role: 'mage', skills: [] };
assert(!Allowed.allows(custom, 'basic_attack'));
assert(!Allowed.allows(custom, 'heal'));
custom.skills.push({ selfId: 1011, level: 1 });
assert(!Allowed.allows(custom, 'heal'), 'a skill grant cannot expand an unknown profession');
assert(!Allowed.allows(custom, 'basic_attack'));

// Use the two actual public entry points. Keep the same books across
// decisions to exercise reuse, stock and changing tactics on cached kits.
function fighter(classId, weapon = 'Blunt', learned = null) {
    const level = 74;
    const records = Profiles.skillRecordsFromTree(classId, level).filter(s => !learned || learned.includes(s.selfId));
    const profile = { classId, level, maxHp: 1000, maxMp: 1000, skills: Profiles.skillSnapshotsFromRecords(records),
        equipment: { weaponKind: 'Weapon.' + weapon } };
    const skillset = new Skillset();
    skillset.populateSnapshot(records);
    let state;
    const actor = {
        skillset, fetchClassId: () => classId, fetchLevel: () => level, fetchHp: () => state.hp, fetchMaxHp: () => 1000,
        fetchMp: () => state.mp, fetchMaxMp: () => 1000, fetchCharges: () => state.charges,
        skillReadyInMs: s => Math.max(0, (state.cooldowns[s.fetchSelfId()] || 0) - now),
        canUseSkill: s => actor.skillReadyInMs(s) === 0,
        backpack: { fetchTotalWeaponKind: () => profile.equipment.weaponKind,
            fetchItemFromSelfId: id => ({ fetchAmount: () => state.inventory?.[id]?.amount ?? 0 }) }
    };
    const target = { fetchHp: () => mob.maxHp, matchupTarget: mob };
    function pick(overrides = {}) {
        state = { time: now, hp: 1000, mp: 1000, charges: 0, cooldowns: {}, mob, party: true, allowWait: true, ...overrides };
        const hot = Choices.live(actor, target, Roles.combatRoleFor(actor), state);
        const cold = Choices.cold(profile, state);
        assert.equal(cold.action, hot.action, 'hot/cold action ' + classId);
        assert.equal(cold.skillId, hot.skillId, 'hot/cold class ' + classId);
        assert.deepEqual(cold.reasons, hot.reasons);
        assert.equal(cold.waitMs, hot.waitMs);
        return cold;
    }
    return { pick, actor, target, profile };
}

for (const [id, nuke] of [[11, 1220], [12, 1230], [13, 1148], [27, 1235], [40, 1239]]) {
    assert.equal(Selection.primaryId(id), nuke);
    const { pick } = fighter(id);
    for (const mode of [{ party: false }, { raid: true }, { pvp: true }, { pvp: true, party: false }]) {
        const ready = { ...mode, inventory: bones };
        assert.equal(pick(ready).skill.selfId, nuke);
        const wait = pick({ ...ready, cooldowns: { [nuke]: now + 580 } });
        assert.equal(wait.waitMs, 580);
        assert.equal(wait.skillId, nuke);
        assert.equal(wait.skill, null);
        assert.equal(pick({ ...ready, cooldowns: { [nuke]: now } }).skill.selfId, nuke);
        const empty = pick({ ...ready, mp: 0, cooldowns: { [nuke]: now + 10 } });
        if (mode.raid) assert.equal(empty.reason, 'no_safe_cast', 'insufficient MP requires a new resource check');
        else assert.equal(empty.skillId, undefined, 'MP still gates a reuse wait');
    }
}
assert.equal(Selection.primaryId(94), 1230, 'Archmage inherits the Sorcerer profile');
const necro = fighter(13);
const spike = necro.pick({ inventory: bones });
assert.deepEqual([spike.skill.itemId, spike.skill.itemCount], [2508, 1]);
assert.equal(necro.pick({ inventory: {}, cooldowns: { 1148: now + 500 } }).skill.selfId, 1234);
assert.equal(necro.pick({ pvp: true }).skill.selfId, 1234, 'inventory cannot leak from an earlier decision');
assert.equal(necro.pick({ raid: true, inventory: bones, cooldowns: { 1148: now + 30000 } }).waitMs, 2000);
assert.equal(necro.pick({ raid: true, inventory: bones, cooldowns: { 1148: Infinity } }).skill.selfId, 1234);
assert.equal(fighter(40).pick({ raid: true }).skill.selfId, 1239);
for (const caster of [necro, fighter(40)]) {
    const strategy = { raid: true, cdl: true, hp: 300 };
    assert.equal(caster.pick(strategy).skill.selfId, 1159);
    assert.equal(caster.pick({ ...strategy, inventory: bones, cooldowns: { 1159: now + 150 } }).waitMs, 150);
    const ramp = caster.pick({ ...strategy, hp: 301, inventory: bones });
    assert(![1159, 1147, 1234].includes(ramp.skill.selfId), 'no drain or early Death Link while lowering HP');
    assert.notEqual(caster.pick({ ...strategy, pvp: true, inventory: bones }).skill.selfId, 1159);
}
for (const mode of [{ party: false }, { pvp: true }, { raid: true }]) {
    const dry = fighter(40).pick({ ...mode, mp: 20 });
    if (mode.raid) assert.equal(dry.waitMs, 1000, 'wait for MP without falling back to training spells');
    else assert.equal(dry.action, 'wait', 'Wind Strike and Energy Bolt stay retired');
}
assert.equal(fighter(12, 'Blunt', [1177]).pick().skill.selfId, 1177, 'a transfer never invents a spell');
{
    const caster = fighter(12, 'Sword', []);
    caster.pick();
    const [strike] = caster.actor.skillset.populateSnapshot([{ selfId: 3, level: 1 }]);
    assert(strike);
    assert.equal(Utility.evaluate(caster.actor, caster.target, strike, 'dps'), null,
        'even an explicitly granted Power Strike cannot turn a mage into a fighter');
    assert.equal(Choices.live(caster.actor, caster.target, 'mage').action, 'wait',
        'absence of a spell never schedules a weapon attack');
}
{
    const caster = fighter(12, 'Blunt', [1177]);
    assert.equal(caster.pick({ pvp: true }).skill.selfId, 1177);
    caster.profile.skills = Profiles.skillSnapshotsFromRecords([{ selfId: 1230, level: 1 }]);
    caster.actor.skillset.populateSnapshot(caster.profile.skills);
    assert.equal(caster.pick({ pvp: true }).skill.selfId, 1230, 'same-size replacement invalidates the cached book');
}
assert.equal(fighter(16).pick({ pvp: true }).action, 'wait', 'the party healer holds its attack');
const archer = fighter(9, 'Bow');
assert.equal(archer.pick({ pvp: true }).skill.selfId, 19);
archer.profile.equipment.weaponKind = 'Weapon.Knife';
assert.notEqual(archer.pick({ pvp: true }).skillId, 19, 'a weapon swap cannot reuse the previous bow mask');
archer.profile.equipment.weaponKind = 'Weapon.Bow';
assert.equal(archer.pick({ pvp: true, targetCasting: true }).skill.selfId, 101);
assert.equal(archer.pick({ pvp: true, targetCasting: true, tacticalControl: true }).skill.selfId, 19);
assert.equal(archer.pick({ pvp: true, distance: 1000, canMove: false }).skill, null);
assert.equal(archer.pick({ enemyCount: 4 }).skill.selfId, 24);
assert.equal(archer.pick({ enemyCount: 4, avoidAreaDamage: true }).skill.selfId, 19);
const dagger = fighter(8, 'Knife');
assert.equal(dagger.pick({ pvp: true }).skill.selfId, 263);
dagger.actor.attack = { isBehindTarget: () => true };
assert.equal(Choices.live(dagger.actor, dagger.target, 'dagger', { pvp: true }).skillId, 30,
    'Backstab needs confirmed rear position');
const gladiator = fighter(2, 'Dual');
assert.equal(gladiator.pick({ pvp: true, charges: 3 }).skill.selfId, 261);
assert.equal(gladiator.pick({ pvp: true, charges: 0 }).skill.selfId, 1);
const tank = fighter(5, 'Sword');
assert(tank.pick({ raid: true, mp: 230 })?.skill);
assert.equal(tank.pick({ raid: true, mp: 230, aggroReserve: 220 }).action, 'basic_attack');

// Exercise the live dispatcher too. A reuse wait must not become a staff
// swing, and no wait should survive a change in MP or the next ready cast.
{
    const AI = invoke('GameServer/Bot/BotAI');
    const { actor, target, pick } = fighter(40, 'Blunt', [1177, 1274, 1239]);
    Object.assign(actor, { fetchId: () => 1100, fetchLocX: () => 0, fetchLocY: () => 0 });
    Object.assign(target, { fetchId: () => 2200, fetchDestId: actor.fetchId, fetchLocX: () => 500, fetchLocY: () => 0 });
    const session = { actor }, casts = [];
    const actions = { skillExec: (_, bot, data) => casts.push(data.selfId), attackExec: () => assert.fail('staff swing') };
    const dispatch = change => {
        pick(change);
        AI.executeCombat(session, actor, target, actions, { party: true });
        return session.lastCombatDecision;
    };
    assert.equal(dispatch({ cooldowns: { 1239: now + 500 } }).reason, 'primary_reuse');
    assert.equal(dispatch({ mp: 20 }).reason, 'out_of_mana');
    assert.equal(dispatch({ mp: 120 }).action, 'cast_skill');
    assert.deepEqual(casts, [1239]);
}

console.log('Combat profiles passed: shared live and cold choices, reuse, CDL, stock, roles and range');
