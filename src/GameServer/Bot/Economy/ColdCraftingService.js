const ClanCrafting = require('../../Clan/ClanCraftingPolicy');
const ItemTemplateIndex = require('../../Item/ItemTemplateIndex');
const DataCache = invoke('GameServer/DataCache');
const C4RecipeItems = invoke('GameServer/Items/C4RecipeItems');
const C4DualSwordCombinations = invoke('GameServer/Items/C4DualSwordCombinations');
const CraftShopService = invoke('GameServer/Bot/Economy/CraftShopService');
const Profit = require('./CraftProfitPolicy');
const Production = require('./ProductionPolicy');
const { globalMarket } = require('../../AfkTrade/BoardRules');
const Workshops = require('./CraftWorkshopService');


const isStationService = state => CraftShopService.isStationService(state);

// Automatic clan equipment can use the same published station as a personal
// project. Keep explicit clan orders and a dwarf crafting for himself on their
// existing native path; changing the executor there changes the transaction.
function clanStationAlternative(recipeId, state, provider) {
    const goal = state?.stats?.equipmentPlan?.clanGoal;
    if (!provider || provider.workshop || !goal?.clanId || goal.orderId
        || Number(provider.characterId) === Number(state.characterId) || Production.buyersDisabled()) return null;
    return CraftShopService.stationOffers().stationByRecipeId.get(Number(recipeId)) || null;
}

function stationForRecipe(recipeId, state = null) {
    const combination = C4DualSwordCombinations.resolveByRecipeId(recipeId);
    if (combination) return combination.station;
    const provider = state?.stats?.equipmentPlan?.craftProviders?.[recipeId];
    if (provider?.publicStation && globalMarket()) return null;
    if (provider?.workshop) {
        const selected = Workshops.lookup(provider.characterId, recipeId, state);
        // The agreement is the dwarf and his published fee; his save revision
        // is read here and checked again by the craft after the async reads.
        if (!selected || provider.price != null && Number(selected.entryPrice) !== Number(provider.price)) return null;
        return { id: `workshop_${provider.characterId}`, characterId: provider.characterId,
            playerWorkshop: selected.playerWorkshop === true,
            loc: selected.state.loc, townName: selected.state.currentRegion, workshop: true,
            publicStation: CraftShopService.isStationService(selected.state),
            recipeId: Number(recipeId), price: selected.price, entryPrice: selected.entryPrice,
            revision: Number(selected.state.simulation?.revision || 0),
            capacityBatches: 64 };
    }
    const alternative = clanStationAlternative(recipeId, state, provider);
    if (alternative) return alternative;
    if (provider && state.stats.equipmentPlan.clanGoal?.clanId
        && (globalMarket() || !Production.buyersDisabled() || state.stats.equipmentPlan.clanGoal.orderId)) return {
        id: `clan_crafter_${provider.characterId}`, characterId: provider.characterId,
        loc: provider.loc, clan: true
    };
    if (Production.buyersDisabled()) return null;
    return CraftShopService.stationOffers().stationByRecipeId.get(Number(recipeId)) || null;
}

function crafterAccount(station) {
    const index = CraftShopService.CraftStations.findIndex((entry) => entry.id === station?.id);
    return index < 0 ? null : `bot_craft_${String(index + 1).padStart(2, '0')}`;
}

function componentFor(state, selfId) {
    return C4RecipeItems.resolveByRecipeId(state?.stats?.equipmentPlan?.componentRecipes?.[selfId])
        || C4RecipeItems.resolveByProductId(selfId);
}

function recipeForState(state, recipe) {
    const provider = state?.stats?.equipmentPlan?.craftProviders?.[recipe?.recipeId];
    if (!recipe) return recipe;
    if (clanStationAlternative(recipe.recipeId, state, provider))
        return require('../../Crafting/StationRecipe').forStation(recipe);
    // Plans saved before the public-station flag was introduced can resume
    // immediately. The indexed live owner, not the old plan, proves the kind.
    if (provider?.workshop && provider.publicStation === undefined) {
        const selected = Workshops.lookup(provider.characterId, recipe.recipeId, state);
        if (selected && CraftShopService.isStationService(selected.state))
            return require('../../Crafting/StationRecipe').forStation(recipe);
    }
    return ClanCrafting.recipeForProvider(recipe, provider);
}

