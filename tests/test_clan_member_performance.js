'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
require('../src/Global');
const db = invoke('Database'), Life = invoke('GameServer/Bot/Population/BotLifeState');
const Owner = invoke('GameServer/Bot/Population/ColdSimulationOwner');
const Clans = invoke('GameServer/Clan/ClanService');
const Performance = invoke('GameServer/Clan/ClanMemberPerformance');
const Journal = invoke('PvpJournal'), Help = invoke('GameServer/Social/CombatHelpMemory');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-clan-performance-'));
options.default.Database.path = path.join(dir, 'world.sqlite');
const windowMs = 15 * 60000, start = Date.now() - 6 * 3600000;
const clanOf = id => id === 4 ? 20 : 10;
const score = (id, at = start) => Performance.of(clanOf(id), id, at);
const body = id => ({ fetchId: () => id, fetchClanId: () => clanOf(id), fetchLevel: () => 40,
    fetchHp: () => 60, fetchKarma: () => 0, session: { accountId: 'player' }, state: { fetchCombats: () => false } });

async function setup() {
    invoke('GameServer/DataCache').init(); db.init();
    await db.execute(["INSERT INTO accounts(username,password) VALUES ('bot_test','test'),('player','test')"]);
    for (let id = 1; id <= 6; id++) {
        const name = 'Perf' + id;
        await db.execute([`INSERT INTO characters(id,username,name,classId,race,level,hp,maxHp,mp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,?,?,0,0,40,100,100,50,50,0,0,0,0,50000,15000,-5000,?)`,
        [id, id === 1 ? 'player' : 'bot_test', name, clanOf(id)]]);
        if (id > 1) await db.execute([`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,
            hp,maxHp,mp,maxMp,level,locX,locY,locZ,nextResolveAt,lastResolvedAt,updatedAt,statsJson)
            VALUES (?,'bot_test',?,'cold','hunting',100,100,50,50,40,50000,15000,-5000,?,?,?,?)`,
        [id, name, start + 30000, start, start, JSON.stringify({ generatedCold: true, clanId: clanOf(id), classId: 0 })]]);
    }
    await db.execute(["INSERT INTO clans(id,name,leaderId,level) VALUES (10,'Team',1,3),(20,'Rivals',4,3)"]);
    await Life.init(); await Clans.reload(); await Performance.start();
}

function partyEvidence() {
    const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
    const member = (characterId, classId, role) => {
        const state = { characterId, level: 40, activity: 'hunting', party: { role }, inventory: {},
            stats: { classId, clanId: 10 }, vitals: { hp: 2000, maxHp: 2000, mp: 1500, maxMp: 1500 } };
        state.stats.coldCombat = Profile.legacySnapshot(state, Profile.skillRecordsFromTree(classId, 40), start);
        return state;
    };
    const members = [member(1, 2, 'dps'), member(3, 52, 'buffer'), member(5, 6, 'tank')];
    const spot = { id: 'performance', avgLevel: 30, density: 1, npcSelfIds: [12], npcEntries: [{ selfId: 12, count: 1, pull: 1 }],
        rewards: { exp: 10, sp: 2, adenaMin: 1, adenaMax: 1 } };
    const round = invoke('GameServer/Bot/Population/BackgroundPartyResolver').resolve({
        party: { partyId: 'performance', cohesion: 1, risk: 0, roleCoverage: {}, stats: {} },
        members, spot, elapsedMs: 24000, timestamp: start, rng: () => 0.45 });
    const evidence = round.memberResults.map(m => m.result.debug);
    assert.deepEqual(evidence.map(e => e.clanHelpId), [undefined, 1, 1], 'actual casts and aggro belong to the buffer and tank');
    return evidence[1];
}

