'use strict';
const Data = invoke('GameServer/DataCache');
const Index = require('../../Item/ItemTemplateIndex');
const Recipes = require('../../Items/C4RecipeItems');
const Origins = require('../../Items/ItemAcquisitionCatalog');
const Craft = require('./CraftEligibility');
const { globalMarket, BUY } = require('../../AfkTrade/BoardRules');
const Errands = require('../Population/CombinedErrandPolicy');

const EMPTY = Object.freeze([]);
let catalog;

// Only learnable native resource and shot recipes belong here. The graph
// checks both the scroll and the materials against the current datapack.
function recipes() {
    if (!globalMarket() || !Data.items?.length) return EMPTY;
    const revision = Origins.revision();
    if (catalog?.revision === revision) return catalog.rows;
    const rows = Object.values(Recipes.loadRecipeItems()).filter(recipe => {
        if (recipe.type !== 'dwarven') return false;
        const kind = Index.find(Data.items, recipe.productId)?.template?.kind;
        return (kind === 'Other.Material' || kind === 'Other.Shot') && Origins.allowsRecipe(recipe);
    }).sort((a, b) => a.level - b.level || a.recipeId - b.recipeId);
    catalog = { revision, rows: Object.freeze(rows), byId: new Map(rows.map(row => [row.recipeId, row])),
        scrolls: new Set(rows.map(row => row.recipeItemId)) };
    return catalog.rows;
}

function includes(recipe) {
    if (!recipe || !recipes().length) return false;
    const row = catalog.byId.get(recipe.recipeId);
    return !!row && row.recipeItemId === recipe.recipeItemId && row.productId === recipe.productId
        && row.level === recipe.level;
}

function isCrafter(state) {
    if (!state || !globalMarket() || state.stats?.stationTrader || state.stats?.craftStationId) return false;
    const Roles = invoke('GameServer/Bot/AI/BotRoles');
    const id = Roles.classIdOf(state);
    // The first recipes drop at levels 7–10, before the dwarf's profession.
    // Follow the same deterministic choice the bot will make at level 20.
    const artisan = id === 53 && state.characterId > 0
        && invoke('GameServer/Bot/BotClassProgression').nextClass(id, 20, state.characterId) === 56;
    return (artisan || Roles.isCrafterClass(id)) && Craft.isServiceCrafter(state);
}

// The seller checks its own authoritative recipe book before reserving a
// single copy. A scroll bought early stays in the bag until the skill catches up.
function keepsScroll(state, recipe) {
    return isCrafter(state) && includes(recipe);
}

function canCollect(state, recipe) {
    return keepsScroll(state, recipe) && Craft.canCraft(state, recipe);
}

// A bid being repriced may renew itself. Shopping and hunting still exclude
// all outstanding bids, including conditional ones. The caller has the book.
function unavailable(state, { ownLines = [], warehouseRows = [], excludeBids = true, timestamp = Date.now() } = {}) {
    const result = new Set();
    if (!state || !recipes().length) return result;
    const reserved = require('./ItemDisposition').reservedEquipmentAmounts(state);
    for (const id of catalog.scrolls) {
        if (state.inventory?.[id]?.amount > 0 || state.acceptedIncoming?.[id] > 0 || reserved[id] > 0
            || state.stats?.clanMaterialDemand?.[id] > 0 || Number(state.stats?.shotRecipeDemand?.itemId) === id)
            result.add(id);
    }
    const block = id => { if (catalog.scrolls.has(Number(id))) result.add(Number(id)); };
    for (const row of warehouseRows) if (row.amount > 0) block(row.selfId);
    for (const line of ownLines) if (line.count > 0 && (excludeBids || Number(line.storeType) !== BUY)) block(line.selfId);
    for (const errand of Errands.pending(state, timestamp)) block(errand.selfId);
    return result;
}

function ceiling(reference, spendable) {
    return Number.isFinite(reference) && Number.isFinite(spendable)
        ? Math.max(0, Math.floor(Math.min(reference, spendable / 10))) : 0;
}

function bargain(unitPrice, reference, spendable) {
    return Number.isSafeInteger(unitPrice) && unitPrice > 0
        && Number.isFinite(reference) && unitPrice <= reference / 4
        && Number.isFinite(spendable) && unitPrice <= spendable / 100;
}

module.exports = { recipes, includes, isCrafter, keepsScroll, canCollect, unavailable, ceiling, bargain };