function hasMaterials(state, recipe) {
    recipe = recipeForState(state, recipe);
    const required = Profit.requirements(recipe);
    return !!required && [...required].every(([id, amount]) => Number(state?.inventory?.[id]?.amount || 0) >= amount);
}

// Equipment recipes can require another manufactured resource (for example,
// Varnish of Purity).  Craft the deepest ready component first; its output is
// then available to the parent recipe after the next purchase or craft.
function readyRecipeFor(state, recipe, visited = new Set()) {
    if (!recipe || visited.has(Number(recipe.recipeId))) return null;
    const plan = state?.stats?.equipmentPlan;
    if (!visited.size && !plan?.clanGoal && Number(plan?.recipeId) === Number(recipe.recipeId)
        && requiredCraftCount(recipe, recipe, state) === 0) return null;
    if (!visited.size && Number(plan?.recipeId) === Number(recipe.recipeId)) {
        const target = ItemTemplateIndex.find(DataCache.items, Number(plan.target?.selfId));
        if (['b', 'a', 's'].includes(String(target?.etc?.rank || '').toLowerCase())) {
            const keys = require('./CraftWarehousePolicy').keyInputs(state, recipe);
            if (keys.some(row => Number(state.inventory?.[row.selfId]?.amount || 0) < Number(row.amount))) return null;
        }
    }
    const nextVisited = new Set(visited).add(Number(recipe.recipeId));
    if (hasMaterials(state, recipe)) return recipe;

    for (const [id, amount] of Profit.requirements(recipeForState(state, recipe)) || []) {
        const owned = Number(state?.inventory?.[id]?.amount || 0);
        if (owned >= amount) continue;
        const component = componentFor(state, id);
        if (!component || !stationForRecipe(component.recipeId, state)) continue;
        const ready = readyRecipeFor(state, component, nextVisited);
        if (ready) return ready;
    }
    return null;
}

function hasNonSupplementalMaterials(items, recipe, multiplier = 1) {
    return Profit.craftableBatches(items, recipe, multiplier) >= multiplier;
}

function craftableBatchCount(items, recipe, requested = 1) {
    return Profit.craftableBatches(items, recipe, requested);
}

function requiredCraftCount(finalRecipe, recipe, state, requestedOutput = null, visited = new Set()) {
    if (!finalRecipe || !recipe || visited.has(Number(finalRecipe.recipeId))) return 1;
    const desired = requestedOutput === null
        ? Math.max(0, Math.max(1, Number(state?.stats?.equipmentPlan?.outputAmount || finalRecipe.productCount || 1))
            - (state?.stats?.equipmentPlan?.clanGoal ? 0 : Number(state?.inventory?.[finalRecipe.productId]?.amount || 0)))
        : Math.max(0, Number(requestedOutput || 0));
    const crafts = Profit.batchesFor(finalRecipe, desired);
    if (crafts === null) return 0;
    if (Number(finalRecipe.recipeId) === Number(recipe.recipeId)) return crafts;
    const nextVisited = new Set(visited).add(Number(finalRecipe.recipeId));
    for (const [id, amount] of Profit.requirements(recipeForState(state, finalRecipe)) || []) {
        const component = componentFor(state, id);
        if (!component) continue;
        const owned = Number(state?.inventory?.[id]?.amount || 0);
        if (!Number.isSafeInteger(amount * crafts)) return 0;
        const needed = Math.max(0, amount * crafts - owned);
        if (Number(component.recipeId) === Number(recipe.recipeId)) return Math.ceil(needed / Math.max(1, Number(recipe.productCount || 1)));
        const nested = requiredCraftCount(component, recipe, state, needed, nextVisited);
        if (nested > 1 || Number(component.recipeId) === Number(recipe.recipeId)) return nested;
    }
    return 1;
}

function hasCombinationIngredients(items, recipe) {
    // The native blacksmith exchange may consume the currently worn sword;
    // ordinary craft readiness excludes equipped inputs.
    const required = Profit.requirements(recipe), amounts = new Map();
    for (const item of items || []) amounts.set(Number(item.selfId), (amounts.get(Number(item.selfId)) || 0) + Number(item.amount || 0));
    return !!required && [...required].every(([id, count]) => (amounts.get(id) || 0) >= count);
}

module.exports = { isStationService, stationForRecipe, crafterAccount, recipeForState, hasMaterials, hasNonSupplementalMaterials,
    hasCombinationIngredients, readyRecipeFor, craftableBatchCount, requiredCraftCount };