async function combat() {
    const player = body(1), other = body(4), idle = body(5);
    const neutral = score(1);
    assert.deepEqual(neutral, { pvp: 0.5, farm: 0.5, support: 0.5, production: 0.5, activity: 0.5,
        reliability: 0.5, confidence: 0, weaknesses: [] });
    assert.deepEqual(score(5, start + 4 * 3600000), neutral, 'online time alone earns nothing');
    const hot = (at, victim = other, outcome = 'pvp') => Journal.hotKill({ attacker: player, victim, outcome, at });
    hot(start, other, 'pk'); hot(start, idle);
    assert.deepEqual(score(1), neutral, 'no farming clan mates or innocent victims');
    hot(start);
    const after = score(1);
    assert(after.pvp > 0.5 && after.pvp < 0.65 && after.activity > 0.5 && after.confidence > 0);
    hot(start);
    assert.deepEqual(score(1), after, 'no repeated credit for the same victim');
    assert.equal((await db.execute(['SELECT COUNT(*) AS n FROM clan_member_performance']))[0].n, 0,
        'the combat path never writes a profile');
    for (const n of [1, 2]) {
        const fighters = [2, 4].map(id => Life.cachedState(id));
        Journal.coldConflict({ key: 'fight' + n, at: start + n * windowMs, fought: true, actions: 2,
            partyIds: [null, null], sideSizes: [1, 1], principals: fighters,
            kills: [{ killerId: 2, victimId: 4, outcome: 'pvp' }], outcome: 'pvp_killed' });
    }
    assert(score(2).pvp > after.pvp);
    const now = start + 2 * windowMs;
    assert.deepEqual(score(4, now).weaknesses, ['pvp_losses']);
    assert.equal(score(4, now + 30 * 86400000).weaknesses.length, 0);
    assert(score(1, now + 30 * 86400000).pvp < after.pvp);
    assert.deepEqual(Performance.of(20, 1, now), neutral, 'contribution is local to the clan');
    const bot = body(2);
    Help.record(player, bot, { heal: 2 }, { combat: true, hp: 58, maxHp: 100 }, now);
    Help.record(player, other, { heal: 50 }, { combat: true, hp: 10, maxHp: 100 }, now);
    assert.equal(score(1).support, 0.5);
    Help.record(player, bot, { heal: 50 }, { combat: true, hp: 10, maxHp: 100 }, now);
    const aid = score(1).support;
    assert(aid > 0.5);
    Help.record(player, bot, { heal: 50 }, { combat: true, hp: 10, maxHp: 100 }, now);
    assert.equal(score(1).support, aid);
    const rewards = [player, idle].map(actor => ({ session: { actor }, exp: 1, sp: 1 }));
    for (let i = 0; i < 40; i++) Performance.hunt(rewards, player, now);
    assert.equal(score(5).farm, 0.5, 'a bystander receiving shared XP is not a fighter');
    const tank = { ...body(5), fetchClassId: () => 6, state: { fetchCombats: () => true } };
    const party = [rewards[0], { session: { actor: tank }, exp: 1, sp: 1 }];
    Performance.hunt(party, player, now, player);
    assert.equal(score(5).support, 0.5, 'the class alone is not evidence that the monster focused it');
    Performance.hunt(party, player, now, tank);
    assert(score(5).support > 0.5);
    const prior = Life.cachedState(3);
    const next = { ...prior, stats: { ...prior.stats, fightsWon: 20, fightsResolved: 20 } };
    const entry = { nextState: next, revision: prior.simulation.revision, proposal: { bagChanged: false,
        result: { debug: partyEvidence(),
            memoryEvents: [{ key: 'performance-help', sourceId: 3, targetId: 2, type: 'healed', kind: 'character', at: now }] } } };
    const [result] = await Owner.commitBatch([entry], { timestamp: now });
    assert(result.ok, JSON.stringify(result));
    assert.equal(score(1, now).farm, score(3, now).farm, 'capped live and batched cold kills count alike');
    assert(score(2, now).support > 0.5, 'the helper earns the credit, not the leader or patient');
    assert(score(3, now).support > 0.5, 'the party member who buffed a clan mate gets its own observation');
    const before = score(3, now);
    const [stale] = await Owner.commitBatch([entry], { timestamp: now + windowMs });
    assert(!stale.ok);
    assert.deepEqual(score(3, now), before);
    for (let i = 0; i < 3; i++) Performance.death(body(6), now + i * windowMs);
    assert.deepEqual(score(6, now + 2 * windowMs).weaknesses, ['farm_deaths']);
}

async function economy() {
    const at = Date.now();
    const beforeCraft = score(1, at).reliability;
    const make = product => db.craftForCustomer(1, 3, { materials: [], product, crafterMp: 20, price: 0 });
    await make(null);
    assert.equal(score(1, at).production, 0.5, 'a failed roll neither helps nor hurts');
    await make({ selfId: 1864, name: 'Stem', kind: 'EtcItem', amount: 1, stackable: true, slot: 0 });
    assert(score(1, at).production > 0.5);
    assert.equal(score(3, at).production, 0.5);
    const ledger = (id, item, operation) => db.execute([`INSERT INTO clan_warehouse_ledger
        (clanId,characterId,selfId,amount,operation,resolveKey,createdAt) VALUES (10,?,?,1,?,?,?)`,
    [id, item, operation, 'deposit' + id + item, at]]);
    await db.execute([`INSERT INTO clan_orders(clanId,kind,status,itemId,amount,createdAt)
        VALUES (10,'gather_item','active',1864,20,?)`, [at - 1]]);
    await ledger(2, 1864, 'deposit'); await ledger(3, 57, 'clan_dues');
    await ledger(5, 57, 'withdraw'); await ledger(5, 77, 'deposit');
    const save = db.saveClanMemberPerformance;
    try {
        db.saveClanMemberPerformance = async () => { throw Error('write refused'); };
        await assert.rejects(Performance.flush(), /write refused/);
    } finally { db.saveClanMemberPerformance = save; }
    assert(score(2, at).production > score(3, at).production && score(3, at).production > 0.5);
    assert.equal(score(5, at).production, 0.5, 'withdrawals and unrelated stock do not fill orders');
    const before = score(2, at);
    await Performance.flush();
    await Performance.stop(); await Performance.start(); await Performance.flush();
    assert.deepEqual(score(2, at), before, 'retry and restart do not replay deposits');
    assert(score(1, at).pvp > 0.5 && score(1, at).support > 0.5 && score(1, at).production > 0.5);
    assert(score(1, at).reliability > beforeCraft, 'useful work in separate sessions is more reliable');
}

setup().then(combat).then(economy).then(() => {
    console.log('Clan performance: cold commits, player activity, support, PvP, orders, caps, decay and restart passed');
}).catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await Performance.stop(); await db.close(); fs.rmSync(dir, { recursive: true, force: true });
});
