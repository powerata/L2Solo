'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
process.env.BOT_GLOBAL_MARKET = 'true';
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('recipe-surplus-market');
require('../src/Global');
fixture.assertConfigured(options.default);
const Data = invoke('GameServer/DataCache');
const Database = invoke('Database');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Disposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const Listing = invoke('GameServer/Bot/Economy/MarketListingPolicy');
const Pricing = invoke('GameServer/Bot/Economy/MarketPricing');
const Market = invoke('GameServer/Bot/Economy/BotAfkMarketService');
const Workshops = invoke('GameServer/Bot/Economy/CraftWorkshopService');
const Suppliers = invoke('GameServer/Clan/ClanSupplyPolicy');
const Providers = invoke('GameServer/Bot/Economy/WishProviders');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const Library = invoke('GameServer/Bot/Economy/CrafterRecipeLibrary');
const Sources = invoke('GameServer/Items/ItemAcquisitionCatalog');
const Board = invoke('GameServer/AfkTrade/AfkTradeService');
const { BoardIndex } = require('../src/GameServer/AfkTrade/BoardIndex');
const Native = require('./helpers/nativeMarketFixture');

const seller = 938010;
const point = { locX: 83396, locY: 147904, locZ: -3400 };
const bot = { characterId: seller, accountName: 'bot_recipe_seller', name: 'ScrollSeller', phase: 'cold',
    activity: 'shopping', loc: point, currentRegion: 'Giran', level: 40, stats: { classId: 0 },
    vitals: { hp: 100, maxHp: 100 }, timing: {} };
const scroll = (selfId, amount) => ({ selfId, amount, stackable: true, kind: 'Other.Recipe' });
const optionsForSale = { now: 1800000000000, board: new BoardIndex(), keptAmounts: {},
    npcOffersFor: () => [], findSpot: () => null };

