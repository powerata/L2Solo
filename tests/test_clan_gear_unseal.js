'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixture = require('./helpers/isolatedSocialDatabase')('clan-unseal');
require('./helpers/databaseIsolation');
require('../src/Global');
fixture.assertConfigured(options.default);
const DB = invoke('Database');
const Data = invoke('GameServer/DataCache');
const Backpack = invoke('GameServer/Model/Backpack');
const Exchange = invoke('GameServer/Clan/ClanWarehouseEquipmentService');
const Player = invoke('GameServer/Clan/ClanPlayerEquipment');
const Sets = invoke('GameServer/Items/C4ArmorSets');
const sql = (statement, ...args) => DB.execute([statement, args]);
const stock = () => sql('SELECT * FROM clan_warehouse_items WHERE clanId=7 ORDER BY id');
const offers = () => sql('SELECT * FROM clan_gear_offers WHERE clanId=7 AND expiresAt>0 ORDER BY id');
const resolve = () => Exchange.resolveClan(7, { deadlineAt: Infinity });
const clan = { id: 7, name: 'Gear', leaderId: 1 };
const sealed = [5287,5288,5289,5290,5291];
const heavy = [365,388,512,5765,5777];
const slots = [10,11,6,9,12];
const item = selfId => Data.items.find(row => row.selfId === selfId);
const held = reserved => sealed.map((selfId, i) => [selfId, i+1, reserved]);
const snapshot = async () => (await stock()).map(row => [row.selfId, row.enchant, row.reservedAmount]);

async function seed() {
    await sql("INSERT INTO accounts(username,password) VALUES ('bot_gear','pw'),('player_gear','pw')");
    await sql("INSERT INTO clans(id,name,level,leaderId) VALUES (7,'Gear',3,1)");
    await sql(`INSERT INTO characters(id,username,name,clanId,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ)
        VALUES (1,'bot_gear','Mage',7,10,0,20,500,250,0,0,0,0,0,0,0),
               (2,'player_gear','Knight',7,4,0,78,500,250,0,0,0,0,0,0,0)`);
    await sql(`INSERT INTO bot_life_state(characterId,accountName,characterName,level,activity,phase,inventorySummary,statsJson,updatedAt)
        VALUES (1,'bot_gear','Mage',20,'hunting','cold','{}','{"classId":10}',1)`);
    await sql(`INSERT INTO clan_simulation_clans(clanId,mode,stateJson,createdAt,updatedAt)
        VALUES (7,'autonomous','{"mode":"autonomous","updatedAt":1}',1,1)`);
    await invoke('GameServer/Bot/Population/BotLifeState').init();
    await invoke('GameServer/Clan/ClanService').init();
}

async function add(selfId, enchant) {
    const { name, kind } = item(selfId).template;
    await sql(`INSERT INTO clan_warehouse_items(clanId,selfId,name,kind,amount,enchant) VALUES (7,?,?,?,1,?)`,
        selfId, name, kind, enchant);
}

async function offerFor(session, setId) {
    const result = await resolve();
    assert.equal(result.offered, 1, 'one offer for the entire upgrade');
    const active = await offers();
    assert.equal(active.length, setId ? heavy.length : 1);
    assert.ok(active.every(row => row.characterId === 2 && row.setId === setId));
    const links = [];
    await Player.show(session, clan, {}, { kind: 'gear' }, {
        current: () => true, title() {}, line() {}, link: (_, data) => links.push(data.request), send() {}
    });
    const accept = links.filter(link => link.kind === 'gearAccept');
    assert.equal(accept.length, 1, 'one choice on the clan board');
    assert.equal(links.filter(link => link.kind === 'gearDecline').length, 1);
    const offer = { id: accept[0].offerId, warehouseId: accept[0].warehouseId };
    assert.ok(active.some(row => row.id === offer.id && row.warehouseId === offer.warehouseId));
    return offer;
}

