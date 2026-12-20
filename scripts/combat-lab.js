'use strict';

// Offline, using the production resolvers, without a world, database or timers.
// node scripts/combat-lab.js raid --seed=7 --hp=6 --seconds=600 --trace
// node scripts/combat-lab.js duel --left=13 --right=40
// node scripts/combat-lab.js party --level=74
require('../src/Global');
const data = invoke('GameServer/DataCache');
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Gear = invoke('GameServer/Bot/AI/BotGear');
const Shots = invoke('GameServer/Inventory/ShotStock');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const Resolver = invoke('GameServer/Bot/Population/BackgroundResolver');
const Raid = invoke('GameServer/Bot/Population/RaidCombatAssessment');
const Catalog = invoke('GameServer/RaidBoss/RaidBossSourceCatalog');
const Pvp = invoke('GameServer/Bot/Population/ColdPvpResolver');
const epoch = 1791060000000;
const magic = [5, 16, 43, 30, 34, 13, 40, 40, 40];
const melee = [5, 16, 43, 52, 34, 21, 46, 2, 48];

function random(seed) {
    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

function member(classId, level, slot, bones = 200) {
    const characterId = 980000 + slot;
    const clanId = slot < 100 ? 71 : 72;
    const state = { characterId, name: Roles.className(classId) + slot, level, classId, clanId, phase: 'cold',
        stats: { classId, clanId }, loc: { locX: 50000, locY: 15000, locZ: -5000 }, inventory: {} };
    state.stats.coldCombat = Profile.legacySnapshot(state, Profile.skillRecordsFromTree(classId, level), epoch);
    for (const item of Gear.planFor(state).items) state.inventory[item.selfId] = { ...item };
    const shot = Shots.planForState(state, { blessed: true }) || Shots.planForState(state);
    if (shot) state.inventory[shot.selfId] = { selfId: shot.selfId, stackable: true, amount: 100000 };
    if (bones && [13, 40].includes(classId)) state.inventory[2508] = { selfId: 2508, stackable: true, amount: bones };
    const { maxHp, maxMp } = Profile.fightProfile(state, epoch);
    state.vitals = { maxHp, maxMp, hp: maxHp, mp: maxMp };
    return state;
}

function resume(fighter) {
    const { state, profile, vitals, cooldowns, charges, chargeExpiresAt } = fighter;
    return { ...state, vitals, stats: { ...state.stats, coldCombat: {
        ...state.stats.coldCombat, effects: profile.effects, cooldowns, charges, chargeExpiresAt,
        ...(fighter.potionUntil && { potionUntil: fighter.potionUntil })
    } } };
}

function raid({ members, boss, hp, seconds, rng, observe }) {
    const spot = Catalog.all().find(s => s.raidBossTemplateId === boss);
    if (!spot) throw Error('Unknown raid template ' + boss);
    const prepared = Raid.prepared(members, epoch);
    if (!prepared.ready) throw Error('Party could not finish preparation');
    const key = 'lab:' + boss;
    const mob = { ...Profile.npcForSpot(spot, rng, { preferredNpcId: boss, allowRaid: true }) };
    if (!mob.raidBossMaxHp) throw Error('Missing raid stats');
    // Optional endurance probe. Only this private copy changes, never the guards.
    mob.maxHp += (hp - 1) * mob.raidBossMaxHp;
    mob.raidBossMaxHp *= hp;
    let encounter = { version: 1, key, mob, hp: mob.maxHp, at: prepared.at, slices: 0 };
    members = prepared.states;
    let durationMs = 0, actions = 0, status = 'timeout';
    while (durationMs < seconds * 1000) {
        const result = Resolver.resolvePartyFight({ members, spot, targetNpcId: boss, rng,
            timestamp: prepared.at + durationMs, encounter, encounterKey: key, sharedEncounter: true, observe,
            limitMs: seconds * 1000 - durationMs });
        actions += result.debug.actions;
        durationMs += result.debug.durationMs;
        encounter = result.encounter;
        if (result.won) { status = 'defeated'; break; }
        if (!encounter || !result.members.some(f => f.vitals.hp > 0) || result.debug.durationMs === 0) {
            status = 'stopped'; break;
        }
        members = result.members.map(resume);
    }
    return { status, durationMs, actions, hp: Math.round(encounter?.hp || 0), maxHp: mob.maxHp, start: prepared.at };
}

function run({ scenario = 'raid', level = 55, seed = 7, boss = 10434, hp = 1, seconds = 900,
    left = scenario === 'duel' ? [13] : magic, right = scenario === 'duel' ? [40] : melee, trace = false } = {}) {
    if (!['duel', 'party', 'raid'].includes(scenario) || !Number.isInteger(level) || level < 1 || level > 78
        || !Number.isInteger(seed) || !(seconds > 0 && seconds <= 3600 && hp > 0 && Number.isFinite(hp))) throw Error('Invalid scenario parameters');
    const rng = random(seed), events = [], counts = {};
    const observe = event => {
        const key = event.action + (event.skillId ? '/' + event.skillId : '/' + event.reason);
        counts[key] = (counts[key] || 0) + 1;
        if (trace) events.push(event);
    };
    const roster = (ids, offset) => {
        if (!ids.length || ids.length > (scenario === 'duel' ? 1 : 9) || !ids.every(id =>
            Number.isInteger(id) && data.classTemplates.some(row => row.classId === id))) throw Error('Invalid party');
        return ids.map((id, i) => member(id, level, i + offset));
    };
    const members = roster(left, 1);
    let summary;
    if (scenario === 'raid') summary = raid({ members, boss, hp, seconds, rng, observe });
    else {
        const sides = [members, roster(right, 101)].map(group => ({ principal: group[0], members: group }));
        const roles = new Map(sides.flatMap(side => side.members.slice(1).map(s => [s.characterId, 'support'])));
        const duel = Pvp.resolve({ sides, timestamp: epoch, rng, observe, roles,
            personaFor: () => ({ traits: { caution: 0 } }) });
        summary = { status: duel.outcome || duel.reason, durationMs: duel.durationMs, actions: duel.actions, start: epoch };
    }
    const { start, ...result } = summary;
    return { scenario, level, seed, left, ...(scenario === 'raid' ? { boss, hpFactor: hp } : { right }), ...result, counts,
        ...(trace && { events: events.map(({ at, ...event }) => ({ ms: Math.round(at - start), ...event })) }) };
}

if (require.main === module) {
    data.init({ validate: false });
    const [scenario, ...args] = process.argv.slice(2);
    const options = { scenario };
    for (const arg of args) {
        const [key, value] = arg.replace(/^--/, '').split('=');
        if (key === 'trace') options.trace = true;
        else if (['left', 'right'].includes(key)) options[key] = value.split(',').map(Number);
        else if (['level', 'boss', 'hp', 'seconds', 'seed'].includes(key)) options[key] = Number(value);
        else throw Error('Unknown argument ' + arg);
    }
    console.log(JSON.stringify(run(options), null, 2));
}
module.exports = { run, member, resume, epoch, random };
