const Policy = require('./WealthCraftPolicy');
const Packet = require('./StatsPacket');
const Workshops = require('./CraftWorkshopService');
const Recipes = invoke('GameServer/Items/C4RecipeItems');
const AfkTrade = invoke('GameServer/AfkTrade/AfkTradeService');
const CraftShopService = invoke('GameServer/Bot/Economy/CraftShopService');
const WealthDecision = require('./WealthCraftDecision');
const { offerFields } = require('../../AfkTrade/BoardIndex');
const ColdOccupationSources = require('../Population/ColdOccupationSources');
const Sources = () => { ColdOccupationSources.initialise(); return ColdOccupationSources; };

// Spending asks the build's own question (WealthDecision.stepStands) on the one recipe,
// batch count and exit the worker chose, with the build's reads as they stand now.
function recheck(state, step = {}, knownRecipes = Workshops.cachedRecipes(state.characterId), refusal = null) {
    const why = {}, no = reason => { if (refusal) Object.assign(refusal, { reason, recipeId: Number(step.recipeId) }); return null; };
    const recipe = Recipes.resolveByRecipeId(Number(step.recipeId)), batches = Number(step.batches || 1);
    const packet = state.stats?.money;
    if (!recipe || !CraftShopService.canCraft(state, recipe) || !Number.isSafeInteger(batches)
        || batches < 1 || batches > 64 || !Array.isArray(packet) || !(Packet.hourAdena(packet) > 0) || !(Packet.moneyPrice(packet) > 0)) return no('recipe_state');
    const prepared = Policy.drain(Sources().prepare(state, { board: AfkTrade.boardIndex(), timestamp: Date.now(), targetRecipe: recipe,
        stock: step.ownReserve > 0 ? { itemId: Number(recipe.productId), target: Number(step.ownReserve) } : null }));
    if (!prepared) return no('no_plan');
    const stands = WealthDecision.stepStands(state, recipe, { knownRecipes, batches, prepared, refusal: why,
        exit: Array.isArray(step.exit) && step.exit.length === 4 ? step.exit : null });
    if (!stands) return no(why.reason || 'no_basket');
    return stands.exit.offer ? { ...stands, exit: { ...stands.exit, offer: offerFields(stands.exit.offer) } } : stands;
}

module.exports = { recheck };
