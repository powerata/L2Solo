'use strict';
const assert = require('node:assert/strict');
require('./helpers/isolatedSocialDatabase')('market-craft-rewards');
process.env.BOT_GLOBAL_MARKET = 'true';
process.env.L2NODE_PROGRESSION_RATE = 'x50';
require('../src/Global');
const Data = invoke('GameServer/DataCache');
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const Catalog = invoke('GameServer/Items/ItemAcquisitionCatalog');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const Index = invoke('GameServer/Item/ItemTemplateIndex');
const Shops = invoke('GameServer/World/Generics/NpcShopBuyLists');
const Rates = invoke('GameServer/ProgressionRates');
const Drops = invoke('GameServer/Bot/Population/BackgroundDropResolver');
const Policy = invoke('GameServer/Bot/AI/BotHuntingTargetPolicy');
const roster = require('../data/Npcs/market_craft_rewards.json');

assert.equal(Config.globalMarket, true);
Data.init();
const live = Catalog.prepare();
const recipes = Object.values(Recipes.loadRecipeItems());
const item = id => Index.find(Data.items, id);
const spawns = new Set(Data.npcSpawns.flatMap(area => area.spawns.filter(row => row.total > 0).map(row => row.selfId)));
const spots = new Set(require('../data/Bots/spot-reward-npcs.json').rows.flatMap(([, entries]) =>
    entries.filter(([, count]) => count > 0).map(([id]) => id)));
const huntable = new Set(Data.npcs.filter(row => row.template.kind === 'Monster' && Policy.canHunt(row)
    && spots.has(row.selfId) && row.template.level <= 81).map(row => row.selfId));

// Prove each recipe from repeatable sources, including the first grade crystals.
// No raids, starter grants or public recipes. Restrict loot to the actual hunt
// atlas through level 78 + the ordinary 3-level target window. Minions still
// need a spawned leader. S crystals can start from the Pushkin dual exchange.
const ordinary = Catalog.build({
    items: Data.items, npcs: Data.npcs, npcSpawns: Data.npcSpawns,
    npcRewards: Data.npcRewards.filter(row => huntable.has(row.selfId)),
    minions: require('../data/Npcs/Minions/c4_group_leaders.json'),
    offers: Shops.npcIds().flatMap(npcId => Shops.fetchForNpc(npcId).map(row => ({ npcId, selfId: row.selfId }))),
    recipes: [...recipes, ...invoke('GameServer/Items/C4DualSwordCombinations').loadRecipes()
        .filter(recipe => spawns.has(recipe.station.npcId))]
});
const equipment = new Set(), materials = new Set();
for (const recipe of recipes) {
    const kind = item(recipe.productId)?.template.kind || '';
    if (/^(Armor|Weapon)\./.test(kind)) equipment.add(recipe.productId);
    if (kind === 'Other.Material') materials.add(recipe.productId);
}
const grades = {};
for (const id of equipment) {
    const grade = item(id).etc.rank;
    grades[grade] = (grades[grade] || 0) + 1;
}
assert.deepEqual(grades, { none: 25, d: 96, c: 167, b: 75, a: 52, s: 27 });
assert.equal(materials.size, 29);
const shots = [1463, 1464, 1465, 1466, 1467, 2510, 2511, 2512, 2513, 2514, 3948, 3949, 3950, 3951, 3952];
for (const id of [...equipment, ...materials, ...shots]) {
    const variants = Recipes.resolveVariantsByProductId(id);
    const craft = variants.find(recipe => ordinary.allowsRecipe(recipe) && live.allowsRecipe(recipe));
    assert(craft && live.hasNonRaidSource(id), `no craft path for ${id} ${item(id).template.name}`);
    assert(craft.level <= 9 && ordinary.hasSource(craft.recipeItemId), `unlearnable recipe ${craft.recipeItemId}`);
    if (['a', 's'].includes(item(id).etc.rank) && equipment.has(id))
        assert([60, 70].includes(craft.successRate), `expected a risk-bearing recipe for ${id}`);
}
for (const id of [1835, 2509, 3947, 1785, 3031, 1458, 1459, 1460, 1461, 1462, 2130, 2131, 2132, 2133, 2134])
    assert(ordinary.hasSource(id), `missing supply ${id}`);
