'use strict';

const Data = invoke('GameServer/DataCache');
const Index = require('../../Item/ItemTemplateIndex');
const Duals = require('../../Items/C4DualSwordCombinations');
const Shops = require('../../World/Generics/NpcShopBuyLists');
const Crystals = require('./BotCrystallization');
const Craft = require('./CraftEligibility');
const Progression = require('../AI/PersonalGearProgression');
const Board = require('../../AfkTrade/BoardRules');

const TOWN = 'Giran';
const giran = require('../../World/TownRespawn').towns.giran_town;
const EMPTY = Object.freeze([]);
let catalog;

// The smith makes one C dual from two freshly purchased D blades. This
// catalogue deliberately never looks in the buyer's bag for either blade.
function inputs() {
    if (catalog && catalog.items === Data.items && catalog.spawns === Data.npcSpawns
        && catalog.length === Data.npcSpawns?.length) return catalog;
    const grade = id => Index.find(Data.items, id)?.etc?.rank;
    const recipes = Duals.loadRecipes().filter(row => row.station.townName === TOWN
        && row.successRate === 100 && row.productCount === 1 && grade(row.productId) === 'c'
        && row.materials.every(part => grade(part.selfId) === 'd')
        && row.materials.reduce((sum, part) => sum + part.amount, 0) === 2);
    const ids = new Set([Crystals.npcId, ...recipes.map(row => row.station.npcId)]);
    const stations = new Map();
    for (const zone of Data.npcSpawns || []) for (const spawn of zone.spawns || []) {
        if (!ids.has(spawn.selfId) || !(spawn.total > 0)) continue;
        // Clan planning receives only spawn totals. The authoritative
        // catalogue on main also checks the actual town coordinates.
        if (spawn.coords && !spawn.coords.some(loc => Math.hypot(giran.locX - loc.locX, giran.locY - loc.locY) <= 7500)) continue;
        stations.set(spawn.selfId, spawn);
    }
    catalog = { items: Data.items, spawns: Data.npcSpawns, length: Data.npcSpawns?.length,
        recipes, stations, compact: stations.size > 0 && !stations.values().next().value.coords, cached: new Map() };
    return catalog;
}

function offersForBlade(id, npcOffersFor) {
    let best;
    for (const offer of npcOffersFor(id) || []) {
        if (offer.town !== TOWN || offer.sourceType !== 'npc' || offer.repeatable === false || offer.available === false
            || offer.selfId !== id || !Number.isSafeInteger(offer.price) || offer.price < 1
            || !Number.isSafeInteger(offer.sourceId) || offer.sourceId < 1) continue;
        if (!best || offer.price < best.price || offer.price === best.price && offer.sourceId < best.sourceId) best = offer;
    }
    return best;
}

function rows(state, npcOffersFor) {
    if (!Board.globalMarket() || !state || !Progression.allowsCGradeAcquisition(state)) return EMPTY;
    return quotesFor(Craft.canCrystallize(state, 'c'), npcOffersFor);
}

function quotesFor(self, npcOffersFor) {
    const { recipes, stations, cached, compact } = inputs();
    if (!self && !(stations.get(Crystals.npcId)?.total > 0)) return EMPTY;
    if (!npcOffersFor && compact) npcOffersFor = invoke('GameServer/Bot/Economy/MarketOpportunity').npcOffersAll;
    const native = npcOffersFor ? null : Shops.townOffers();
    if (native) npcOffersFor = native.offersFor;
    if (!npcOffersFor) return EMPTY;
    const held = cached.get(self);
    if (native && native === held?.native && held.rows.every(row => stations.get(row.smithId)?.total > 0)) return held.rows;
    const quotes = [], blades = new Map();
    for (const recipe of recipes) {
        const smithId = recipe.station.npcId, productId = recipe.productId;
        if (!(stations.get(smithId)?.total > 0)) continue;
        const reward = Crystals.reward(Index.find(Data.items, productId), 0, self);
        if (!reward) continue;
        const materials = [];
        for (const { selfId, amount } of recipe.materials) {
            if (!blades.has(selfId)) blades.set(selfId, offersForBlade(selfId, npcOffersFor));
            const offer = blades.get(selfId);
            if (!offer) break;
            materials.push(Object.freeze({ selfId, amount, price: offer.price, sourceId: offer.sourceId }));
        }
        if (materials.length !== recipe.materials.length) continue;
        const price = materials.reduce((sum, row) => sum + row.amount * row.price, 0);
        if (!Number.isSafeInteger(price) || price <= 0) continue;
        quotes.push(Object.freeze({ kind: 'dual_crystals', mode: self ? 'self' : 'station', town: TOWN,
            recipeId: recipe.recipeId, productId, smithId, npcId: self ? smithId : Crystals.npcId,
            crystalId: reward.crystalId, net: reward.net, price, unitPrice: price / reward.net,
            materials: Object.freeze(materials), source: 'dual', ownerId: 0, selfId: productId, crystals: reward.net }));
    }
    quotes.sort((a, b) => a.unitPrice - b.unitPrice || a.price - b.price || a.productId - b.productId);
    if (native && quotes.length) cached.set(self, { native, rows: quotes });
    return Object.freeze(quotes);
}

function best(state, npcOffersFor) {
    return rows(state, npcOffersFor)[0] || null;
}

// Price reference only. The buyer's actual skill is rechecked by resolve.
function smithQuote() {
    return Board.globalMarket() ? quotesFor(true)[0] || null : null;
}

// At commit, read the authoritative shop and skill again. No plan is
// allowed to choose its own sale price, inputs, output or service fee.
function resolve(state, proposal) {
    const row = rows(state).find(entry => entry.productId === proposal.productId);
    if (!row || !['kind', 'mode', 'recipeId', 'town', 'smithId', 'npcId', 'crystalId', 'net', 'price']
        .every(key => row[key] === proposal[key])) return null;
    if (!Array.isArray(proposal.materials) || proposal.materials.length !== row.materials.length
        || !row.materials.every((part, i) => Object.keys(part).every(key => part[key] === proposal.materials[i]?.[key]))) return null;
    return row;
}

module.exports = { rows, best, smithQuote, resolve, BATCH_LIMIT: Crystals.BATCH_LIMIT };
