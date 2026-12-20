'use strict';

const assert = require('node:assert/strict');
require('../src/Global');
const Engine = require('../src/GameServer/Bot/CombatAI/CombatEngine');
const Allowed = require('../src/GameServer/Bot/CombatAI/AllowedActions');
const Executor = require('../src/GameServer/Bot/CombatAI/execution/LiveExecutor');
const Swing = require('../src/GameServer/Bot/CombatAI/execution/Swing');
const { check } = require('../scripts/check-combat-architecture');
const core = 'Bot/CombatAI/tactics/Choice.js';

for (const source of ["require('../input/AttackFacts')", "invoke('GameServer/World')",
    'Date.now()', 'Math.random()', 'bot.attack.meleeHit(a, b)', 'g?.skillExec?.(session, bot, data)',
    "g['attackExec']()", "require('../Population/ColdClassPolicy')", 'combat.attackDamage(f, null, mob)']) {
    assert.equal(check(core, source).length, 1, source);
}
assert.deepEqual(check(core, "require('./Offense').decide(facts)"), []);
const offensive = { action: 'basic_attack', targetId: 10, finishMs: 1 };
for (const id of [10, 12, 13, 14, 15, 16, 17, 25, 27, 28, 29, 30, 38, 40, 41, 42, 43, 97, 98, 105, 112]) {
    const bot = { classId: id };
    const allowed = Allowed.forActor(bot);
    assert.equal(Engine.decide({ allowed, emergency: [offensive] }), null);
    assert.equal(Executor.execute({}, bot, { attackExec: assert.fail }, offensive), false);
    assert.equal(Engine.decide({ allowed, recovery: { hostile: true } }).action, 'retreat');
    assert.equal(Engine.decide({ allowed, recovery: { canRest: true } }).action, 'sit');
    assert.equal(Engine.decide({ allowed, recovery: { pvp: true, canRest: true } }).action, 'wait');
    assert.equal(Engine.decide({ allowed, recovery: { pvp: true, hostile: true } }).action, 'retreat');
}
const actor = { classId: 2 };
const session = { actor, botSession: true };
const enemy = { fetchId: () => 10 };
assert(Swing.automated(session));
assert(!Swing.automated({ actor }));
assert(!Swing.matches(session, enemy));
Swing.request(session, actor, 10);
assert(Swing.matches(session, enemy));
assert(!Swing.matches(session, { fetchId: () => 20 }));
Swing.cancel(session);
assert(!Swing.matches(session, enemy));
console.log('Combat decisions and architecture checks passed');