const phoenix = Recipes.resolveByRecipeId(622);
assert(!live.allowsRecipe(phoenix, { station: true }), 'no implicit 100% scroll through a station');

// Check the exact reward view used by the cold worker and the x50 amount
// bounds. Adding one category cannot dilute any existing native category.
const active = Data.npcRewards;
function chance(npcId, field, id) {
    const native = Index.find(active, npcId);
    assert.equal(Drops.rewardDataForSpot({ npcSelfIds: [npcId] }, () => 0, npcId), native);
    const groups = native[field].filter(group => group.items.some(row => row.selfId === id));
    assert.equal(groups.length, 1, `${npcId} ${field} ${id} must have one source`);
    const [group] = groups;
    const row = group.items.find(entry => entry.selfId === id);
    assert.equal(row.name, item(id).template.name);
    if (field === 'spoils') assert.equal(Rates.spoilItemPlan(group, row).maxAmount, 1);
    else {
        assert(group.overall * Rates.profile().drop <= 100);
        assert.equal(Rates.dropAmountRange(group, row, Rates.profile().drop).max, 1);
    }
    return Rates.dropItemBaseChance(group, row);
}
assert.equal(Rates.profile().drop, 50);
for (const [tier, rows] of Object.entries(roster)) for (const { scroll, part, drop, spoil, raid } of rows) {
    if (tier === 'shots') {
        assert(spawns.has(drop) && huntable.has(drop));
        assert.equal(Recipes.resolve(scroll).productId, 1464);
        assert.equal(chance(drop, 'rewards', scroll), 0.012);
        continue;
    }
    for (const npcId of [drop, spoil]) assert(spawns.has(npcId) && huntable.has(npcId), `unreachable NPC ${npcId}`);
    assert.notEqual(drop, spoil);
    if (part) {
        if (tier !== 's') assert(chance(drop, 'rewards', part) > 0);
        assert(chance(spoil, 'spoils', part) > 0);
    }
    if (!scroll) continue;
    if (part) assert(Recipes.resolve(scroll).materials.some(row => row.selfId === part));
    const base = chance(drop, 'rewards', scroll), swept = chance(spoil, 'spoils', scroll);
    assert(base > 0 && swept > base);
    if (tier === 'a' || tier === 's') assert(raid && [60, 70].includes(Recipes.resolve(scroll).successRate));
    if (raid) {
        assert(spawns.has(raid) && Data.npcRow(raid).template.raidBoss);
        assert(chance(raid, 'rewards', scroll) > swept);
    }
}
Config.globalMarket = false;
Data.init({ validate: false });
assert(Catalog.allowsRecipe(phoenix, { station: true }));
for (const [tier, rows] of Object.entries(roster)) for (const { scroll, part } of rows) {
    if (tier === 'shots') continue; // SSC also has native dungeon routes.
    if (scroll) assert(!Catalog.hasSource(scroll), `existing scroll supply ${scroll}`);
    if (part && tier !== 's') assert(!Catalog.hasSource(part), `existing part supply ${part}`);
}
for (const native of Data.npcRewards) {
    const row = Index.find(active, native.selfId);
    for (const field of ['rewards', 'spoils']) {
        assert.deepEqual(row[field].slice(0, native[field].length), native[field]);
    }
}
Config.globalMarket = true;
Data.init({ validate: false });
assert.deepEqual(Data.npcRewards, active, 'worker boot and reload preserve the same loot without duplication');
console.log('Market crafting sources verified', grades, { materials: materials.size, shots: shots.length });