async function run() {
    Data.init(); Database.init();
    const scrolls = Data.items.filter(item => Disposition.isMarketRecipeItem(item) && Sources.hasSource(item.selfId));
    assert(scrolls.some(row => row.template.price === 0));
    for (const { selfId } of scrolls) {
        const state = { ...bot, inventory: { [selfId]: scroll(selfId, 2) } };
        const sale = Listing.evaluate(state, optionsForSale);
        assert.equal(sale.listings[0]?.count, 2, `scroll ${selfId} needs no standing bid`);
        assert(sale.listings[0].price > 0);
        assert.equal(sale.npc.length, 0);
        assert.equal(sale.warehouse.length, 0);
    }

    const id = 1666, recipe = Recipes.resolve(id);
    const state = { ...bot, inventory: { [id]: scroll(id, 4) } };
    const amounts = current => Disposition.saleCandidates(current, optionsForSale).find(row => row.selfId === id)?.count || 0;
    const future = Recipes.resolve(5474);
    const apprentice = { ...bot, level: 20, stats: { classId: 56 }, inventory: { 5474: scroll(5474, 3) } };
    assert(!Disposition.canLearnRecipe(apprentice, apprentice.inventory[5474]));
    assert(Library.keepsScroll(apprentice, future));
    assert.equal(Listing.evaluate(apprentice, optionsForSale).listings[0]?.count, 2, 'save one scroll for a future craft level');
    assert.equal(Listing.prioritizeListings([{ selfId: 1864, price: 500 }, { selfId: id, price: 10 }], optionsForSale)[0].selfId,
        id, 'an inexpensive scroll has a place among lots without demand');
    assert.equal(Disposition.npcLiquidationCandidates(state).length, 0);
    assert.equal(Providers.liquidationCandidates(state, { stock: () => ({ itemId: 1464, target: 0 }) }).length, 0);
    const full = Listing.evaluate(state, { ...optionsForSale, slots: 0 });
    assert.equal(full.decisions[0].action, 'keep');
    assert.equal(full.npc.length, 0);
    const exhausted = { ...optionsForSale, demandFor: () => ({ known: true, applicableUnits: 0, delayHours: 0 }) };
    const sale = Listing.evaluate(state, exhausted);
    assert.equal(sale.listings[0].count, 4);
    assert(Number.isNaN(sale.decisions[0].priced.ask.money), 'a waiting quote gives no guaranteed proceeds');
    const line = { ownerId: seller, recordId: id, lineId: id, selfId: id, storeType: 1, custodyPolicy: 0,
        count: 4, price: 1, town: 'Giran', revision: 1,
        pricing: Pricing.lineState(id, Listing.traderContext(state, exhausted), { price: 1 }) };
    const review = Pricing.look(state, [line], { ...Listing.traderContext(state, exhausted),
        reviewReasons: new Map([[line.lineId, 2]]) });
    assert.equal(review?.withdrawals.length || 0, 0);
    assert(review.reprices[0]?.price > 1, 'a review keeps the backed quote when the NPC would pay more');

    assert.equal(amounts({ ...state, inventory: { [id]: { ...scroll(id, 4), assignedClan: true } } }), 0);
    assert.equal(amounts({ ...state, stats: { classId: 0, clanMaterialDemand: { [id]: 2 } } }), 2);
    assert.equal(amounts({ ...state, stats: { classId: 0, craftHold: [['craft', [[id, 3]]]] } }), 1);
    Suppliers.useRowSource(clanId => clanId === 42 ? [42, 1, [[id, 2]], 1] : undefined);
    const member = { ...state, clanId: 42, stats: { classId: 57 } };
    assert.equal(amounts(member), 1, 'one scroll for learning and two for the clan');
    assert.equal(amounts({ ...member, inventory: { [id]: scroll(id, 3) } }), 0);
    await Native.character(Database, seller, bot.name, bot.accountName, point);
    await Database.setCharacterRecipe(seller, recipe.recipeId, recipe.type);
    await Workshops.knownFor(seller);
    assert.equal(amounts(member), 2, 'a learned recipe frees the extra copy on the same bag');
    Suppliers.useRowSource();
    assert.equal(amounts(member), 4, 'fulfilled clan needs release every remaining copy');

    const ids = [1666, 1786, 1787, 1788, 5474, 4942];
    for (const selfId of ids) await Database.setItem(seller, { selfId, name: 'Recipe', amount: 3, stackable: true });
    const stock = await Database.fetchItems(seller);
    const inventory = Life.inventorySummaryFromItems(stock);
    await Life.upsertState({ ...apprentice, inventory, stats: { classId: 56, clanMaterialDemand: { [id]: 2 } } }, 'clan_request');
    for (const selfId of [1666, 1786, 5474]) {
        const stale = { objectId: stock.find(row => row.selfId === selfId).id, selfId, name: 'Recipe', count: 3, price: 10, stackable: true };
        await assert.rejects(Board.publishBot(seller, { kind: 'shop', storeType: 1, title: 'Stale lot',
            town: 'Giran', ...point, lines: [stale] }), /economy_material_protected/);
        assert.equal(Native.amount(await Database.fetchItems(seller), selfId), 3);
    }
    await Database.setCharacterRecipe(seller, future.recipeId, future.type);
    const learned = await Board.publishBot(seller, { kind: 'shop', storeType: 1, title: 'Known recipe',
        town: 'Giran', ...point, lines: [{ objectId: stock.find(row => row.selfId === 5474).id,
            selfId: 5474, name: 'Recipe', count: 3, price: 10, stackable: true }] });
    assert.equal(learned.lines[0].count, 3, 'the native writer uses the current learned book');
    await Board.closeBotRecord(seller, learned.id);
    const live = await Life.upsertState({ ...bot, inventory }, 'surplus_scrolls');
    assert.equal(await Life.applyNpcLiquidation(live, [{ selfId: id, count: 3, npcPrice: 100 }]), live);
    const result = await Market.listOnBoard(live, { ...optionsForSale, planTowns: new Map(ids.map(key => [key, 'Giran'])) });
    assert.equal(result.listed, ids.length, result.reason);
    const records = Board.ownerRecords(seller);
    assert(records.some(row => row.kind === 'shop'));
    assert(records.some(row => row.kind === 'sell_ad'));
    assert(records.every(row => row.custodyPolicy !== 1));
    const offered = records.flatMap(row => row.lines);
    const bag = await Database.fetchItems(seller);
    assert.equal(Native.amount(bag, 57), 0);
    for (const selfId of ids) {
        assert.equal(Native.amount(bag, selfId), 0);
        assert.equal(offered.filter(row => row.selfId === selfId).reduce((sum, row) => sum + row.count, 0), 3);
    }
    const ad = records.find(row => row.kind === 'sell_ad');
    const more = ad.lines[0].selfId;
    await Database.setItem(seller, { selfId: more, name: 'Recipe', amount: 2, stackable: true });
    const replenished = await Life.upsertState({ ...bot,
        inventory: Life.inventorySummaryFromItems(await Database.fetchItems(seller)) }, 'new_drops');
    await Market.listOnBoard(replenished, { ...optionsForSale, planTowns: new Map(ids.map(key => [key, 'Giran'])) });
    const latest = Board.ownerRecords(seller);
    const increased = latest.flatMap(record => record.lines).filter(line => line.selfId === more);
    assert.deepEqual(increased.map(line => line.count), [5], 'new copies extend the existing escrow exactly once');
    assert.equal(Native.amount(await Database.fetchItems(seller), more), 0);
    for (const record of latest) await Board.closeBotRecord(seller, record.id);
    const returned = await Database.fetchItems(seller);
    for (const selfId of ids) assert.equal(Native.amount(returned, selfId), selfId === more ? 5 : 3);
    console.log(`PASS ${scrolls.length} supported recipe scrolls, reserves, review, native shop and ad custody`);
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    Suppliers.useRowSource();
    await Board._resetForTests();
    await Database.close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
});
