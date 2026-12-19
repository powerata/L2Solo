'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
process.env.BOT_GLOBAL_MARKET = 'true';
process.env.L2NODE_PROGRESSION_RATE = 'x1';
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('global-production');
require('../src/Global');
fixture.assertConfigured(options.default);

const DB = invoke('Database');
const Data = invoke('GameServer/DataCache');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Trade = invoke('GameServer/AfkTrade/AfkTradeService');
const Workshop = invoke('GameServer/Bot/Economy/CraftWorkshopService');
const Shops = invoke('GameServer/Bot/Economy/CraftShopService');
const Craft = invoke('GameServer/Bot/Economy/ColdCraftingService');
const Clans = invoke('GameServer/Clan/ClanEquipmentService');
const Shots = invoke('GameServer/Bot/Economy/ColdShotEconomyService');
const Policy = invoke('GameServer/Bot/Economy/ShotCraftPolicy');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const Stock = invoke('GameServer/Bot/Economy/CrafterStock');
const Disposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const BoardRules = require('../src/GameServer/AfkTrade/BoardRules');
const where = { locX: 83396, locY: 147904, locZ: -3400 };
const gludio = { locX: -12740, locY: 122771, locZ: -3100 };
const amount = (items, id) => items.filter(item => Number(item.selfId) === id).reduce((n, item) => n + Number(item.amount), 0);

