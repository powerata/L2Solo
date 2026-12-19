'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
require('./helpers/databaseIsolation');
const fixture = require('./helpers/isolatedSocialDatabase')('crafter-recipe-library');
process.env.BOT_GLOBAL_MARKET = 'true';
require('../src/Global');
fixture.assertConfigured(options.default);
const Data = invoke('GameServer/DataCache');
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const Progression = invoke('GameServer/Bot/BotClassProgression');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const Origins = invoke('GameServer/Items/ItemAcquisitionCatalog');
const Library = invoke('GameServer/Bot/Economy/CrafterRecipeLibrary');
const { BUY, SELL } = invoke('GameServer/AfkTrade/BoardRules');

try {
    Data.init({ validate: false });
    const rows = Library.recipes();
    assert.equal(rows, Library.recipes());
    assert(Object.isFrozen(rows));
    assert.equal(new Set(rows.map(row => row.recipeItemId)).size, 44);
    assert.equal(rows.length, 44);
    assert(rows.every(row => Origins.hasNonRaidSource(row.recipeItemId) && Origins.allowsRecipe(row)));
    assert(rows.every(row => Library.includes({ ...row })));
    const leather = Recipes.resolve(1814), ssd = Recipes.resolve(1804), ssc = Recipes.resolve(1805);
    const artisan = { level: 20, stats: { classId: 56 } };
    const smith = { level: 40, stats: { classId: 57 } };
    assert(Library.canCollect(artisan, ssd));
    assert(!Library.canCollect(artisan, ssc));
    assert(Library.keepsScroll(artisan, ssc));
    assert(Library.canCollect(smith, ssc));
    assert(!Library.canCollect({ ...smith, craftLevel: 3 }, ssc));
    assert(!Library.canCollect({ ...smith, craftLevel: 0 }, leather));
    assert(!Library.canCollect(smith, Recipes.resolveByProductId(17)));
    assert(!Library.canCollect(artisan, { ...ssc, level: 1 }));
    assert(rows.every(row => Library.canCollect({ level: 78, classId: 118 }, row)));
    for (const classId of [0, 54, 55, 117]) assert(!Library.keepsScroll({ classId, level: 60 }, leather));
    for (let characterId = 1; characterId <= 20; characterId++) {
        const dwarf = { classId: 53, level: 7, characterId };
        assert.equal(Library.canCollect(dwarf, leather), Progression.nextClass(53, 20, characterId) === 56);
        assert(!Library.canCollect(dwarf, ssd));
    }

    assert.equal(Library.ceiling(200, 999), 99);
    assert.equal(Library.ceiling(200, 4000), 200);
    assert(Library.bargain(25, 100, 2500));
    assert(!Library.bargain(25, 99, 2500));
    assert(!Library.bargain(25, 100, 2499));
    for (const invalid of [NaN, Infinity, -1, 0, undefined]) {
        assert(!Library.bargain(invalid, 100, 2500));
        assert(!Library.bargain(1, invalid, 2500));
        assert(!Library.bargain(1, 100, invalid));
        assert.equal(Library.ceiling(invalid, 2500), 0);
    }
    const timestamp = 2000000;
    const state = { ...smith, inventory: { 2135: { amount: 1, reservedAmount: 1 }, 2136: { amount: 0 } },
        acceptedIncoming: { 2137: 1 }, stats: { ...smith.stats,
            marketErrands: [{ selfId: 2138, amount: 1, town: 'Giran', at: timestamp - 1 },
                { selfId: 2139, amount: 1, town: 'Giran', at: 1 }],
            shotRecipeDemand: { itemId: 1805 }, clanMaterialDemand: { 2140: 1 } } };
    const pending = { timestamp, warehouseRows: [{ selfId: 2141, amount: 1 }],
        ownLines: [{ storeType: BUY, selfId: 1804, count: 1, conditional: true },
            { storeType: SELL, selfId: 2142, count: 1 }, { storeType: BUY, selfId: 2143, count: 0 }] };
    assert.deepEqual(Library.unavailable(state, pending), new Set([2135, 2137, 2138, 1805, 2140, 2141, 1804, 2142]));
    assert.deepEqual(Library.unavailable(state, { ...pending, excludeBids: false }),
        new Set([2135, 2137, 2138, 1805, 2140, 2141, 2142]));
    Config.globalMarket = false;
    assert.equal(Library.recipes().length, 0);
    assert(!Library.keepsScroll(artisan, ssc));
    assert(!Library.canCollect(smith, ssc));
    Config.globalMarket = true;
    Origins.reset();
    assert.notEqual(Library.recipes(), rows);
    assert.deepEqual(Library.recipes(), rows);
    console.log('PASS 44 resource and shot recipes, craft level, bargain limits and pending purchases');
} finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
}
