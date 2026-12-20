'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
invoke('GameServer/DataCache').init();
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Pvp = invoke('GameServer/Bot/Population/ColdPvpResolver');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const now = 2000000;
const sleep = { key: 'sleep', type: 'debuff', expiresAt: now + 20000 };

function fighter(id, classId = 5, skillIds = []) {
    const state = { characterId: id, name: 'F' + id, phase: 'cold', level: 50,
        loc: { locX: 50000, locY: 15000, locZ: -5000 }, vitals: { hp: 10000, mp: 10000 },
        stats: { classId, coldPvp: { readyAt: now + 20000 }, coldCombat: {
            classId, version: Profile.PROFILE_VERSION, cp: 0, cpAt: now, effects: [],
            equipment: { weaponKind: 'Weapon.Sword', pAtk: 10, mAtk: 80, pAtkRnd: 0,
                pDef: 2000, mDef: 2000, atkSpd: 330, critical: 0 },
            skills: Profile.skillSnapshotsFromRecords(skillIds.map(selfId => ({ selfId, level: 1 }))) } } };
    const profile = Profile.fightProfile(state, now);
    state.vitals = { hp: profile.maxHp, maxHp: profile.maxHp, mp: profile.maxMp, maxMp: profile.maxMp };
    return state;
}

function step(teams, at = now, until = at, options = {}) {
    const sides = teams.map(members => ({ principal: members[0], members }));
    const roles = new Map(teams.flat().map(s => [s.characterId, 'support']));
    const result = Pvp.resolve({ sides, roles, rng: () => 0.001, timestamp: at,
        step: { resuming: true, until, expiresAt: now + 30000 }, personaFor: () => ({ traits: { caution: 0 } }), ...options });
    assert(result.started);
    return result;
}

const resume = (teams, result) => teams.map(side => side.map(s =>
    JSON.parse(JSON.stringify(result.updates.get(s.characterId)))));
const ready = (s, at = now) => { s.stats.coldPvp.readyAt = at; return s; };
const state = (result, id) => result.updates.get(id).stats.coldPvp;

// Both adapters see a dive on an injured Bishop. A mere party member
// without a hostile action remains off-limits, even when visibly casting.
{
    const tank = ready(fighter(1)), bishop = fighter(2, 16), enemy = fighter(3), diver = fighter(4);
    bishop.vitals.hp *= 0.4;
    Object.assign(diver.stats.coldPvp, { targetId: bishop.characterId, hostileAt: now, flagUntil: now + 15000 });
    const teams = [[tank, bishop], [enemy, diver]];
    const initial = step(teams);
    assert.equal(state(initial, 1).focus.id, 4);
    const actor = s => ({ effects: {}, fetchId: () => s.characterId, fetchClassId: () => s.stats.classId,
        fetchHp: () => s.vitals.hp, fetchMaxHp: () => s.vitals.maxHp, fetchDestId: () => s.stats.coldPvp.targetId });
    const owner = { actor: actor(tank) };
    const context = { owner, members: [owner, { actor: actor(bishop) }], threats: [enemy, diver].map(s => ({ actor: actor(s) })) };
    assert.equal(Threats.focus(owner, context, now).fetchId(), state(initial, 1).focus.id);
    const recovered = resume(teams, initial);
    ready(recovered[0][0]);
    recovered[0][1].vitals.hp = bishop.vitals.maxHp;
    assert.equal(state(step(recovered), 1).focus.id, 4, 'assist lock survives restart');
    diver.stats.coldCombat.effects = [sleep];
    assert.equal(state(step(teams), 1).focus.id, 3);
    enemy.stats.coldCombat.effects = [sleep];
    assert.equal(step(teams).actions, 0, 'all controlled, wait instead of damaging either');
    enemy.stats.coldCombat.effects = diver.stats.coldCombat.effects = [];
    diver.stats.coldPvp.pending = { kind: 'heal', targetId: 3, landsAt: now + 4000 };
    assert.equal(state(step(teams), 1).focus.id, 4, 'an observed heal on an aggressor is a priority');
    delete diver.stats.coldPvp.targetId;
    assert.equal(state(step(teams), 1).focus.id, 3, 'a visible cast alone does not grant authorization');
    diver.stats.coldPvp.targetId = bishop.characterId;
    assert.equal(state(step(teams, now, now, { roles: new Map([[2, 'support'], [4, 'stand_aside']]) }), 1).focus.id, 3);
    diver.stats.coldPvp.flagUntil = now;
    assert.equal(state(step(teams), 1).focus.id, 3, 'an expired flag ends the right to defend against a secondary attacker');
    diver.stats.coldPvp.flagUntil = now + 15000;
    tank.stats.clanId = bishop.stats.clanId = 10;
    enemy.stats.clanId = 20;
    diver.stats.clanId = 30;
    const wars = { between: (a, b) => ({ mutual: a + b === 30 }) };
    assert.equal(state(step(teams, now, now, { war: true, wars }), 1).focus.id, 3);
}

