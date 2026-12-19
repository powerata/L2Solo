'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixture = require('./helpers/isolatedSocialDatabase')('clan-gear-protection');
require('./helpers/databaseIsolation');
require('../src/Global');
fixture.assertConfigured(options.default);
const DB = invoke('Database');
const Backpack = invoke('GameServer/Actor/Backpack');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Summary = invoke('GameServer/Bot/Population/InventorySummary');
const Loot = invoke('GameServer/Bot/Population/RoundLoot');
const Disposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const Wealth = invoke('GameServer/Bot/Economy/WealthCraftDecision');
const Enchant = invoke('GameServer/Items/C4EnchantRules');
const sql = (statement, ...args) => DB.execute([statement, args]);
const selfId = 6581; // Haste variant, not the base template.
const weapon = { selfId, name: 'Haste', amount: 1, enchant: 4, slot: 7 };
const personal = 101, loan = 102;

async function seed() {
    await sql("INSERT INTO accounts(username,password) VALUES ('bot_gear','x')");
    await sql("INSERT INTO clans(id,name,level,leaderId) VALUES (10,'Team',1,1)");
    for (const id of [1, 2]) {
        await sql(`INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,'bot_gear',?,1,0,75,500,200,0,0,0,0,1,1,1,10)`, id, 'Gear' + id);
        await sql(`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,statsJson,updatedAt)
            VALUES (?,'bot_gear',?,'cold','hunting','{}',1)`, id, 'Gear' + id);
    }
    await sql(`INSERT INTO clan_simulation_clans(clanId,version,mode,createdAt,updatedAt,stateJson)
        VALUES (10,1,'autonomous',1,1,'{"goal":{"goalKey":"buy"}}')`);
    await sql(`INSERT INTO items(id,selfId,name,amount,enchant,equipped,slot,characterId,clanOwnerId,clanLoanSlot)
        VALUES (?, ?, 'Haste', 1,4,0,0,1,0,0), (?, ?, 'Haste', 1,4,0,0,1,10,7)`, personal, selfId, loan, selfId);
}

async function liveAndCold() {
    const rows = await DB.fetchItems(1);
    const bag = new Backpack({ id: 1, paperdoll: {}, items: rows });
    const mine = bag.fetchItemRaw(personal), held = bag.fetchItemRaw(loan);
    const deposit = invoke('GameServer/Clan/ClanWarehousePolicy').isClanWarehouseCandidate;
    for (const row of rows) {
        assert.equal(deposit(row, { demand: { [selfId]: 1 } }), row.id === personal);
    }
    assert.equal(held.fetchClanOwnerId(), 10);
    assert.equal(mine.fetchClanOwnerId(), 0);
    for (const rule of [invoke('GameServer/Items/NpcSellRules').canSell,
        invoke('GameServer/Warehouse/WarehouseItemRules').canDeposit,
        invoke('GameServer/PkDropPolicy').eligible,
        item => Enchant.validTarget(item, { target: 'weapon', grade: Enchant.gradeOf(item) })]) {
        assert.ok(rule(mine), rule.name);
        assert.equal(rule(held), false, rule.name);
    }
    bag.deleteItem({ actor: { isDead: () => false } }, loan, 1, () => assert.fail('loan removed'));
    bag.dropItem({ actor: { isDead: () => false } }, loan, 1, 0, 0, 0);
    bag.updateAmount(loan, 0);
    assert.equal(bag.fetchItemRaw(loan).fetchAmount(), 1);
    const materials = invoke('GameServer/Crafting/CraftMaterials');
    assert.equal(materials.materialPlan({ fetchItems: () => [held] }, [{ selfId, amount: 1 }]), null);
    assert.deepEqual(materials.materialPlan({ fetchItems: () => [held, mine] }, [{ selfId, amount: 1 }]), [{ item: mine, amount: 1 }]);
    const inventory = Summary.read(Summary.saved(Life.inventorySummaryFromItems(bag.fetchItems())));
    assert.deepEqual(Summary.canonicalize(inventory)[selfId].instances,
        Summary.canonicalize(Life.inventorySummaryFromItems(rows))[selfId].instances);
    const state = { characterId: 1, inventory, stats: {} };
    for (const free of [Wealth.freeAmount, Disposition.saleFreeAmount]) {
        assert.equal(free(state, inventory[selfId]), 1);
    }
    const attempted = await Life.applyNpcLiquidation(state, [{ selfId, count: 1, enchant: 4, objectIds: [loan], npcPrice: 1 }]);
    assert.equal(attempted, state, 'a forged sale of a loan does not pay adena');
    const take = objectIds => Loot.removeFrom(inventory, [{ selfId, count: 1, enchant: 4, objectIds }]);
    assert.deepEqual(take([loan]), inventory);
    assert.deepEqual(take()[selfId].instances.map(copy => copy.id), [loan]);
    const reduced = Summary.completeInstances({ ...inventory[selfId], amount: 1 });
    assert.equal(reduced.instances[0].id, loan);
    assert.equal(reduced.instances[0].clanOwnerId, 10);
    const worn = structuredClone(inventory);
    Object.assign(worn[selfId], { equipped: true, equippedSlots: [7], equippedCount: 1 });
    Object.assign(worn[selfId].instances.find(copy => copy.id === loan), { equipped: true, slot: 7 });
    await DB.syncInventorySummary(1, worn);
    const active = (await DB.fetchItems(1)).find(row => row.id === loan);
    assert.deepEqual([active.equipped, active.slot, active.selfId, active.enchant, active.clanOwnerId], [1, 7, selfId, 4, 10]);
    await DB.syncInventorySummary(1, inventory);
    for (const change of [{ id: personal }, { clanOwnerId: 20 }, { enchant: 5 }]) {
        const forged = structuredClone(inventory);
        Object.assign(forged[selfId].instances.find(copy => copy.id === loan), change);
        await assert.rejects(DB.syncInventorySummary(1, forged), /clan_gear_changed/);
    }
    const stale = structuredClone(inventory);
    delete stale[selfId].instances.find(copy => copy.id === loan).clanOwnerId;
    stale[selfId].amount = 0;
    await DB.syncInventorySummary(1, stale, 'resolve');
    assert.equal((await DB.fetchItems(1)).length, 2);
}

