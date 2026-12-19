'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixture = require('./helpers/isolatedSocialDatabase')('clan-set-mixed');
require('./helpers/databaseIsolation');
require('../src/Global');
fixture.assertConfigured(options.default);
const DB = invoke('Database');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Data = invoke('GameServer/DataCache');
const Exchange = invoke('GameServer/Clan/ClanWarehouseEquipmentService');
const Policy = invoke('GameServer/Clan/ClanWarehouseEquipmentPolicy');
const Player = invoke('GameServer/Clan/ClanPlayerEquipment');
const Sets = invoke('GameServer/Items/C4ArmorSets');
const Backpack = invoke('GameServer/Model/Backpack');
const sql = (statement, ...args) => DB.execute([statement, args]);
const stock = () => DB.fetchClanWarehouseItems(31);
const active = () => sql('SELECT * FROM clan_gear_offers WHERE clanId=31 AND expiresAt>0 ORDER BY id');
const resolve = () => Exchange.resolveClan(31, { deadlineAt: Infinity });
const catalog = id => Data.items.find(row => row.selfId === id);
const give = async ids => {
    for (const id of ids) {
        const { name, kind } = catalog(id).template;
        await sql(`INSERT INTO clan_warehouse_items(clanId,selfId,name,kind,amount,enchant)
            VALUES(31,?,?,?,1,2)`, id, name, kind);
    }
};

function courierChecks() {
    const gear = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
    const upgrades = invoke('GameServer/Bot/AI/BotEquipmentUpgrade');
    const mammon = invoke('GameServer/Bot/AI/BotMammonUnseal');
    const row = { id: 155, selfId: 439, amount: 1, enchant: 0, equipped: false };
    const inventory = Life.inventorySummaryFromItems([row]);
    const stats = { classId: 12, role: 'mage', equipmentPlan: {
        target: { selfId: 439, slot: 10 }, setId: 439, clanGoal: { goalKey: 'outfit' }
    } };
    const state = { characterId: 5, classId: 12, level: 61, stats, inventory };
    const actor = { fetchClassId: () => 12, fetchLevel: () => 61,
        backpack: new Backpack(Array.from({ length: 16 }, () => ({}))) };
    actor.backpack.items = [Policy.materialize(row)];
    assert(upgrades.findBestUpgrades({ actor }).length);
    assert.equal(upgrades.findBestUpgrades({ actor, coldLifeState: state }).length, 0);
    assert(gear.equipInventoryUpgrades({ ...state, stats: { classId: 12 } }, inventory)[439].equipped);
    assert(!gear.equipInventoryUpgrades(state, inventory)[439].equipped, 'a courier keeps clan stock out of its kit');
    const sealed = { ...state, inventory: { 5290: { selfId: 5290, amount: 1 } } };
    assert(mammon.candidate(sealed));
    stats.equipmentPlan.target.selfId = 5290;
    assert(!mammon.candidate(sealed), 'the clan will unseal these gloves when the entire outfit is ready');
    const pieces = [439, 471, 2454].map((selfId, i) => ({ selfId, amount: 1, id: i + 21, enchant: 0 }));
    const mage = { id: 2, level: 45, classId: 12, clanId: 31, isPlayer: true };
    const roster = [{ member: mage, rows: [row] }];
    const first = Exchange.rank({ id: 31 }, roster, pieces[0], [], pieces)[0];
    assert(first && first.fit.parts.filter(p => p.warehouseId).length === 2,
        'owning the first item scanned does not exclude someone from a complete set');
    assert.equal(Exchange.rank({ id: 31 }, roster, pieces[0], [], pieces, pieces[0].id).length, 0,
        'a manual order still requires the specified part');
}

