'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
process.env.BOT_GLOBAL_MARKET = 'true';
process.env.L2NODE_PROGRESSION_RATE = 'x1';
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('recipe-library-purchase');
require('../src/Global');
fixture.assertConfigured(options.default);

const DB = invoke('Database');
const Data = invoke('GameServer/DataCache');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Trade = invoke('GameServer/AfkTrade/AfkTradeService');
const Workshop = invoke('GameServer/Bot/Economy/CraftWorkshopService');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const Library = invoke('GameServer/Bot/Economy/ColdRecipeLibraryService');
const Counters = invoke('GameServer/Bot/Economy/MarketCounters');
const where = { locX: 83396, locY: 147904, locZ: -3400 };
const gludio = { locX: -12740, locY: 122771, locZ: -3100 };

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
        stats: { classId, generatedCold: true, money: [36000, 1 / 36000, 0, 0] }, timing: {} }, 'recipe_library_purchase');
}
async function offer(seller, selfId, price, count = 1) {
    const row = (await DB.fetchItems(seller.characterId)).find(item => Number(item.selfId) === selfId);
    await Trade.publishBot(seller.characterId, { storeType: Trade.SELL, title: 'Materials', town: seller.currentRegion, ...seller.loc,
        lines: [{ objectId: row.id, name: row.name, selfId, count, price, enchant: 0,
            stackable: !!row.stackable, slot: row.slot }] });
}
const knows = async (state, scroll) => (await DB.fetchCharacterRecipes(state.characterId))
    .some(row => Number(row.recipeId) === Number(Recipes.resolve(scroll).recipeId));

async function run() {
    await DB.init();
    Data.init();
    Workshop.init();
    await Life.init();
    await Trade.init();
    const artisan = await seed('Library', 56);
    const id = artisan.characterId;
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 2 }, id);
    const ssd = 1804, ssc = 1805, leather = 1814;
    const currentPrice = Counters.firstPrice(ssd);
    const futurePrice = Math.floor(Counters.firstPrice(ssc) / 4);
    assert(currentPrice > 1 && futurePrice > 0);
    const cheap = await seed('Cheap', 0, [[ssc, 1]]);
    await offer(cheap, ssc, futurePrice + 1);
    const stock = await seed('Basic', 0, [[ssd, 1]]);
    await offer(stock, ssd, currentPrice);

    const blocked = async (state, why) => assert.equal((await Library.review(state)).adena, state.adena, why);
    const withStats = stats => ({ ...artisan, stats: { ...artisan.stats, ...stats } });
    await blocked({ ...artisan, activity: 'hunting' }, 'town only');
    await blocked(withStats({ classId: 54 }), 'the spoiler does not collect');
    await blocked(withStats({ money: [36000, 1 / 36000, 1000000, 0] }), 'refill reserve');
    await blocked(withStats({ money: [36000, 1 / 36000, 0, 500] }), 'unfunded goals');
    await blocked(withStats({ money: [36000, 1 / 36000, 0, 0, 1, 1000000 - currentPrice, 900] }), 'funded goals');
    await blocked(withStats({ shotRecipeDemand: { itemId: 1814 } }), 'shot production takes priority');
    await blocked(withStats({ shotCraft: { preparing: { at: Date.now() } } }), 'production inputs take priority');
    await blocked(withStats({ clanMaterialDemand: { [ssd]: 1 } }), 'clan reservation');
    await blocked({ ...artisan, acceptedIncoming: { [ssd]: 1 } }, 'a scroll is on the way');
    await blocked(withStats({ marketErrand: { selfId: ssd, amount: 1, town: 'Giran', at: Date.now() } }), 'no double errand');
    const order = await seed('Waiting', 56);
    await Trade.publishBot(order.characterId, { storeType: Trade.BUY, town: order.currentRegion, ...order.loc,
        title: 'Order', lines: [{ selfId: ssd, count: 1, price: 1, enchant: 0, stackable: true, slot: 0 }] });
    await blocked(Life.cachedState(order.characterId), 'an outstanding bid already requests this scroll');
    const bank = await seed('Bank', 56);
    await DB.setWarehouseItem(bank.characterId, { selfId: ssd, amount: 1, name: 'Recipe' });
    await blocked(bank, 'warehouse stock also counts');
    const saves = await seed('Spare', 0, [[ssc, 1]]);
    await offer(saves, ssc, futurePrice);
    const [learned, duplicate] = await Promise.all([Library.review(artisan), Library.review(artisan)]);
    assert.equal(learned.adena, 1000000 - currentPrice);
    assert.equal(duplicate.adena, learned.adena);
    assert(await knows(learned, ssd), 'a current scroll takes priority over a bargain for later');
    assert(!learned.inventory[ssc]?.amount);
    const repeat = await seed('Repeat', 0, [[ssd, 1]]);
    await offer(repeat, ssd, 1);
    const early = await Library.review(learned);
    assert.equal(early.adena, learned.adena - futurePrice);
    assert.equal(early.inventory[ssc].amount, 1);
    assert(!await knows(early, ssc));
    const another = await seed('Later', 0, [[ssc, 1]]);
    await offer(another, ssc, 1);
    await blocked(early, 'a known scroll and a held scroll are both excluded');
    assert.equal((await Library.review(artisan)).adena, early.adena, 'a stale shopping visit cannot pay again');
    assert.equal((await DB.fetchItems(id)).find(row => Number(row.selfId) === 57).amount, early.adena);
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 4 }, id);
    await DB.execute(['UPDATE characters SET level=40,classId=57 WHERE id=?', [id]]);
    const promoted = await Life.upsertState({ ...early, level: 40, stats: { ...early.stats, classId: 57 } }, 'promoted');
    const ready = await Library.review(promoted);
    assert(await knows(ready, ssc));
    assert(!ready.inventory[ssc]?.amount);
    assert.equal(ready.adena, early.adena, 'the saved scroll is learned without another purchase');
    const drops = await seed('Drops', 56, [[leather, 1]]);
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 2 }, drops.characterId);
    const reserved = { ...drops, inventory: { ...drops.inventory, [leather]: { ...drops.inventory[leather], reservedAmount: 1 } } };
    await Life.learnCraftableRecipes(reserved);
    assert(!await knows(drops, leather));
    const automatic = await Life.learnCraftableRecipes(drops);
    assert(await knows(automatic, leather), 'learn a resource scroll found without a craft goal');
    const supplies = await seed('Leather', 0, [[leather, 1]]);
    await offer(supplies, leather, 1);
    const materials = await Library.review(ready);
    assert(await knows(materials, leather));
    assert.equal(materials.adena, ready.adena - 1);
    console.log('PASS autonomous one-copy library purchases, automatic learning, budgets and prior commitments');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await DB.close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
});
