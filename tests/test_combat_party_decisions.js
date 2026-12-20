'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
const Engine = require('../src/GameServer/Bot/CombatAI/CombatEngine');
const Professions = require('../src/GameServer/Bot/CombatAI/profiles/Professions');
const Party = require('../src/GameServer/Bot/CombatAI/tactics/Party');

const decide = (id, facts) => Engine.decide({ partyFacts: facts, allowed: Professions.actions(id, { party: true, pvp: !!facts.pvp }) });
const heal = { skillId: 1011, power: 100, cost: 15, castMs: 1200, direct: true, group: false, recipients: [2] };
const group = { ...heal, skillId: 1219, group: true, recipients: [2, 4], hitsHeld: true };
const tank = { id: 2, hp: 45, maxHp: 100, tank: true, options: [group, heal] };
const held = { id: 3, hp: 13, maxHp: 100, held: true, options: [heal] };
const other = { id: 4, hp: 20, maxHp: 100, options: [{ ...heal, recipients: [4] }] };
const recharge = { skillId: 1013, combat: true, targets: [
    { id: 3, role: 'mage', mpRatio: .01, inRange: true, priority: 3 },
    { id: 2, role: 'tank', mpRatio: .10, inRange: true, priority: 0 }
] };
const facts = { raid: true, role: 'healer', id: 1, mpRatio: .8, hasHeld: true,
    patients: [held, other, tank], recharge, buff: { providerId: 1, targetId: 4, skillId: 1040 } };
const copy = structuredClone(facts);
const result = decide(30, facts);
assert.equal(result.skillId, 1011, 'direct rescue preserves Death Link even when a group spell would reach two patients');
assert.equal(result.targetId, 2, 'critical tank takes precedence over buff, mana and a wounded damage dealer');
assert.deepEqual(facts, copy);
assert.equal(decide(30, { ...facts, patients: [held, { ...tank, hp: 65, options: [group] }], buff: null }).ability,
    'recharge', 'routine group healing cannot overwrite an intentional HP drop');
assert.equal(decide(30, { ...facts, patients: [{ ...tank, options: [group] }] }).skillId, 1219,
    'the only remaining emergency rescue still saves a critical tank');
assert.equal(decide(30, { ...facts, patients: [held], buff: null }).targetId, 2);
assert.equal(decide(16, { recharge }), null, 'a bishop does not inherit another profession\'s Recharge');
assert.equal(decide(30, { pending: true, recharge }).action, 'wait');
assert.equal(decide(30, { recharge: { ...recharge, allowApproach: true, targets: [
    { id: 2, priority: 0, mpRatio: .01, inRange: false }, recharge.targets[0]
] } }).targetId, 3, 'an in-range recipient does not pull the healer away from the party');

const stance = { id: 8, role: 'dps', hpRatio: .27, self: { destroyer: true, ready: [139, 176, 121], activeMobs: 1 } };
assert.equal(decide(46, stance).skillId, 176);
assert.equal(decide(46, { ...stance, self: { ...stance.self, activeMobs: 2 } }).skillId, 139);
const adds = { pickups: [
    { id: 11, primary: true, victimRole: 'mage', providers: [{id: 5, range: 200}] },
    { id: 12, primary: false, victimRole: 'healer', providers: [{id: 5, range: 300}, {id: 34, range: 100}] }
] };
assert.equal(decide(5, { ...adds, id: 5 }), null, 'the other tank must not compete with the elected rescuer');
assert.equal(decide(34, { ...adds, id: 34 }).targetId, 12);
const raid = { id: 8, bossId: 12, focusId: 13, victimId: 9 };
assert.equal(Party.raidTarget(raid).action, 'wait');
assert.equal(Party.raidTarget({ ...raid, tank: true }).targetId, 12);
assert.equal(Party.raidTarget({ ...raid, held: true }).targetId, 13);
assert.equal(Party.raidTarget({ ...raid, opened: true }).targetId, 13);
assert.equal(Party.raidTarget({ ...raid, opened: true, victimId: 8 }).action, 'wait');
const controls = [{ mode: 'pvp', skillId: 1069, targetId: 4, effect: 'sleep', range: 300,
    resist: Party.protection([]), situation: { primary: true } }];
assert.equal(decide(12, { pvp: true, controls }), null, 'do not Sleep the current assist target');
controls[0].situation.fleeing = true;
assert.equal(decide(12, { pvp: true, controls }).skillId, 1069);
console.log('Party combat facts, triage, protection, control and profession permissions passed');