async function seed(name, classId, items = []) {
    const accountName = 'bot_pop_' + name;
    const loc = classId === 56 ? where : gludio;
    await DB.createAccount(accountName, 'fixture');
    const characterId = Number((await DB.createCharacter(accountName, { name, classId, race: classId === 56 ? 4 : 0,
        sex: 0, face: 0, hair: 0, hairColor: 0, maxHp: 1000, maxMp: 600, ...loc })).insertId);
    await DB.execute(['UPDATE characters SET level=25,hp=1000,mp=600 WHERE id=?', [characterId]]);
    for (const [selfId, count, equipped = false] of [[57, 1000000], ...items]) {
        const item = Data.items.find(row => row.selfId === selfId);
        await DB.setItem(characterId, { selfId, name: item.template.name, amount: count, equipped,
            slot: item.etc?.slot || 0, stackable: !!item.etc?.stackable, enchant: 0 });
    }
    return Life.upsertState({ characterId, accountName, name, level: 25, phase: 'cold', activity: 'shopping',
        currentRegion: classId === 56 ? 'Giran' : 'Gludio', loc, inventory: Life.inventorySummaryFromItems(await DB.fetchItems(characterId)),
        adena: 1000000, vitals: { hp: 1000, maxHp: 1000, mp: 600, maxMp: 600 },
        stats: { classId, generatedCold: true, money: [36000, 1 / 36000, 0, 0] }, timing: {} }, 'global_production');
}
async function offer(seller, selfId, price, count = 1) {
    const row = (await DB.fetchItems(seller.characterId)).find(item => Number(item.selfId) === selfId);
    await Trade.publishBot(seller.characterId, { storeType: Trade.SELL, title: 'Materials', town: seller.currentRegion, ...seller.loc,
        lines: [{ objectId: row.id, name: row.name, selfId, count, price, enchant: 0,
            stackable: !!row.stackable, slot: row.slot }] });
}
async function choose(state) {
    const index = await Shots.marketSnapshot(Date.now(), state);
    const known = (await DB.fetchCharacterRecipes(state.characterId)).map(row => Number(row.recipeId));
    const step = Policy.decide(state, index, known);
    return step && Policy.unpackStep(Policy.packStep(step));
}
async function run() {
    await DB.init();
    Data.init();
    Workshop.init();
    await Life.init();
    await Trade.init();
    const recipe = Recipes.resolveByRecipeId(20);
    const scroll = Number(recipe.recipeItemId), product = Number(recipe.productId);
    assert.equal(Shops.stationOffers().recipes.length, 0);
    assert.equal(Craft.stationForRecipe(198), null);
    const empty = await Clans.craftingOptions({ id: 8, members: [] });
    assert.equal(empty.craftRecipes.length, 0);
    let dwarf = await seed('GSmith', 56);
    assert.equal(recipe.mpCost, 0);
    dwarf = await Life.upsertState({ ...dwarf, vitals: { ...dwarf.vitals, mp: 0 } }, 'zero_mp_crafter');
    await DB.execute(['UPDATE characters SET mp=0 WHERE id=?', [dwarf.characterId]]);
    const restored = { ...dwarf, stats: { ...dwarf.stats, gnomeStock: { [product]: { cost: 5, ceiling: 10, owed: 40 } } } };
    assert.deepEqual(Stock.townOffers(restored), []);
    assert.deepEqual(Stock.materialBids(restored), []);
    assert.equal(Stock.consignOffer(restored, product, 5), null);
    assert.equal(Disposition.gnomeAsk(restored, product, 17), 17);
    const enchant = invoke('GameServer/Bot/Economy/ColdSafeEnchantService');
    assert.deepEqual(enchant.scrollRestock({ ...dwarf, level: 65 }, () => true, () => 1), []);
    const weapon = Data.items.find(row => row.etc?.rank === 'c' && row.template?.kind?.startsWith('Weapon.') && row.etc.slot > 0);
    const armed = { level: 45, adena: 1000000000, inventory: {
        [weapon.selfId]: { selfId: weapon.selfId, amount: 1, equipped: true, enchant: 0, slot: weapon.etc.slot }
    } };
    const wanted = enchant.scrollPurchase(armed);
    assert.equal(wanted?.selfId, 951);
    assert(wanted.maxPrice > 0 && wanted.money < armed.adena);
    assert.equal(enchant.scrollPurchase({ ...armed, adena: armed.adena - wanted.money }), null);
    const oldShop = { ...dwarf, stats: { ...dwarf.stats, craftStationId: 'd_heavy',
        workshop: { entries: [{ recipeId: recipe.recipeId, price: 1 }] } } };
    Workshop.register(oldShop);
    assert.equal(Workshop.publicRecipeRows(dwarf.characterId).length, 0);
    assert.equal(Workshop.quote(oldShop, { characterId: 99 }, recipe.recipeId), null);
    assert.equal(Shops.listing(oldShop, [recipe.recipeId]), null);
    await Shops.ensureRecipes(dwarf.characterId, oldShop.stats.workshop);
    assert.equal((await DB.fetchCharacterRecipes(dwarf.characterId)).length, 0);
    assert.equal((await Clans.craftingOptions({ id: 8, members: [oldShop] })).craftRecipes.length, 0);
    Workshop.register(dwarf);
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 2 }, dwarf.characterId);
    await DB.setSkill({ selfId: 248, name: 'Crystallize', passive: false, level: 1 }, dwarf.characterId);
    const materialSeller = await seed('GBuyer', 0, [[45, 1]]);
    await offer(materialSeller, 45, 1000);
    assert.equal(await choose(dwarf), null, 'no unsolicited production without observed demand');
    const buyer = await seed('GHunter', 0);
    const request = price => Trade.publishBot(buyer.characterId, { storeType: Trade.BUY, town: buyer.currentRegion, ...buyer.loc,
        title: 'D shots', lines: [{ selfId: product, name: 'D Soulshot', count: 1560, price,
            enchant: 0, stackable: true, slot: 0 }] });
    await request(1);
    assert.equal(await choose(dwarf), null, 'a loss-making bid cannot justify the investment');
    await request(30);
    const seek = await choose(dwarf);
    assert.equal(seek?.recipeTarget, recipe.recipeId, 'a real bid supports a request for a missing scroll');
    dwarf = await Shots.execute(dwarf, seek, Date.now());
    assert.equal(dwarf.stats.shotRecipeDemand.itemId, scroll);
    assert(dwarf.stats.shotRecipeDemand.maxSpend > 0);
    assert.equal(dwarf.adena, 1000000);
    assert.equal((await DB.fetchCharacterRecipes(dwarf.characterId)).length, 0);
    assert.equal(amount(await DB.fetchItems(dwarf.characterId), product), 0);
    const scrollSeller = await seed('GSpoil', 0, [[scroll, 1]]);
    await offer(scrollSeller, scroll, 100);
    const learn = await choose(dwarf);
    assert.equal(learn?.recipeTarget, recipe.recipeId, 'a real bid funds a first book purchase');
    dwarf = await Shots.execute(dwarf, learn, Date.now());
    const shop = Shops.listing(dwarf, await DB.fetchCharacterRecipes(dwarf.characterId));
    assert.deepEqual(shop.entries.map(row => row.recipeId), [recipe.recipeId]);
    Workshop.register({ ...dwarf, stats: { ...dwarf.stats, workshop: shop } });
    assert.equal(Workshop.publicRecipeRows(dwarf.characterId)[0][7], 64);
    Workshop.register(dwarf);
    assert((await DB.fetchCharacterRecipes(dwarf.characterId)).some(row => Number(row.recipeId) === recipe.recipeId));
    assert.equal(amount(await DB.fetchItems(dwarf.characterId), scroll), 0);
    assert.equal(dwarf.adena, 999900);
    await DB.execute(['UPDATE characters SET clanId=? WHERE id=?', [8, dwarf.characterId]]);
    const team = await Clans.craftingOptions({ id: 8, members: [dwarf] });
    const provider = team.craftProviders[recipe.recipeId];
    assert.equal(provider.characterId, dwarf.characterId);
    assert.equal(provider.known, true);
    const assignment = { stats: { equipmentPlan: { clanGoal: { clanId: 8 }, craftProviders: team.craftProviders } } };
    assert.equal(Craft.stationForRecipe(recipe.recipeId, assignment)?.characterId, dwarf.characterId);
    await DB.execute(['UPDATE characters SET clanId=0 WHERE id=?', [dwarf.characterId]]);
    const produce = await choose(dwarf);
    assert.equal(produce?.craft?.recipeId, recipe.recipeId);
    const route = Shots.recheck(dwarf, produce.craft);
    const gross = route.expectedSold * route.salePrice;
    assert.equal(route.margin.expectedRevenue, gross - BoardRules.fee(gross));
    const result = await Shots.execute(dwarf, produce, Date.now());
    assert.equal(result.currentRegion, 'Giran');
    const items = await DB.fetchItems(dwarf.characterId);
    const produced = amount(items, product);
    assert(produced > 0 && produced % recipe.productCount === 0);
    assert.equal(result.vitals.mp, 0);
    assert.equal((await DB.execute(['SELECT mp FROM characters WHERE id=?', [dwarf.characterId]]))[0].mp, 0);
    assert.equal(amount(items, 1785), 0);
    assert.equal(amount(items, 45), 0);
    assert(result.adena < dwarf.adena);
    assert(result.stats.shotCraft.expectedProfit > 0);
    assert.equal(Trade.boardIndex().list(scroll, Trade.SELL).length, 0);
    assert.equal(Trade.boardIndex().list(45, Trade.SELL).length, 0);
    await invoke('GameServer/Bot/Economy/ColdMarketListingService').open(result, { town: result.currentRegion });
    const [owed] = await DB.execute(['SELECT COALESCE(SUM(amount),0) AS amount FROM board_settlements WHERE ownerId=? AND selfId=?',
        [buyer.characterId, product]]);
    const delivered = amount(await DB.fetchItems(buyer.characterId), product) + Number(owed.amount);
    let sale = delivered * 30;
    if (!delivered) {
        const listing = Trade.offers(product, Trade.SELL).find(row => row.sourceId === dwarf.characterId);
        assert(listing && listing.count > 0 && listing.count <= produced);
        const units = Math.min(100, listing.count);
        const client = await seed('GClient', 1, [[156, 1, true]]);
        const customer = await Life.upsertState({ ...client, stats: { ...client.stats,
            money: [77000, 1e-5, 1000, 0, 4e-5, 1000000, product] } }, 'global_funded_purchase');
        await Trade.buyFromShop(customer.characterId, listing.store, product, units,
            { lineId: listing.lineId, expectedPrice: listing.price, expectedRevision: listing.expectedRevision, coldState: customer });
        assert.equal(amount(await DB.fetchItems(customer.characterId), product), units);
        sale = units * listing.price;
        if (units < listing.count) await Trade.closeBotRecord(dwarf.characterId, listing.recordId);
    }
    const [income] = await DB.execute(['SELECT COALESCE(SUM(amount),0) AS amount FROM board_settlements WHERE ownerId=? AND selfId=57',
        [dwarf.characterId]]);
    const balance = amount(await DB.fetchItems(dwarf.characterId), 57) + Number(income.amount);
    assert.equal(balance, result.adena + sale - BoardRules.fee(sale), 'seller receives exact proceeds less one broker fee');
    const dealer = await seed('GDepot', 56, [[product, 80]]);
    await offer(dealer, product, 5, 80);
    const hunter = await seed('GStock', 1, [[156, 1, true]]);
    const funded = await Life.upsertState(require('./helpers/ratedKit')({ ...hunter, spotId: '-10_30', stats: { ...hunter.stats,
        money: [77000, 1e-5, 1000, 0, 4e-5, 1000000, product] } }), 'global_shot_kit');
    await invoke('GameServer/Bot/Economy/ColdMarketService').finishTownErrands(funded);
    const remaining = Trade.boardIndex().list(product, Trade.SELL).find(row => row.ownerId === dealer.characterId);
    assert(!remaining, 'a cold hunter buys the remote D shots during its ordinary town visit');
    assert(amount(await DB.fetchItems(hunter.characterId), product) >= 80);
    console.log('PASS global production from a real recipe purchase, gear, ore and funded buyer');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await DB.close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
});