// A cast reserves its side target immediately. The next party member
// cannot double-cast Sleep or hit the reserved target even under pressure.
{
    const one = ready(fighter(1, 16, [1069])), two = ready(fighter(2, 16, [1069]));
    const primary = fighter(3), secondary = fighter(4);
    Object.assign(secondary.stats.coldPvp, { targetId: 1, hostileAt: now, flagUntil: now + 15000 });
    const teams = [[one, two], [primary, secondary]];
    const first = step(teams);
    const cast = state(first, 1).pending;
    assert.equal(cast?.effect, 'sleep');
    assert.equal(cast.targetId, 4);
    assert.equal(first.actions, 1);
    assert.equal(first.updates.get(4).stats.coldCombat.effects.length, 0);
    const next = resume(teams, first);
    ready(next[0][1], cast.landsAt - 1);
    next[0][0].vitals.hp *= 0.4;
    const trace = [], observe = row => trace.push(row);
    const land = step(next, cast.landsAt - 1, cast.landsAt, { observe });
    assert.equal(state(land, 2).focus.id, 3);
    assert(land.updates.get(4).stats.coldCombat.effects.some(e => e.key === 'sleep' && e.createdAt === cast.landsAt));
    assert(trace.some(e => e.skillId === 1069 && e.action === 'impact' && e.reason === 'sleep'));
    trace.length = 0;
    const resisted = step(next, cast.landsAt - 1, cast.landsAt, { observe, rng: () => 0.99999 });
    assert(!resisted.updates.get(4).stats.coldCombat.effects.some(e => e.key === 'sleep'));
    assert(trace.some(e => e.skillId === 1069 && e.action === 'resist' && e.reason === 'sleep'));
    assert(!trace.some(e => e.skillId === 1069 && e.action === 'impact'));
    const asleep = resume(next, land);
    ready(asleep[1][1], cast.landsAt + 1);
    assert.equal(step(asleep, cast.landsAt + 1).actions, 0, 'Sleep prevents the victim acting');
    // Login drops debuffs. An ongoing encounter must explicitly preserve
    // its unexpired Sleep, keeping the time left and skipping old effects.
    const victim = asleep[1][1], session = { actor: {} };
    const expiry = Date.now() + 20000;
    victim.stats.coldCombat.effects.find(e => e.key === 'sleep').expiresAt = expiry;
    victim.stats.coldCombat.effects.push({ key: 'stun', type: 'debuff', expiresAt: now });
    invoke('GameServer/Bot/Population/PvpEncounterLifecycle').restoreControl(session, victim);
    assert.equal(session.actor.effects.sleep.expiresAt, expiry);
    assert(!session.actor.effects.stun);
    assert(!invoke('GameServer/Effects/EffectRestrictions').canUseBasicAction(session.actor));
    invoke('GameServer/Effects/EffectTicker').clearAll(session.actor);
    const roster = asleep.flat().map(s => ({ actor: { fetchId: () => s.characterId }, coldLifeState: s }));
    const encounter = { sides: [{ principalId: 1, memberIds: [1, 2] }, { principalId: 3, memberIds: [3, 4] }],
        roles: [[1, 'initiator'], [2, 'support'], [3, 'target'], [4, 'support']] };
    roster[0].coldLifeState.stats.coldPvp.hostileAt = Date.now();
    invoke('GameServer/Bot/Population/PvpEncounterRuntime').restoreTargets(encounter, roster);
    assert.equal(roster[3].pvpAggressors.get(1).victimId, 4);
    assert(!roster[3].pvpAggressors.has(2), 'a party member who never attacked is not restored as a threat');
    assert(!roster[0].pvpAggressors?.has(4), 'an expired attack is not restored');
}