async function main() {
    Data.init();
    courierChecks();
    DB.init();
    await sql("INSERT INTO accounts(username,password) VALUES ('bot_guard','a'),('player','b')");
    await sql("INSERT INTO clans(id,name,level,leaderId) VALUES (31,'MageKit',3,1)");
    await sql(`INSERT INTO characters(id,username,name,clanId,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ)
        VALUES(1,'bot_guard','Knight',31,4,0,45,300,200,0,0,0,0,0,0,0),
        (2,'player','Wizard',31,12,0,45,300,200,0,0,0,0,0,0,0)`);
    await sql(`INSERT INTO clan_simulation_clans(clanId,mode,stateJson,createdAt,updatedAt)
        VALUES(31,'autonomous','{"mode":"autonomous","updatedAt":1}',1,1)`);
    await sql(`INSERT INTO bot_life_state(characterId,accountName,characterName,level,activity,phase,inventorySummary,statsJson,updatedAt)
        VALUES (1,'bot_guard','Knight',45,'hunting','cold','{}','{"classId":4,"clanId":31}',1)`);
    await Life.init();
    const backpack = new Backpack(Array.from({ length: 16 }, () => ({})));
    const actor = { backpack, fetchId: () => 2, fetchClanId: () => 31, fetchClassId: () => 12, fetchLevel: () => 45,
        fetchIsOnline: () => true, isDead: () => false };
    const session = { actor };
    const claim = offer => Exchange.claim(session, 31, offer);
    await give([1101, 1104, 44]);
    assert.equal((await resolve()).offered, 1);
    assert((await claim((await active())[0])).ok);
    assert.deepEqual((await DB.fetchItems(2)).map(row => row.selfId).sort(), [1101, 1104, 44]);
    await give([439, 471]);
    const material = await DB.transferClanWarehouseToMember({ clanId: 31, characterId: 1,
        selfId: 439, amount: 1, goalKey: 'material' });
    assert.equal(material.code, 'clan_set_requires_exchange');
    assert.equal((await resolve()).offered, 0, 'a stronger chest alone must not break Devotion');
    const mine = async () => {
        await sql(`INSERT INTO items(id,characterId,selfId,name,amount,enchant,equipped,slot)
            VALUES (101,2,2454,'Karmian Gloves',1,5,0,0)`);
        const [row] = await sql('SELECT * FROM items WHERE id=101');
        backpack.items.push(Policy.materialize(row));
    };
    await mine();
    const options = Player.choices(actor, Exchange.liveRows(actor));
    assert(options.some(option => option.itemId === 439) && !options.some(option => [471, 2454].includes(option.itemId)));
    assert(await DB.requestClanGear(31, 2, 439, 10));
    assert.equal((await resolve()).offered, 1);
    const offers = await active();
    assert.equal(offers.length, 2, 'reserve only the missing pieces');
    assert(offers.every(row => row.setId === 439));
    assert((await stock()).every(row => row.reservedAmount === 1));
    await sql('DELETE FROM items WHERE id=101');
    const gloves = backpack.items.pop();
    assert.equal(gloves.fetchSelfId(), 2454);
    assert.equal((await claim(offers[0])).ok, false, 'losing a personal piece invalidates the whole exchange');
    assert.equal((await active()).length, 2);
    assert.equal((await DB.fetchItems(2)).filter(row => row.equipped).length, 3);
    await mine();
    // Both individual items fit, the pair together exceeds the limit.
    actor.fetchMaxLoad = () => backpack.items.at(-1).fetchMass() + Math.max(...[439, 471].map(id => catalog(id).template.mass));
    assert.equal((await claim(offers[1])).ok, false);
    assert.equal((await stock()).length, 2);
    delete actor.fetchMaxLoad;
    const result = await claim(offers[0]);
    assert.equal(result.ok, true, result.code);
    assert.equal((await claim(offers[1])).ok, false, 'a second accept cannot repeat the issue');
    const equipped = await DB.fetchItems(2);
    assert.deepEqual(equipped.filter(row => row.clanOwnerId).map(row => row.selfId).sort(), [439, 471]);
    assert(equipped.some(row => row.equipped && row.id === 101 && row.enchant === 5 && !row.clanOwnerId));
    assert.equal(backpack.items.length, 3);
    assert(backpack.items.every(item => item.fetchEquipped()));
    assert(Sets.effectsForEquippedIds(new Set(backpack.items.map(item => item.fetchSelfId()))).some(effect => effect.id === 3510));
    assert.deepEqual((await stock()).map(row => row.selfId).sort(), [1101, 1104, 44], 'old hood returns with the previous kit');
    assert.equal((await sql('SELECT * FROM clan_gear_requests')).length, 0);
    assert.equal((await active()).length, 0);
    await DB.removeCharacterFromClan(2, 0, 31);
    assert.deepEqual((await DB.fetchItems(2)).map(row => row.id), [101], 'private glove stays with its owner on departure');
    console.log('Whole set replacement, personal parts, capacity, stale claims and return passed');
}

const actorModule = invoke(global.path.actor);
const toggles = invoke('GameServer/Skills/ToggleSkills');
const { calculateStats } = actorModule, { syncEquipment } = toggles;
actorModule.calculateStats = toggles.syncEquipment = () => {};
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    actorModule.calculateStats = calculateStats;
    toggles.syncEquipment = syncEquipment;
    await DB.close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
});