async function transactions() {
    const before = await DB.fetchItems(1);
    const sale = objectId => ({ objectId, selfId, amount: 1, expectedAmount: 1, price: 250 });
    await assert.rejects(DB.sellItemsToNpc(1, [sale(personal), sale(loan)], () => {}), /npc_sale_item_changed/);
    await assert.rejects(DB.buyFromLivePrivateStore(2, { sellerId: 1, selfId, objectId: loan, amount: 1,
        price: 250, validate: () => {} }), /private_store_stock_changed/);
    const lines = [{ objectId: loan, selfId, count: 1, enchant: 4, price: 250 }];
    await assert.rejects(DB.createAfkTradeShop(1, { storeType: 1, lines }), /inventory_item_changed/);
    await assert.rejects(DB.createAfkTradeShop(1, { kind: 'sell_ad', storeType: 1, lines }), /invalid_afk_trade_source/);
    assert.deepEqual(await DB.fetchAfkTradeShops(1), []);
    await assert.rejects(DB.transferInventoryBetweenCharacters([{ fromCharacterId: 1, toCharacterId: 2,
        sourceItemId: loan, selfId, amount: 1 }]), /inventory item changed/);
    await assert.rejects(DB.transferInventoryToWarehouse(1, { ...weapon, id: loan }), /inventory item changed/);
    await assert.rejects(DB.crystallizeInventoryItem(1, { sourceId: loan, sourceSelfId: selfId,
        crystalId: 1462, crystalAmount: 20 }), /crystallize source changed/);
    await assert.rejects(DB.setItem(1, { ...weapon, clanOwnerId: 10 }), /clan_gear_changed/);
    await assert.rejects(DB.deleteItem(1, loan), /clan gear is on loan/);
    await assert.rejects(DB.updateItemAmount(1, loan, 9), /clan gear is on loan/);
    await assert.rejects(DB.updateItemEnchantLevel(1, loan, 9), /clan gear is on loan/);
    assert.deepEqual(await DB.fetchItems(1), before);
    assert.deepEqual(await DB.fetchItems(2), []);
    await DB.sellItemsToNpc(1, [sale(personal)], () => {});
    await DB.deleteGearItems(1);
    await DB.deleteItems(1);
    assert.deepEqual(await DB.fetchItems(1), before.filter(row => row.id === loan));
}

async function receipt() {
    const old = await DB.setItem(2, weapon);
    assert.equal(old.clanOwnerId, undefined);
    await sql(`INSERT INTO clan_gear_commissions(characterId,clanId,recipientId,itemId,slot,goalKey)
        VALUES (2,10,1,?,7,'buy')`, selfId);
    const awards = await DB.setItemInstances(2, { ...weapon, amount: 2 });
    assert.deepEqual(awards.map(packet => packet.clanOwnerId), [10, undefined]);
    const rows = await DB.fetchItems(2);
    const borrowed = rows.filter(row => row.clanOwnerId);
    assert.deepEqual(borrowed.map(row => row.id), [awards[0].insertId]);
    const summary = Life.inventorySummaryFromItems(rows);
    await DB.syncInventorySummary(2, summary);
    assert.equal(Wealth.freeAmount({ stats: {} }, summary[selfId]), 2);
    await DB.deleteGearItems(2);
    assert.deepEqual((await DB.fetchItems(2)).map(row => row.id), [awards[0].insertId]);
}

async function main() {
    invoke('GameServer/DataCache').init();
    DB.init();
    await seed();
    await liveAndCold();
    await transactions();
    await receipt();
    console.log('Clan loans survive inventory, transfer, cold sync and commissioned awards');
}

main().finally(async () => { await DB.close(); fs.rmSync(fixture.directory, { recursive: true, force: true }); })
    .catch(error => { console.error(error); process.exitCode = 1; });