// A paid Death Spike travels across the step boundary. Its target is
// rechecked and its last Cursed Bone cannot be consumed a second time.
{
    const necro = ready(fighter(1, 13, [1148])), enemy = fighter(2);
    necro.inventory = { 2508: { selfId: 2508, amount: 1 } };
    const teams = [[necro], [enemy]];
    const initial = structuredClone(teams);
    const trace = [], observe = row => trace.push(row);
    const first = step(teams, now, now, { observe });
    const cast = state(first, 1).pending;
    assert.equal(cast?.skillId, 1148);
    assert(cast.landsAt > now);
    assert.equal(first.updates.get(2).vitals.hp, enemy.vitals.hp);
    assert.equal(first.updates.get(1).inventory[2508].amount, 0);
    assert.deepEqual(teams, initial);
    const next = resume(teams, first);
    const land = step(next, cast.landsAt - 1, cast.landsAt, { observe });
    assert.deepEqual(trace.slice(0, 2).map(row => [row.at, row.action, row.actorId, row.skillId, row.targetId]),
        [[now, 'cast', 1, 1148, 2], [cast.landsAt, 'impact', 1, 1148, 2]]);
    assert(trace[1].damage > 0);
    assert(land.updates.get(2).vitals.hp < enemy.vitals.hp);
    assert.equal(land.updates.get(1).vitals.mp, first.updates.get(1).vitals.mp);
    assert.equal(land.updates.get(1).inventory[2508].amount, 0);
    next[1][0].stats.coldCombat.effects = [sleep];
    const cancelled = step(next, cast.landsAt - 1, cast.landsAt);
    assert.equal(cancelled.updates.get(2).vitals.hp, enemy.vitals.hp);
    assert.equal(state(cancelled, 1).pending, null);
    assert.equal(cancelled.updates.get(1).inventory[2508].amount, 0);
}

{
    const bishop = ready(fighter(1, 16, [1015])), cleric = ready(fighter(2, 15, [1015]));
    const injured = fighter(3), enemy = fighter(4);
    injured.vitals.hp *= 0.4;
    enemy.stats.coldCombat.effects = [sleep];
    const teams = [[bishop, cleric, injured], [enemy]];
    const first = step(teams);
    assert.equal(first.actions, 1, 'one healer reserves the patient, the other holds');
    assert.equal(state(first, 1).pending.kind, 'heal');
    assert.equal(first.updates.get(3).vitals.hp, injured.vitals.hp);
    assert.equal(first.updates.get(2).vitals.mp, cleric.vitals.mp);
    assert.equal(first.incidents.length, 0);
    const next = resume(teams, first), at = state(first, 1).pending.landsAt;
    assert(step(next, at).updates.get(3).vitals.hp > injured.vitals.hp);
}

{
    const mage = ready(fighter(1, 12, [1230])), enemy = fighter(2);
    mage.stats.coldCombat.cooldowns = { 1230: now + 100 };
    const first = step([[mage], [enemy]]);
    assert.equal(first.actions, 0, 'a short nuke reuse is not a melee swing');
    assert.equal(state(first, 1).readyAt, now + 100);
    assert.equal(first.incidents.length, 0);
    assert.equal(state(step(resume([[mage], [enemy]], first), now + 100), 1).pending.skillId, 1230);
}
{
    const mage = ready(fighter(1, 40, [1239])), enemy = fighter(2, 13);
    mage.stats.coldCombat.effects = [{ key: 'silence', type: 'debuff', expiresAt: now + 500 }];
    const teams = [[mage], [enemy]], trace = [];
    const paused = step(teams, now, now, { observe: e => trace.push(e) });
    assert.equal(paused.actions, 0, 'Silence alone is not a reason to run into melee');
    assert.equal(trace[0].reason, 'silenced');
    assert.equal(state(paused, 1).readyAt, now + 500);
    assert.equal(state(step(resume(teams, paused), now + 500), 1).pending.skillId, 1239);
}
{
    const mage = ready(fighter(2, 40, [1239]), now + 1);
    mage.stats.coldCombat.effects = [{ key: 'silence', type: 'debuff', expiresAt: now + 15000 }];
    for (const weaponKind of ['Weapon.Bow', 'Weapon.Sword']) {
        const enemy = ready(fighter(1, weaponKind === 'Weapon.Bow' ? 9 : 5));
        Object.assign(enemy.stats.coldCombat.equipment, { weaponKind, pAtk: 250 });
        const teams = [[mage], [enemy]];
        const struck = step(teams);
        assert(struck.updates.get(2).vitals.hp < mage.vitals.hp);
        const next = resume(teams, struck);
        const trace = [];
        const answer = step(next, now + 1, now + 1, { observe: e => trace.push(e) });
        assert.equal(answer.actions, 0, 'a mage must never swing a weapon, even in melee');
        assert.equal(answer.outcome, 'retreated');
        assert.equal(trace[0].action, 'retreat');
        assert.equal(trace[0].targetId, enemy.characterId);
    }
}
{
    const mage = ready(fighter(2, 40, [1239])), enemy = fighter(1);
    mage.vitals.mp = 0;
    Object.assign(enemy.stats.coldPvp, { targetId: 2, hostileAt: now });
    const answer = step([[mage], [enemy]]);
    assert.equal(answer.outcome, 'retreated');
    assert.equal(answer.actions, 0);
}
console.log('Shared PvP focus, legal control, pending casts, resources and reuse passed');
