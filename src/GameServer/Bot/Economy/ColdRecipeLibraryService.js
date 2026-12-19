'use strict';
const Library = require('./CrafterRecipeLibrary');
const Funding = require('./PurchaseFunding');
const Counters = require('./MarketCounters');
const OfferQuery = require('./OfferQuery');
const InventoryLimits = require('../../Inventory/InventoryLimits');
const { retainedBatches } = require('./ShotProductionHorizon');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Trade = invoke('GameServer/AfkTrade/AfkTradeService');
const active = new Map();

// Only an incidental buy on the way out of town. The visit has already paid
// for its errands. Never compete with a smith preparing a production run.
function available(state, now) {
    const stats = state.stats || {}, shots = stats.shotCraft;
    return state.phase === 'cold' && state.activity === 'shopping' && Library.isCrafter(state)
        && !Life.hotRow(state.characterId) && !stats.tradeMeeting && !stats.pveEncounter && !stats.pvpEncounter
        && !require('../Population/RaidSupplyPolicy').occupation(state, now)
        && !invoke('GameServer/AfkTrade/TradeMeetingService').hasPreparation(state.characterId)
        && require('./BotImprovementService').inTown(state)
        && !stats.shotRecipeDemand && !retainedBatches(state, Trade.boardIndex(), now)
        && ![shots?.preparing, shots?.forge, stats.wealthCraft?.outcome === 'buying' && stats.wealthCraft]
            .some(row => Number(row?.at) + 30 * 60 * 1000 > now)
        && require('./ItemDisposition').inventorySlotCount(state) < InventoryLimits.forState(state);
}

function choose(state, known, warehouseRows, now) {
    const money = Funding.spendable(state, 0, { free: true });
    if (!(money > 0)) return null;
    const board = Trade.boardIndex();
    const unavailable = Library.unavailable(state, { ownLines: board.ownerLines(state.characterId),
        warehouseRows, timestamp: now });
    let best = null;
    for (const recipe of Library.recipes()) {
        const id = Number(recipe.recipeItemId);
        if (known.has(recipe.recipeId) || unavailable.has(id)) continue;
        const offer = board.list(id, Trade.SELL).find(line => line.ownerId !== Number(state.characterId)
            && !line.conditional && line.custodyPolicy !== 1 && !line.enchant && line.price > 0 && OfferQuery.admits(line, state));
        if (!offer) continue;
        // The seller's own ask must not be its valuation, especially for a
        // scroll the dwarf may not be able to use for several levels.
        const reference = Counters.firstPrice(id, now);
        const current = Library.canCollect(state, recipe);
        const price = Number(offer.price);
        if (current ? price > Library.ceiling(reference, money) : !Library.bargain(price, reference, money)) continue;
        const share = price / reference;
        if (!best || (current && !best.current) || (current === best.current && share < best.share))
            best = { recipe, current, price, share };
    }
    return best;
}

async function visit(state) {
    const id = Number(state.characterId);
    const known = new Set(await require('./CraftWorkshopService').knownFor(id));
    const ready = Library.recipes().filter(recipe => !known.has(recipe.recipeId)
        && state.inventory?.[recipe.recipeItemId]?.amount > 0 && Library.canCollect(state, recipe));
    // A scroll put aside on an earlier visit can now be learned for free.
    if (ready.length) {
        state = await Life.learnCraftableRecipes(state, { recipeIds: ready.map(recipe => recipe.recipeId) }) || state;
        for (const recipe of await require('./CraftWorkshopService').knownFor(id)) known.add(recipe);
    }
    if (!available(state, Date.now()) || !choose(state, known, [], Date.now())) return state;
    // Read the warehouse only when the board has a candidate. Re-read all
    // offers and commitments after the asynchronous database read.
    const warehouse = await invoke('Database').fetchWarehouseItems(id);
    const latest = Life.cachedState(id);
    if (latest && latest.simulation?.revision > state.simulation?.revision) return latest;
    const now = Date.now();
    if (!available(state, now)) return state;
    const selected = choose(state, known, warehouse, now);
    if (!selected) return state;
    const { recipe, current, price } = selected;
    const result = await require('./ColdMarketService').acquire(state, recipe.recipeItemId, 1, {
        purpose: 'recipe', money: price, maxPrice: price, side: Number.MAX_SAFE_INTEGER,
        npc: false, backedOnly: true, towns: [state.currentRegion]
    });
    const buyer = result.state || state;
    if (!result.bought || !current || result.hot || Life.hotRow(id) || buyer.phase !== 'cold') return buyer;
    return await Life.learnCraftableRecipes(buyer, { recipeIds: [recipe.recipeId] }) || buyer;
}

function review(state) {
    if (!state?.characterId || state.activity !== 'shopping' || !Library.isCrafter(state)) return Promise.resolve(state);
    const id = Number(state.characterId);
    if (active.has(id)) return active.get(id);
    const latest = Life.cachedState(id);
    if (latest && latest.simulation?.revision > state.simulation?.revision) return Promise.resolve(latest);
    if (!available(state, Date.now())) return Promise.resolve(state);
    const work = visit(state).finally(() => active.delete(id));
    active.set(id, work);
    return work;
}

module.exports = { review };
