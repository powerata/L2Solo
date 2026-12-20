'use strict';

const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
const Lab = require('../scripts/combat-lab');
const Data = invoke('GameServer/DataCache');
Data.init({ validate: false });
const Resolver = invoke('GameServer/Bot/Population/BackgroundResolver');
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const { epoch: at } = Lab;

const initial = Data.npcs.find(n => n.selfId === 10434).vitals.maxHp;
const options = { hp: 6, seconds: 480, seed: 7, trace: true };
const raid = Lab.run(options);
assert.deepEqual(raid, Lab.run(options), 'same observations, seed and clock reproduce the entire raid');
assert.equal(Data.npcs.find(n => n.selfId === 10434).vitals.maxHp, initial);
assert.ok(raid.counts['cast/28'] && raid.counts['cast/1013'], 'the tank uses Aggression and support replenishes MP');
assert.ok(raid.counts['sit/out_of_mana'] && raid.counts['stand/mp_restored'], 'rest must survive a 15 second slice');
for (const id of [980006, 980007, 980008, 980009]) {
    const mage = raid.events.filter(e => e.actorId === id);
    assert.ok(mage.some(e => e.skillId === 1157));
    assert.ok(mage.some(e => e.skillId === 1159 && e.intent === 'maintain_cdl'));
    assert.ok(!mage.some(e => e.action === 'basic_attack'), 'the mana break is not a weapon rotation');
    assert.ok(!mage.some(e => [1177, 1178, 1274, 1275].includes(e.skillId)));
    let sleeping = false;
    for (const e of mage) {
        if (e.action === 'stand') sleeping = false;
        if (sleeping) assert.ok(e.action !== 'cast', 'no cast until explicitly standing');
        if (e.action === 'sit') sleeping = true;
    }
}
const duel = Lab.run({ scenario: 'duel', trace: true });
assert.ok(duel.events.some(e => e.action === 'impact'));
assert.equal(new Set(duel.events.map(e => e.actorId)).size, 2);
assert.deepEqual(duel, Lab.run({ scenario: 'duel', trace: true }));
assert.ok(duel.events.some(e => e.action === 'retreat' && e.reason === 'silenced'));
assert.ok(!duel.events.some(e => e.action === 'basic_attack'));
const party = Lab.run({ scenario: 'party', trace: true });
assert.equal(new Set(party.events.map(e => e.actorId)).size, 18);
assert.ok(!party.events.some(e => e.skillId === 1157 || e.action === 'sit'));
assert.ok(!party.events.some(e => [13, 16, 30, 40, 43].includes(e.classId) && e.action === 'basic_attack'));

// A PvP cast pays once on start, even across a handoff or an interrupt.
{
    const Pvp = invoke('GameServer/Bot/Population/ColdPvpResolver');
    const mage = Lab.member(40, 55, 1), enemy = Lab.member(5, 55, 101);
    const shot = Profile.shotSupply(mage, at), before = mage.inventory[shot.key].amount;
    enemy.stats.coldPvp = { readyAt: at + 10000 };
    const step = (members, now) => Pvp.resolve({ roles: new Map(), timestamp: now, rng: Lab.random(7),
        sides: members.map(principal => ({ principal, members: [principal] })),
        step: { resuming: true, until: now, expiresAt: at + 30000 }, personaFor: () => ({ traits: { caution: 0 } }) });
    const first = step([mage, enemy], at);
    const caster = first.updates.get(mage.characterId), cast = caster.stats.coldPvp.pending;
    assert.ok(cast.shot.blessedSpiritshot);
    assert.equal(cast.landsAt - at, Math.ceil(Profile.actionDelayMs(Profile.fightProfile(mage, at),
        Profile.fightProfile(mage, at).skills.find(s => s.selfId === cast.skillId), true)));
    assert.equal(mage.inventory[shot.key].amount, before);
    assert.equal(caster.inventory[shot.key].amount, before - shot.perAction);
    const resumed = step([caster, first.updates.get(enemy.characterId)], cast.landsAt);
    assert.ok(resumed.fighters[1].cp < first.fighters[1].cp);
    assert.equal(resumed.updates.get(mage.characterId).inventory[shot.key].amount, before - shot.perAction);
}

