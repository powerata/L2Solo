'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
process.env.BOT_GLOBAL_MARKET = 'true';
process.env.L2NODE_PROGRESSION_RATE = 'x1';
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('dual-crystal-shots');
require('../src/Global');
fixture.assertConfigured(options.default);

const DB = invoke('Database');
const Data = invoke('GameServer/DataCache');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Trade = invoke('GameServer/AfkTrade/AfkTradeService');
const Workshop = invoke('GameServer/Bot/Economy/CraftWorkshopService');
const Shots = invoke('GameServer/Bot/Economy/ColdShotEconomyService');
const Policy = invoke('GameServer/Bot/Economy/ShotCraftPolicy');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const BoardRules = require('../src/GameServer/AfkTrade/BoardRules');
const probe = require('./helpers/workerEconomyDecision');
const Codec = invoke('GameServer/Bot/Economy/RecipeBookCodec');
const { rowOf } = require('../src/GameServer/AfkTrade/BoardIndex');
const where = { locX: 83396, locY: 147904, locZ: -3400 };
const gludio = { locX: -12740, locY: 122771, locZ: -3100 };
const amount = (items, id) => items.filter(item => Number(item.selfId) === id).reduce((n, item) => n + Number(item.amount), 0);

async function seed(name, classId, items = []) {
    const accountName = 'bot_pop_' + name;
    const loc = classId === 57 ? where : gludio;
    await DB.createAccount(accountName, 'fixture');
    const characterId = Number((await DB.createCharacter(accountName, { name, classId, race: classId === 57 ? 4 : 0,
        sex: 0, face: 0, hair: 0, hairColor: 0, maxHp: 1000, maxMp: 600, ...loc })).insertId);
    await DB.execute(['UPDATE characters SET level=49,hp=1000,mp=0 WHERE id=?', [characterId]]);
    for (const [selfId, count, equipped = false] of [[57, 6000000], ...items]) {
        const item = Data.items.find(row => row.selfId === selfId);
        await DB.setItem(characterId, { selfId, name: item.template.name, amount: count, equipped,
            slot: item.etc?.slot || 0, stackable: !!item.etc?.stackable, enchant: 0 });
    }
    return Life.upsertState({ characterId, accountName, name, level: 49, phase: 'cold', activity: 'shopping',
        currentRegion: classId === 57 ? 'Giran' : 'Gludio', loc, inventory: Life.inventorySummaryFromItems(await DB.fetchItems(characterId)),
        adena: 6000000, vitals: { hp: 1000, maxHp: 1000, mp: 0, maxMp: 600 },
        stats: { classId, generatedCold: true, money: [36000, 1 / 36000, 0, 0] }, timing: {} }, 'dual_crystal_shots');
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
    const recipe = Recipes.resolveByRecipeId(21);
    const seller = await seed('ScrollSmith', 0, [[1805, 1]]);
    await offer(seller, 1805, 55760);
    let smith = await seed('BulkSmith', 57, [[123, 1, true]]);
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 4 }, smith.characterId);
    await DB.setSkill({ selfId: 248, name: 'Crystallize', passive: false, level: 2 }, smith.characterId);
    const quote = require('../src/GameServer/Bot/Economy/DualCrystalSupply').best(smith);
    assert(quote && quote.mode === 'self' && quote.town === 'Giran');
    assert(quote.materials.every(row => Data.items.find(item => item.selfId === row.selfId).etc.rank === 'd'));
    assert.equal(quote.price, quote.materials.reduce((sum, row) => sum + row.amount * row.price, 0));
    const buyer = await seed('CBuyer', 0);
    const request = (count, price, selfId = recipe.productId) =>
        Trade.publishBot(buyer.characterId, { storeType: Trade.BUY, town: buyer.currentRegion, ...buyer.loc,
            title: 'Hunting', lines: [{ selfId, count, price, enchant: 0, stackable: true, slot: 0 }] });
    await request(1260, 33);
    assert.equal(await choose(smith), null, 'a small order cannot cover the one-off scroll price');
    await request(476 * 24, 33);
    assert.equal(await choose({ ...smith, adena: quote.price - 1 }), null,
        'the smith must have enough cash to buy both D swords up front');
    assert.equal(await choose({ ...smith, stats: { ...smith.stats, money: [36000, 1 / 36000, 5000000, 0] } }), null,
        'a production investment cannot spend the refill reserve');
    const learn = await choose(smith);
    assert.equal(learn?.recipeTarget, 21, 'sufficient funded demand supports the missing scroll and a pair');
    assert.equal(learn.recipeRoute.gear[0], quote.selfId);
    smith = await Shots.execute(smith, learn, Date.now());
    assert.equal(smith.adena, 6000000 - 55760);
    assert((await DB.fetchCharacterRecipes(smith.characterId)).some(row => row.recipeId === 21));
    const step = await choose(smith);
    assert.equal(step?.craft?.recipeId, 21);
    assert.equal(step.craft.batches, 24);
    assert(Buffer.byteLength(JSON.stringify(Policy.packStep(step))) <= 69);
    const worker = await probe({ ...smith, persona: invoke('GameServer/Bot/AI/BotPersona').generate(smith) }, {
        timestamp: Date.now(), recipeEarning: true, recipes: { recipeBook: Codec.pack([21]), knownShotRecipes: [21] },
        boardRows: Trade.ownerRecords(buyer.characterId).map(row => [row.id, rowOf(row)]) });
    assert.deepEqual(Policy.packStep(worker.selected), Policy.packStep(step),
        'the worker and native planner agree on an executable Giran pair');
    const stale = structuredClone(step.craft);
    stale.gear[4]++;
    assert.equal(Shots.recheck(smith, stale), null, 'changed price must invalidate the pair before spending');
    const route = Shots.recheck(smith, step.craft);
    assert.equal(route.gear.source, 'dual');
    assert.equal(route.gear.crystals, quote.crystals);
    const gross = 476 * 24 * 33;
    const billed = 15 * 24 * 275;
    const profit = gross - BoardRules.fee(gross) - billed - 24 * quote.price / quote.crystals;
    assert.equal(route.valuation.cashNow, quote.price + billed);
    assert.equal(route.valuation.expectedReceipts, gross - BoardRules.fee(gross));
    assert(Math.abs(route.expectedProfit - profit) < 1e-6);
    assert(profit > 55760);
    smith = await Shots.execute(smith, step, Date.now());
    const bag = await DB.fetchItems(smith.characterId);
    assert.equal(amount(bag, 57), 6000000 - 55760 - quote.price - billed);
    assert.equal(amount(bag, quote.selfId), 0);
    assert.equal(amount(bag, 123), 1);
    assert(bag.find(row => row.selfId === 123).equipped, 'a worn sword cannot be used as a purchased blade');
    assert.equal(amount(bag, 1459), quote.crystals - 24);
    assert.equal(amount(bag, 1785), 0);
    assert.equal(amount(bag, 1464), 476 * 24);
    assert.equal(smith.stats.shotCraft.dualStock.remaining, quote.crystals - 24);
    assert.equal(smith.vitals.mp, 0);
    const bid = Trade.offers(1464, Trade.BUY).find(row => row.sourceId === buyer.characterId);
    const sale = await Trade.sellToShop(smith.characterId, bid.store, 1464, 476 * 24, {
        objectId: bag.find(row => row.selfId === 1464).id, lineId: bid.lineId,
        expectedPrice: bid.price, expectedRevision: bid.expectedRevision, coldState: smith });
    assert(!sale.pending);
    assert.equal(amount(await DB.fetchItems(smith.characterId), 57),
        amount(bag, 57) + gross - BoardRules.fee(gross));
    smith = Life.cachedState(smith.characterId);
    await request(476 * 10, 13);
    assert.equal(await choose(smith), null, 'subsequent sales must cover the stored acquisition cost');
    await request(476 * 10, 33);
    const reuse = await choose(smith);
    assert.equal(reuse?.craft?.recipeId, 21);
    assert.equal(reuse.craft.gear, undefined, 'the second order uses the real remainder');
    const second = await Shots.execute(smith, reuse, Date.now());
    assert.equal(second.stats.shotCraft.dualStock.remaining, quote.crystals - 34);
    assert.equal(amount(await DB.fetchItems(smith.characterId), 1459), quote.crystals - 34);

    await request(476 * 72, 33);
    let remote = await seed('RemoteSmith', 57);
    await DB.setCharacterRecipe(remote.characterId, 21, recipe.type);
    await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 4 }, remote.characterId);
    await DB.setSkill({ selfId: 248, name: 'Crystallize', passive: false, level: 2 }, remote.characterId);
    remote = await Life.upsertState({ ...remote, currentRegion: 'Gludio', loc: gludio }, 'remote_forge_start');
    const remoteStep = await choose(remote);
    assert.equal(remoteStep?.craft?.batches, 64);
    remote = await Shots.execute(remote, remoteStep);
    assert.equal(remote.adena, 6000000, 'a distant smith cannot spend at the forge yet');
    assert.equal(Shots.acquisitionTravel({ ...remote, party: { partyId: 1 } }), null);
    assert.equal(Shots.acquisitionTravel({ ...remote, stats: { ...remote.stats, pveEncounter: {} } }), null);
    const trip = Shots.acquisitionTravel(remote);
    assert.equal(trip?.activity, 'traveling');
    assert.equal(trip.stats.travel.townName, 'Giran');
    assert.equal(Shots.acquisitionTravel(trip), null);
    const arrived = await Life.upsertState({ ...trip, currentRegion: 'Giran', activity: 'shopping',
        loc: trip.stats.travel.to, stats: { ...trip.stats, travel: null } }, 'arrived_at_forge');
    const reviewed = await Shots.review(arrived);
    assert.equal(reviewed.crafted, true);
    assert.equal(Shots.acquisitionTravel(reviewed.state), null);
    assert.equal(reviewed.state.adena, trip.adena - quote.price - 64 * 15 * 275,
        'the final bill retains the gatekeeper payment');
    assert.equal(amount(await DB.fetchItems(remote.characterId), 1464), 476 * 64);
    const held = invoke('GameServer/Bot/Economy/ItemDisposition');
    assert.equal(held.productionInputAmounts(reviewed.state)[1459], 8, 'an open order retains the next eight batches');
    const open = Trade.offers(1464, Trade.BUY).find(row => row.sourceId === buyer.characterId);
    await Trade.closeBotRecord(buyer.characterId, open.recordId);
    assert.equal(held.productionInputAmounts(reviewed.state)[1459], undefined, 'withdrawal frees the uncommitted crystals');
    for (const id of [318, 324]) {
        const spirit = Recipes.resolveByRecipeId(id);
        const units = 12 * spirit.productCount;
        const demand = await request(units, 160, spirit.productId);
        const mage = await seed('Spirit' + id, 57);
        await DB.setCharacterRecipe(mage.characterId, id, spirit.type);
        await DB.setSkill({ selfId: 172, name: 'Create Item', passive: false, level: 4 }, mage.characterId);
        await DB.setSkill({ selfId: 248, name: 'Crystallize', passive: false, level: 2 }, mage.characterId);
        const command = await choose(mage);
        assert.equal(command?.craft?.recipeId, id);
        const made = await Shots.execute(mage, command);
        const crystals = spirit.materials.find(row => row.selfId === 1459).amount * 12;
        assert.equal(made.inventory[1459].amount, quote.crystals - crystals);
        assert.equal(made.inventory[spirit.productId].amount, units);
        await Trade.closeBotRecord(buyer.characterId, demand.id);
    }
    console.log('PASS C shot production from two D swords, recipe, finite demand and stock reuse');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await DB.close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
});
