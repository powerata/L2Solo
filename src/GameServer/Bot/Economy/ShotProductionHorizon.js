'use strict';

// A missing scroll and a saved investment retain their demand window.
// New commands use the full funded quantity without speculative MP recovery.
const HOURS = .5;

// Keep only the remaining inputs of an accepted finite series. A public
// buyer's withdrawal frees them immediately, including during town cleanup.
function retainedBatches(state, board, timestamp = Date.now()) {
    const series = state.stats?.shotCraft?.series;
    if (!series || !Number.isSafeInteger(series.batches) || series.batches < 1 || series.batches > 64
        || !Number.isFinite(series.at) || timestamp >= series.at + HOURS * 3600000
        || !Array.isArray(series.exit) || series.exit.length !== 4) return 0;
    const recipe = require('../../Items/C4RecipeItems').resolveByRecipeId(Number(series.recipeId));
    if (!recipe || !require('./ProductionPolicy').GRADED_SHOTS.has(Number(recipe.productId))) return 0;
    const [recordId,lineId,price] = series.exit;
    let units = 0;
    if (recordId > 0) {
        const bid = board?.list(recipe.productId,3).find(row => Number(row.recordId) === recordId
            && Number(row.lineId) === lineId && Number(row.ownerId) !== Number(state.characterId));
        if (bid && Number(bid.price) >= price) units = Number(bid.count);
    } else if (recordId === -2 || recordId === -3) {
        const town = require('./ShotCraftPolicy').townForCode(lineId);
        const demand = require('./MarketDemand').forecast(recipe.productId,town,
            {board,ownerId:state.characterId,timestamp});
        const origin = recordId === -2 ? 'public_item_trades' : 'public_buy_interest';
        const source = (demand?.alternatives || [demand]).find(row => row?.origin === origin);
        units = Number((source?.atPrice?.(price) || source)?.applicableUnits || 0);
    }
    const owned = Number(state.inventory?.[recipe.productId]?.amount || 0)
        + Number(state.acceptedIncoming?.[recipe.productId] || 0);
    const reserve = Number.isSafeInteger(series.ownReserve) && series.ownReserve > 0 ? series.ownReserve : 0;
    const personalMissing = Math.max(0,reserve-owned);
    let marketStock = Math.max(0,owned-reserve);
    for (const line of board?.ownerLines(Number(state.characterId)) || [])
        if (line.storeType === 1 && line.custodyPolicy !== 1 && Number(line.selfId) === Number(recipe.productId))
            marketStock += Number(line.count || 0);
    return Number.isFinite(units) ? Math.min(series.batches,
        Math.ceil((personalMissing+Math.max(0,units-marketStock))/Number(recipe.productCount))) : 0;
}

module.exports = { HOURS, retainedBatches };
