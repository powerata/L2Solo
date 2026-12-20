const TownPathfinder = invoke('GameServer/Bot/AI/TownPathfinder');
const MarketTownPolicy = invoke('GameServer/Bot/Economy/MarketTownPolicy');
const ShopPlaces = invoke('GameServer/Bot/Economy/ShopPlaces');
function marketTown(name) {
    return TownPathfinder.towns.find((town) => town.name === name)
        || MarketTownPolicy.marketTown(name)
        || TownPathfinder.towns.find((town) => town.name === 'Giran')
        || null;
}

const targetMarketTownName = MarketTownPolicy.targetTownForItems;

// A store's place: the next free place of the town's captured square, or,
// in a town without one, the town centre (or the bot's own place).
function marketLocation(town, options) {
    if (ShopPlaces.hasPlaza(town?.name)) {
        return ShopPlaces.take(town.name, options.owner || ShopPlaces.stateOwner(options.state?.characterId));
    }
    return town?.center ? { ...town.center } : { ...(options.state?.loc || {}) };
}

// The centre of a market town: the place of a board ad, which stands nowhere.
function townCenter(name) {
    const town = marketTown(name);
    return town?.center ? { ...town.center } : null;
}

module.exports = { marketLocation, townCenter, marketTown, targetMarketTownName };
