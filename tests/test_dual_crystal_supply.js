'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('dual-crystals');
process.env.BOT_GLOBAL_MARKET = 'true';
require('../src/Global');
fixture.assertConfigured(options.default);
const Data = invoke('GameServer/DataCache');
Data.init({ validate: false });
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const DB = invoke('Database'), Life = invoke('GameServer/Bot/Population/BotLifeState');
const Native = require('./helpers/nativeMarketFixture');
const Supply = invoke('GameServer/Bot/Economy/DualCrystalSupply');
const Shop = invoke('GameServer/World/Generics/NpcShopBuyLists');
const Packet = invoke('GameServer/Bot/Economy/StatsPacket');
const TripPayment = invoke('GameServer/Bot/Travel/TripPayment');
const giran = { locX: 83396, locY: 147904, locZ: -3400 };
const field = { locX: 78088, locY: 124933, locZ: -2792 };
const price = 1989900;

async function seed(id, skill, adena = 10000000, loc = giran, money = [0, 0, 0, 0]) {
    const accountName = `bot_dual_${id}`, name = `Smith${id}`, classId = skill ? 57 : 55;
    await Native.character(DB, id, name, accountName, loc);
    await DB.execute(['UPDATE characters SET level=44,classId=?,race=4 WHERE id=?', [classId, id]]);
    if (skill) await DB.setSkill({ selfId: 248, name: 'Crystallize', level: skill, passive: true }, id);
    await DB.setItem(id, { selfId: 57, name: 'Adena', amount: adena });
    for (const selfId of [123, 129, 2523]) {
        const item = Data.items.find(row => row.selfId === selfId);
        await DB.setItem(id, { selfId, name: item.template.name, amount: 1, enchant: 3,
            equipped: selfId === 123, slot: item.etc.slot });
    }
    return Life.upsertState({ characterId: id, name, accountName, level: 44, phase: 'cold', activity: 'shopping',
        currentRegion: 'Giran', loc, adena, inventory: Life.inventorySummaryFromItems(await DB.fetchItems(id)),
        vitals: { hp: 100, maxHp: 100, mp: 73, maxMp: 100 },
        stats: { classId, money, coldCombat: { skills: await DB.fetchSkills(id) } } }, 'dual_fixture');
}
const buy = (state, proposal) => DB.applyBotImprovement(state.characterId, proposal, { coldState: state });
const history = id => DB.readHistory([`SELECT selfId,quantity,unitPrice,totalPrice FROM market_trades
    WHERE buyerCharacterId=? AND channel='npc_buy' AND town='Giran' ORDER BY selfId`, [id]]);