async function run(session) {
    for (let i=0; i<sealed.length-1; i++) await add(sealed[i], i+1);
    await resolve();
    assert.deepEqual(await offers(), [], 'the incomplete set is not offered in pieces');
    assert.deepEqual(await snapshot(), held(0).slice(0,-1));
    await add(sealed.at(-1), 5);
    const rejected = await offerFor(session, 365);
    assert.deepEqual(await snapshot(), held(1), 'reserving a set leaves all seals intact');
    assert.equal(await DB.declineClanGear(7,2,rejected.id), true);
    assert.deepEqual(await snapshot(), held(0));
    assert.deepEqual(await offers(), []);
    assert.deepEqual(await DB.fetchItems(2), []);

    // A declined copy is not offered again. A new shipment can be.
    await sql('DELETE FROM clan_warehouse_items WHERE clanId=7');
    for (let i=0; i<sealed.length; i++) await add(sealed[i], i+1);
    const offer = await offerFor(session, 365);
    assert.deepEqual(await snapshot(), held(1));
    assert.equal((await Exchange.claim(session,7,rejected)).ok, false);
    const glove = (await offers()).find(row => row.productId === 5765);
    assert.ok(glove, 'the offer specifies the heavy gloves recipe');
    await sql('UPDATE clan_gear_offers SET productId=933 WHERE id=?', glove.id);
    assert.equal((await Exchange.claim(session,7,offer)).ok, false, 'a mismatched recipe invalidates the entire offer');
    assert.deepEqual(await snapshot(), held(1));
    assert.deepEqual(await DB.fetchItems(2), []);
    await sql('UPDATE clan_gear_offers SET productId=? WHERE id=?', glove.productId, glove.id);

    await sql(`CREATE TRIGGER reject_gloves BEFORE INSERT ON items WHEN NEW.selfId=5765
        BEGIN SELECT RAISE(ABORT,'test gloves failure'); END`);
    await assert.rejects(Exchange.claim(session,7,offer), /test gloves failure/);
    await sql('DROP TRIGGER reject_gloves');
    assert.deepEqual(await snapshot(), held(1), 'failed delivery rolls back the entire set and preserves the reservation');
    assert.deepEqual(await DB.fetchItems(2), []);
    assert.equal(session.actor.backpack.fetchItems().length, 0);
    const delivered = await Exchange.claim(session,7,offer);
    assert.equal(delivered.ok, true, delivered.code);
    assert.deepEqual(await offers(), []);
    assert.deepEqual(await stock(), []);
    assert.equal((await Exchange.claim(session,7,offer)).ok, false);
    const rows = await DB.fetchItems(2);
    assert.equal(rows.length, heavy.length);
    for (const [i, selfId] of heavy.entries()) {
        const row = rows.find(row => row.selfId === selfId);
        assert.ok(row, 'missing unsealed part ' + selfId);
        assert.deepEqual([row.name,row.amount,row.enchant,row.equipped,row.slot,row.clanOwnerId,row.clanLoanSlot],
            [item(selfId).template.name,1,i+1,1,slots[i],7,slots[i]]);
        const live = session.actor.backpack.fetchItemRaw(row.id);
        assert.deepEqual([live.fetchSelfId(),live.fetchEnchantLevel(),live.fetchEquipped(),live.fetchClanOwnerId()],
            [selfId,i+1,true,7]);
    }
    assert.ok(Sets.activeSets(session.actor.backpack.fetchItems()).some(set => set.chest === 365));

    await add(6323, 6); // Sealed Phoenix Necklace, independent of the armor set.
    const necklace = await offerFor(session, 0);
    assert.deepEqual(await snapshot(), [[6323,6,1]]);
    const claimed = await Exchange.claim(session,7,necklace);
    assert.equal(claimed.ok, true, claimed.code);
    const jewel = (await DB.fetchItems(2)).find(row => row.selfId === 933);
    assert.deepEqual([jewel.enchant,jewel.equipped,jewel.slot,jewel.clanOwnerId], [6,1,3,7]);
    assert.deepEqual(await stock(), []);
    assert.equal(session.actor.backpack.fetchItemRaw(jewel.id).fetchSelfId(), 933);
}

async function main() {
    Data.init();
    DB.init();
    await seed();
    const backpack = new Backpack(Array.from({ length: 16 }, () => ({})));
    const actor = { backpack, fetchId: () => 2, fetchClanId: () => 7, fetchLevel: () => 78,
        fetchClassId: () => 4, fetchName: () => 'Knight', isDead: () => false, fetchIsOnline: () => true };
    const published = [];
    for (const [owner,key] of [[invoke(global.path.actor),'calculateStats'],
        [invoke('GameServer/Skills/ToggleSkills'),'syncEquipment']]) {
        const original = owner[key];
        published.push(() => { owner[key] = original; });
        owner[key] = () => {};
    }
    try { await run({ actor }); } finally { for (const restore of published) restore(); }
    console.log('Clan set and jewelry unseal on claim, bundled reservation, refusal, rollback and live equipment passed');
}

main().finally(async () => { await DB.close(); fs.rmSync(fixture.directory, { recursive: true, force: true }); })
    .catch(error => { console.error(error); process.exitCode = 1; });