// The same OOM mage can escape a slower mob, remain exposed to a fast one,
// or sit behind a tank. All three are continuations of a real fight.
{
    const Encounter = invoke('GameServer/Bot/Population/ColdPveEncounter');
    const Clock = invoke('GameServer/Bot/Population/ColdClock');
    const mage = Lab.member(40, 55, 1), guard = Lab.member(5, 55, 2);
    mage.vitals.mp = 0;
    mage.stats.coldCombat.cooldowns = { 1157: at + 35000 };
    const spot = { id: 'mage-escape' };
    const foe = { level: 55, selfId: 573, maxHp: 500000, pAtk: 120, pDef: 200, mDef: 100,
        accur: 120, critical: 0, atkSpd: 275, atkRadius: 40 };
    const pending = (members, mob) => Encounter.save(null, Encounter.key(members, spot), mob, mob.maxHp, at,
        { botReadyAt: 0, mobReadyAt: 0 });
    for (const runSpd of [30, 500]) {
        const events = [], pveEncounter = pending([mage], { ...foe, runSpd });
        const result = Resolver.resolveFight({ state: { ...mage, stats: { ...mage.stats, pveEncounter } }, spot,
            timestamp: at, pressure: {}, rng: Lab.random(5), fightLimitMs: 12500, maxActions: 36, observe: e => events.push(e) });
        assert.equal(result.fled, runSpd === 30);
        assert.ok(events.length && events.every(e => e.action === 'retreat'));
        if (!result.fled) {
            assert.equal(result.encounter.hp, foe.maxHp);
            assert.ok(result.debug.damageTaken > 0);
        }
    }
    const members = [guard, mage], events = [];
    const result = Resolver.resolvePartyFight({ members, spot, encounter: pending(members, foe),
        timestamp: at, rng: Lab.random(5), observe: e => events.push(e) });
    assert.equal(result.encounter.sitting[mage.characterId], true);
    assert.equal(result.members[1].seatedMs, 15000);
    const rates = new Map(members.map(m => [m.characterId, Clock.rates(m, Profile.fightProfile(m, at), at)]));
    const fought = result.members.map(Lab.resume);
    const sitting = Clock.advanceAll(Clock.open(at), fought, 15000, 'standing', rates, result.members);
    const standing = Clock.advanceAll(Clock.open(at), fought, 15000, 'standing', rates);
    // Clear Mind can make standing faster. The chosen posture still matters.
    const seatedRate = Resolver.coldRestRegenPerTick(mage, { profile: rates.get(mage.characterId).profile, timestamp: at });
    assert.equal(sitting[1].vitals.mp, seatedRate.mp * (15000 / invoke('GameServer/Formulas').REGEN_TICK_MS));
    assert.notEqual(sitting[1].vitals.mp, standing[1].vitals.mp);
    assert.deepEqual(sitting[0].vitals, standing[0].vitals);
}

// One real turn, with the healer before the destroyer in the ready queue.
function pull(members, limitMs, extra = {}) {
    const events = [], key = 'lab-test';
    const mob = { selfId: 10434, level: 55, raidBossMaxHp: 120000, maxHp: 120000, pAtk: 30, pDef: 1000,
        mDef: 750, atkSpd: 250, accur: 120, critical: 0 };
    const encounter = { version: 1, key, hp: mob.maxHp, mob, at, slices: 1, mobReadyAt: 10000,
        hate: { [members[0].characterId]: 50000 }, ...extra };
    const result = Resolver.resolvePartyFight({ members, spot: { id: key }, encounter, timestamp: at,
        sharedEncounter: true, encounterKey: key, limitMs, rng: Lab.random(3), observe: e => events.push(e) });
    return { events, result };
}
const tank = Lab.member(5, 55, 1), healer = Lab.member(16, 55, 2), orc = Lab.member(46, 55, 3);
orc.vitals.hp *= 0.28;
const burst = pull([tank, healer, orc], 4000);
const first = burst.events.find(e => e.actorId === orc.characterId || e.targetId === orc.characterId);
assert.equal(first.skillId, 176);
assert.ok(burst.result.members[2].profile.effects.some(e => e.id === 176));
assert.ok(burst.events.some(e => e.reason === 'heal' && e.targetId === orc.characterId), 'hold lifted after activation');

const sh = Lab.member(40, 55, 4);
sh.vitals.hp *= 0.20;
const protectedMage = pull([tank, healer, sh], 2000);
assert.ok(protectedMage.events.some(e => e.skillId === 1159));
assert.ok(!protectedMage.events.some(e => e.reason === 'heal' && e.targetId === sh.characterId));
const lost = pull([healer, sh], 2000);
assert.ok(lost.events.some(e => e.reason === 'heal' && e.targetId === sh.characterId));

const necro = Lab.member(13, 55, 5, 1);
necro.stats.coldCombat.cooldowns = { 1157: at + 20000 };
const used = pull([tank, necro], 12000).result.members[1];
assert.equal(used.state.inventory[2508].amount, 0);
assert.equal(used.skillItems[2508], 1);
assert.equal(necro.inventory[2508].amount, 1);
const main = Profile.fightProfile(sh, at).skills.find(s => s.selfId === 1239);
const profile = Profile.fightProfile(sh, at);
const multiplier = Profile.statMultiplier(profile, 'mReuseMul', at) / Profile.statMultiplier(profile, 'mReuseDiv', at);
assert.equal(Profile.skillReuseMs(profile, main, at), Math.round(main.reuse * multiplier * 333 / profile.castSpd));
console.log('test_combat_lab passed');
