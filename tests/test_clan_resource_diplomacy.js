'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
require('../src/Global');
const DB = invoke('Database'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-clan-resource-'));
options.default.Database.path = path.join(dir, 'world.sqlite');
const D = require('../src/GameServer/Clan/ClanResourceDiplomacy');
const Resources = require('../src/GameServer/Clan/ClanResources');
const Alliances = require('../src/GameServer/Clan/BotAlliancePolicy');
const Policy = require('../src/GameServer/Clan/ClanResourcePolicy');
const View = require('../src/GameServer/Clan/ClanWarView');
require('../src/GameServer/Clan/ClanSimulationConfig').llmGoalManagementEnabled = false;
let at = Date.now() - 60000;
const clans = new Map(), view = new View(), parties = [];
const director = { active: true, database: DB, clans: { findById: id => clans.get(id), all: () => [...clans.values()] },
    war: { view }, social: { indexes: new Map() }, now: () => at, canContinue: () => true, canWork: () => true,
    parties: { find: id => parties.find(p => p.partyId === id), admitted: () => parties }, autonomous: new Set() };
const emit = (kind, clanId, enemyClanId, spotId, extra = {}) => Resources.event({
    type: kind, at, clanId, enemyClanId, spotId, ...extra
});
const tick = () => D.tick(director, ++at);
const sql = (q, ...values) => DB.execute([q, values]);
const bank = async id => (await sql('SELECT amount FROM clan_warehouse_items WHERE selfId=57 AND clanId=?', id))[0].amount;
const ledger = () => sql('SELECT operation, amount,warehouseRevision FROM clan_warehouse_ledger ORDER BY id');
const terms = (id, kind) => D.inspect(id, at).agreements.find(t => t.kind === kind);

async function setup() {
    DB.init();
    await sql("INSERT INTO accounts(username,password) VALUES ('bot_pop_agreement','t')");
    for (const [id, drive, size] of [[10, 'wealth', 4], [20, 'progression', 16], [30, 'wealth', 8],
        [40, 'social', 20], [50, 'progression', 20]]) {
        await sql(`INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,'bot_pop_agreement',?,1,0,50,100,100,0,0,0,0,1,1,1,?)`, id, 'Bot' + id, id);
        await sql('INSERT INTO clans(id,name,leaderId,level) VALUES (?,?,?,5)', id, 'Team' + id, id);
        await sql("INSERT INTO clan_simulation_clans(clanId,mode,createdAt,updatedAt) VALUES (?,'autonomous',0,0)", id);
        await sql(`INSERT INTO clan_warehouse_items(clanId,selfId,name,amount,reservedAmount)
            VALUES (?,57,'Adena',20000,10000)`, id);
        const traits = { ambition: 1, assertiveness: 1, caution: 0 };
        const members = Array.from({ length: size }, (_, i) => ({ id: id + i, persona: { primaryDrive: drive, traits } }));
        clans.set(id, { id, leaderId: id, level: 5, allyId: 0, autonomous: true, members });
        director.autonomous.add(id);
    }
    await D.start(director);
}
async function payment() {
    const loss = { amount: 20000, episode: 'eviction' };
    emit('lost', 10, 20, 'quarry', loss);
    emit('withdrawn', 10, 20, 'quarry', loss);
    const { Territories } = require('../src/GameServer/Clan/ClanTerritory');
    const fallback = new Territories({ ...director, states: new Map(), plans: new Map() });
    const original = Resources.rank;
    try {
        const loc = { locX: 10000, locY: 10000, locZ: 0 };
        Resources.rank = () => [{ spotId: 'quarry', score: 1000, loc },
            { spotId: 'crowded', score: 900, rivals: 2, loc }, { spotId: 'safe', score: 750, loc }];
        fallback.inspectClan(clans.get(10), at);
        const [order] = fallback.orders(10, at);
        assert.equal(order.kind, 'relocate_farm');
        assert.equal(order.spotId, 'safe', 'Wealth seeks a different profitable location after an eviction');
        assert.equal(fallback.authority(10, 'safe', at), false, 'relocation grants no combat privileges');
        fallback.director.plans.set(10, { lastRelocationAt: at });
        fallback.inspectClan(clans.get(10), at);
        assert.equal(fallback.orders(10, at).length, 0, 'one loss cannot deploy the entire clan');
    } finally { Resources.rank = original; }
    await tick();
    assert(!D.disruptedFarm(10, 0, at), 'restored access cancels the need to relocate');
    assert.equal(D.inspect(10, at).losses[0].evictions, 1);
    assert.equal(D.allowed(20, 10, 'quarry', at), true);
    assert.equal(D.allowed(20, 10, 'elsewhere', at), false);
    assert.equal(D.deferWar(20, 10, at), true);
    const pass = terms(10, 'paid_access');
    assert.equal(pass.settled, 2000);
    assert.equal(await bank(10), 18000);
    assert.equal(await bank(20), 22000);
    assert.deepEqual(await ledger(), [
        { operation: 'agreement_out', amount: 2000, warehouseRevision: 1 },
        { operation: 'agreement_in', amount: 2000, warehouseRevision: 1 }]);
    assert.equal(await DB.commitClanAgreement(pass, false, () => true), null, 'a repeated signature cannot charge twice');
    assert(!D.allowed(10, 20, 'quarry', pass.until));
    await D.stop(director);
    await DB.close();
    DB.init();
    await D.start(director);
    assert.deepEqual(terms(10, 'paid_access'), pass);
    assert.equal(D.inspect(10, at).losses[0].amount, 20000);
    assert.equal(Math.round(D.interruptions(10, at).get('quarry').amount), 20000);
    assert(!D.interruptions(20, at).has('quarry'));
    assert(!D.interruptions(10, at + 3600000).has('quarry'));
    assert.equal(await DB.commitClanAgreement({ ...pass, spotId: 'private', fee: 10000 }, false, () => true), null,
        'reserved Adena is unavailable');
    await sql("UPDATE clan_simulation_clans SET mode='player_managed' WHERE clanId=10");
    assert.equal(await DB.commitClanAgreement({ ...pass, spotId: 'private' }, false, () => true), null);
    await sql("UPDATE clan_simulation_clans SET mode='autonomous' WHERE clanId=10");
    assert.equal((await ledger()).length, 2);
}
async function cooperation() {
    emit('contested', 30, 10, 'fields');
    await tick();
    assert(D.protectedPair(10, 30, at) && D.allowed(30, 10, 'other', at));
    assert(D.protects({ fetchClanId: () => 10 }, { fetchClanId: () => 30 }, at));
    emit('contested', 40, 30, 'forest');
    await tick();
    assert.equal(terms(40, 'farm').spotId, 'forest');
    assert(!D.protectedPair(40, 30, at));
    clans.get(40).allyId = clans.get(30).allyId = 40;
    emit('lost', 30, 50, 'plain', { amount: 12000 });
    await tick();
    await tick();
    const protect = terms(30, 'protection');
    assert.equal(protect.partnerId, 40);
    assert.equal(protect.settled, 0);
    assert.equal(D.shared(40, at).find(t => t.kind === 'protection').partnerId, 30);
    emit('expelled', 40, 50, 'other');
    await tick();
    assert.equal(await bank(30), 20000);
    emit('expelled', 40, 50, 'plain');
    await tick(); await tick();
    assert.equal(await bank(30), 18800);
    assert.equal(await bank(40), 21200);
    assert.equal(terms(30, 'protection').settled, 1200);
    assert.equal((await ledger()).length, 4);
    emit('raid_scout', 30, 0, 'raid:55', { bossId: 55, expectedTo: at + 5 * 3600000 });
    await tick();
    assert(terms(30, 'joint_raid').until > at + 5 * 3600000);
    assert(D.allowed(30, 40, 'raid:55', at));
    const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty'), world = invoke('GameServer/World/World');
    const make = id => ({ hotBackgroundPartyId: id, accountId: 'bot_pop_agreement', actor: {
        fetchId: () => id, fetchClanId: () => id, fetchLocX: () => 125, fetchLocY: () => 0, fetchLocZ: () => 0 } });
    const raid = make(30), cover = make(40), npc = { ...cover.actor, fetchSelfId: () => 55, fetchIsRaidBoss: () => true };
    parties.push({ status: 'hot', partyId: 30, memberIds: [30], stats: { objective: { clanId: 30, sourceKind: 'raid', spotId: 'raid:55' } } },
        { status: 'hot', partyId: 40, leaderId: 40, stats: { warOperation: { kind: 'raid_cover', targetSpotId: 'raid:55',
            clanId: 40, expiresAt: at + 30000 } } });
    const registered = world.registeredActorById, roster = Hot.roster;
    try {
        world.registeredActorById = id => id === 40 && { session: cover };
        Hot.roster = () => [raid];
        assert.equal(D.picker(raid, npc, at, () => 0.1), cover);
        assert.equal(D.picker(raid, npc, at, () => 0.3), raid);
        Hot.roster = () => [raid, { playerClanParty: true }];
        assert.equal(D.picker(raid, npc, at, () => 0), raid);
        Hot.roster = () => [raid];
        cover.actor.fetchLocX = () => 2000;
        assert.equal(D.picker(raid, npc, at, () => 0), raid);
    } finally { Hot.roster = roster; world.registeredActorById = registered; }
}
async function conflict() {
    for (const id of [20, 40]) {
        emit('lost', id, 50, 'pass', { amount: 4000 });
        emit('killed', id, 50, 'pass', { episode: 'kill1' });
        emit('killed', id, 50, 'pass', { episode: 'kill2' });
        emit('killed', id, 50, 'pass', { episode: 'kill1' });
    }
    for (let n = 0; n < 6; n++) await tick();
    assert.equal(terms(20, 'joint_capture').enemyClanId, 50);
    const facts = D.inspect(20, at).losses.find(r => r.enemyClanId === 50);
    assert.equal(facts.deaths, 2);
    const relations = [];
    D.grievances(director, clans.get(20), {}, at, relations);
    assert.equal(relations.find(r => r.target.id === 50).feeling.ready, true);
    const coalitions = [20, 40, 50].map(id => ({ ...clans.get(id), allyId: 0 }));
    const action = Alliances.review({ clans: coalitions, wars: [], sieges: [], at, resourceThreats: D.threats(at) });
    assert.equal(action.reason, 'common_threat');
    assert.deepEqual(action.group.map(c => c.id).sort(), [20, 40]);
    assert.equal(D.inspect(20, at + Policy.MEMORY).losses.length, 0);
    view.accept({ fromClanId: 10, toClanId: 20, revision: 1, active: 1 });
    assert(!D.allowed(10, 20, 'quarry', at));
    view.accept({ fromClanId: 10, toClanId: 20, revision: 2, active: 0 });
    assert(!D.allowed(10, 20, 'quarry', at), 'withdrawal cannot reactivate a pre-war agreement');
}
async function run() {
    await setup(); await payment(); await cooperation(); await conflict();
    console.log('Clan resource diplomacy passed');
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    await D.stop(director);
    await DB.close();
    fs.rmSync(dir, { recursive: true, force: true });
});