async function run() {
    try {
        await DB.init();
        await Life.init();
        const smith = await seed(9311, 2), guest = await seed(9312, 0);
        const own = Supply.best(smith), service = Supply.best(guest);
        assert.deepEqual([own.productId, own.smithId, own.price, own.net, own.crystalId], [2523, 7300, price, 784, 1459]);
        assert.deepEqual([service.mode, service.npcId, service.net], ['station', 90001, 666]);
        assert.equal(own.mode, 'self');
        assert.equal(own.unitPrice, price / 784);
        assert.deepEqual(Supply.smithQuote(), own);
        assert.equal(Supply.best(smith, () => []), null);
        assert.equal(Supply.best(smith, id => Shop.townOffers().offersFor(id).filter(row => row.town !== 'Giran')), null);
        assert.equal(Supply.best(smith, id => Shop.townOffers().offersFor(id).map(row => ({ ...row, available: false }))), null);
        const alternate = Supply.best(smith, id => id === 123 ? [] : Shop.townOffers().offersFor(id));
        assert.notEqual(alternate.productId, own.productId);
        assert.ok(alternate.unitPrice > own.unitPrice);
        for (const id of [own.smithId, service.npcId]) {
            const original = Data.npcSpawns;
            try {
                Data.npcSpawns = original.map(zone => ({ spawns: zone.spawns.filter(row => row.selfId !== id) }));
                assert.equal(Supply.best(guest), null);
                assert.equal(Supply.best(smith)?.productId, id === own.smithId ? undefined : own.productId);
                await assert.rejects(buy(guest, service), /improvement_source_changed/);
            } finally { Data.npcSpawns = original; }
        }
        const initial = await DB.fetchItems(smith.characterId);
        const unchanged = rows => rows.filter(row => [123, 129, 2523].includes(row.selfId));
        for (const invalid of [{ amount: 0 }, { amount: 17 }, { amount: 1.5 }, { price: 1 }, { net: 9999 },
            { crystalId: 1462 }, { recipeId: 1 }, { smithId: 1 }, { materials: own.materials.slice(1) }])
            await assert.rejects(buy(smith, { ...own, ...invalid }), /improvement_source_changed/);
        Config.globalMarket = false;
        assert.equal(Supply.best(smith), null);
        assert.equal(Supply.smithQuote(), null);
        await assert.rejects(buy(smith, own), /improvement_source_changed/);
        Config.globalMarket = true;
        await assert.rejects(buy(guest, own), /improvement_source_changed/);
        await assert.rejects(buy(await seed(9313, 1), own), /improvement_source_changed/);
        await assert.rejects(buy(await seed(9314, 2, price - 1), own), /improvement_missing_materials/);
        await assert.rejects(buy(await seed(9315, 2, price, field), own), /improvement_source_changed/);
        const money = Packet.money({ hourAdena: 100000, moneyPrice: 0.00001, refillReserve: 1, firstUnfundedPrice: 0 });
        await assert.rejects(buy(await seed(9316, 2, price, giran, money), own), /improvement_missing_materials/);
        const traveller = await seed(9317, 2, price + 14000);
        const paid = await Life.upsertState(TripPayment.payCold(traveller, { fee: 12200 }), 'fare_pending');
        assert.equal(Native.amount(await DB.fetchItems(9317), 57), price + 14000);
        const delivered = await buy(paid, own);
        assert.equal(Native.amount(delivered.items, 57), 1800);
        assert.equal(delivered.coldLifeRow.adena, 1800);
        const stale = await seed(9318, 2, price);
        await DB.execute(['UPDATE items SET amount=amount-1 WHERE characterId=9318 AND selfId=57']);
        await assert.rejects(buy(stale, own), /improvement_missing_materials/);
        const full = await seed(9319, 2);
        await DB.execute([`INSERT INTO items(selfId,name,amount,characterId)
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<95)
            SELECT 123,'Saber',1,9319 FROM n`]);
        await assert.rejects(buy(full, own), /improvement_source_changed/);
        const overflow = await seed(9320, 2);
        await DB.setItem(9320, { selfId: 1459, name: 'C Crystal', amount: 2147483640 });
        await assert.rejects(buy(overflow, own), /improvement_source_changed/);
        const funded = Packet.money({ hourAdena: 100000, moneyPrice: 0.00001, refillReserve: 1, firstUnfundedPrice: 0 });
        Packet.addFunded(funded, 0.0001, price, 1459, Packet.MONEY_ROWS, 'kit');
        const ranked = await seed(9321, 2, price + 1, giran, funded);
        const funding = { r: 0.0001, root: Packet.rootId('kit') };
        await assert.rejects(buy(ranked, { ...own, funding: { ...funding, free: true } }), /improvement_missing_materials/);
        const committed = await buy(ranked, { ...own, funding });
        assert.equal(Packet.fundedCumulative(Life.acceptLifecycleRow(committed.coldLifeRow, 'paid').stats.money, 0), 0);
        const read = Shop.rowForNpc;
        try {
            Shop.rowForNpc = (npc, id) => id === 123 ? { price: 400 } : read(npc, id);
            await assert.rejects(buy(smith, own), /improvement_source_changed/);
        } finally { Shop.rowForNpc = read; }
        await DB.execute([`CREATE TEMP TRIGGER fail_dual BEFORE INSERT ON items WHEN NEW.characterId=9311 AND NEW.selfId=1459
            BEGIN SELECT RAISE(ABORT,'dual rollback'); END`]);
        await assert.rejects(buy(smith, own), /dual rollback/);
        await DB.execute(['DROP TRIGGER fail_dual']);
        assert.deepEqual(await DB.fetchItems(smith.characterId), initial);
        assert.deepEqual(await history(smith.characterId), []);
        const result = await buy(smith, { ...own, amount: 2 });
        const fresh = Life.acceptLifecycleRow(result.coldLifeRow, 'dual_complete');
        assert.equal(fresh.adena, smith.adena - price * 2);
        assert.equal(fresh.inventory[1459].amount, 1568);
        assert.equal(fresh.vitals.mp, smith.vitals.mp);
        assert.equal(fresh.stats.lastImprovement.spent, price * 2);
        assert.deepEqual(unchanged(result.items), unchanged(initial), 'worn and spare blades survive the conversion');
        assert.deepEqual((await history(smith.characterId)).map(row => [row.selfId, row.quantity, row.unitPrice, row.totalPrice]),
            [[123, 2, 449900, 899800], [129, 2, 1540000, 3080000]]);
        await assert.rejects(buy(smith, own), /economy_state_changed/);
        const another = await buy(fresh, own);
        assert.equal(Native.amount(another.items, 1459), 2352);
        const outside = await buy(guest, service);
        assert.equal(Native.amount(outside.items, 1459), 666);
        assert.equal(outside.spent, price);
        console.log('PASS dual blades bought in Giran, combined and crystallized in one transaction');
    } finally {
        await DB.close();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
