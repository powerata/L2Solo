const Christmas = require('./Christmas');
const BoardRules = require('../AfkTrade/BoardRules');
const { roll } = require('../Bot/AI/TendencyRoll');
const { SANTA_ID, TREE_ITEM, SPECIAL_TREE_ITEM, SANTA_HAT_ITEM, TREE_UPGRADE_COUNT, EXCHANGE_INPUTS, TREE_LIFETIME_MS } = Christmas;
const HAIR_SLOT = 16;
const SANTA_HAT_SHARE = 0.10;
const VISIT_TIMEOUT = 6 * 60_000;
const RETRY_DELAY = 60_000;
const VISIT_REASON = 'christmas_exchange';

function keepsForEvent(selfId) {
    const id = Number(selfId);
    return (EXCHANGE_INPUTS.includes(id) || id === SPECIAL_TREE_ITEM) && Christmas.eventEnabled();
}

function exchangeOrder(productId, stock) {
    const rows = Christmas.exchangeList();
    const index = rows.findIndex(recipe => recipe.result.selfId === productId);
    if (index < 0) return null;
    const recipe = rows[index];
    const amount = Math.min(productId === SANTA_HAT_ITEM ? 1 : 5000,
        ...recipe.required.map(item => Math.floor(stock(item.selfId) / item.amount)));
    return amount > 0 ? { recipe, amount, entryId: (index + 1) * 100000 } : null;
}

function hasOrders(stock) {
    return exchangeOrder(TREE_ITEM, stock) || exchangeOrder(SPECIAL_TREE_ITEM, stock);
}

function treeReserveRoll(characterId) {
    return roll('christmas_tree_reserve', characterId);
}

function santaProducts(characterId, stock, hairOccupied) {
    // Choose hat wearers from the bots that already save toward a ten-tree exchange.
    return !stock(SANTA_HAT_ITEM) && treeReserveRoll(characterId) < SANTA_HAT_SHARE && !hairOccupied()
        ? [TREE_ITEM, SANTA_HAT_ITEM, SPECIAL_TREE_ITEM] : [TREE_ITEM, SPECIAL_TREE_ITEM];
}

let santaSpawns;
function santaTown(point) {
    return invoke('GameServer/World/TownRespawn').getClosestTown(point.locX, point.locY, point.locZ).name;
}

function spawnsByTown() {
    santaSpawns ??= new Map(require('../../../data/World/c4_christmas.json').santaTrainees.map(point => [santaTown(point), point]));
    return santaSpawns;
}

function santaDestination(name) {
    const towns = invoke('GameServer/World/TownRespawn').towns;
    const town = Object.values(towns).find(row => row.name === name);
    return spawnsByTown().has(name) ? town : towns[town?.respawnTown];
}

function actorStock(bot) {
    const stock = new Map();
    for (const item of bot.backpack.fetchItems()) {
        const id = item.fetchSelfId();
        if (id === SANTA_HAT_ITEM || ((EXCHANGE_INPUTS.includes(id) || id === SPECIAL_TREE_ITEM) && !item.fetchEquipped())) {
            stock.set(id, (stock.get(id) || 0) + item.fetchAmount());
        }
    }
    return id => stock.get(id) || 0;
}

function equipSantaHat(session, bot) {
    if (session.characterLeaving || bot.backpack.fetchPaperdollSelfId(HAIR_SLOT)) return;
    const hat = bot.backpack.fetchItemFromSelfId(SANTA_HAT_ITEM);
    if (!hat || hat.fetchEquipped()) return;
    bot.backpack.useItem(session, hat.fetchId());
    if (!hat.fetchEquipped()) return;
    const response = invoke('GameServer/Network/Response');
    session.dataSendToOthers(response.charInfo(bot), bot);
    session.dataSendToMe(response.itemsList(bot.backpack.fetchItems()));
}

function movement() {
    return {
        approach: invoke('GameServer/Bot/AI/TownNpcApproach'),
        navigation: invoke('GameServer/Bot/AI/CompanionNavigationRecovery'),
        travel: invoke('GameServer/Bot/AI/BotTownTravel'),
        transit: invoke('GameServer/Bot/AI/TownTransitPolicy')
    };
}

async function exchangeAtSanta(session, visit) {
    const shop = invoke('GameServer/Items/LuxuryShopService');
    const bot = session.actor;
    const previousTalk = session.activeNpcTalk;
    const talk = { selfId: SANTA_ID, objectId: visit.santa.fetchId() };
    session.activeNpcTalk = talk;
    try {
        shop.open(session, SANTA_ID);
        const products = santaProducts(bot.fetchId(), actorStock(bot), () => bot.backpack.fetchPaperdollSelfId(HAIR_SLOT));
        for (const product of products) {
            if (session.actor !== bot || session.activeNpcTalk !== talk || session.christmasVisit !== visit
                || session.plan !== 'shopping') break;
            const order = exchangeOrder(product, actorStock(bot));
            if (!order) continue;
            await shop.exchange(session, SANTA_ID, order.entryId, order.amount);
            if (product === SANTA_HAT_ITEM && session.actor === bot && session.christmasVisit === visit) equipSantaHat(session, bot);
        }
    } finally {
        if (session.activeNpcTalk === talk) {
            session.activeNpcTalk = previousTalk;
            session.activeMultiSell = null;
        }
    }
}

function endVisit(session, visit) {
    if (session.christmasVisit !== visit) return;
    const { approach, navigation } = movement();
    approach.reset(session);
    navigation.clear(session);
    session.christmasVisit = undefined;
    session.christmasRetryAt = Date.now() + RETRY_DELAY;
    if (session.plan === 'shopping') session.plan = visit.resume;
    if (visit.travel) {
        session.shopTimer = undefined;
        session.preShopLocation = undefined;
        session.townTripForced = undefined;
    }
}

function visitSanta(session, bot, visit, now) {
    const { approach, navigation, travel, transit } = movement();
    if (visit.exchange) return true;
    if (session.plan !== 'shopping' || !Christmas.eventEnabled() || now >= visit.expiresAt
        || travel.hasCombatThreat(session, bot) || (visit.leader && transit.townAt(visit.leader.actor) !== visit.target.town)
        || (session.townEscape && !bot.state.fetchCasts())) {
        if (session.townEscape) {
            const pending = session.pendingTownTrip;
            travel.interruptEscape(session, bot);
            session.pendingTownTrip = pending;
        }
        endVisit(session, visit);
        return false;
    }
    if (session.townEscape) return true;
    const plan = approach.planOpen(session, bot, visit.target, 'christmas', { bodiesNear: invoke('GameServer/Bot/AI/TownNpcBodies').seenBy(bot) });
    if (plan.ready) {
        if (bot.state.fetchCombats?.()) return true;
        bot.automation?.abortAll?.(bot);
        visit.exchange = exchangeAtSanta(session, visit).catch(error => {
            if (!/^(luxury_shop_unavailable|multisell_)/.test(error.message)) require('../../FailureLog').note('event.christmas_bot_exchange', error);
        }).finally(() => endVisit(session, visit));
        return true;
    }
    const route = navigation.move(session, bot, plan.destination, 'christmas', {
        targetActor: null, arrivalRadius: plan.arrivalRadius
    });
    if (route.status === 'exhausted') {
        endVisit(session, visit);
        return false;
    }
    return true;
}

function plantTree(world, session, bot, stock, now) {
    const special = stock(SPECIAL_TREE_ITEM) > 0;
    const ordinary = stock(TREE_ITEM);
    // Plant the first ordinary tree, then save toward a special one. Special
    // trees take priority because their aura helps the nearby party recover.
    if (!special && (!ordinary || ordinary >= TREE_UPGRADE_COUNT || session.christmasPlantedTree)) return false;
    if (session.christmasPlantAt > now || session.coldLifeState?.stats?.christmasTree?.until > now
        || Christmas.hasPlantedTreeNear(world, bot, 500) || bot.isSitting?.()) return false;
    const tree = bot.backpack.fetchItems().find(item => item.fetchSelfId() === (special ? SPECIAL_TREE_ITEM : TREE_ITEM) && item.fetchAmount() > 0);
    if (!tree) return false;
    session.christmasPlantAt = now + RETRY_DELAY;
    bot.backpack.useItem(session, tree.fetchId());
    if (actorStock(bot)(tree.fetchSelfId()) < stock(tree.fetchSelfId())) {
        session.christmasPlantAt = now + TREE_LIFETIME_MS;
        session.christmasPlantedTree = true;
    }
    return true;
}

function tick(session, bot, botAI, now = Date.now()) {
    if (session.christmasVisit) return visitSanta(session, bot, session.christmasVisit, now);
    if (!Christmas.eventEnabled() || !BoardRules.isBotAccount(session.accountId) || session.playerAutopilot
        || session.persistenceMode === 'ephemeral' || session.characterLeaving || session.botSiegeParty || bot.isDead?.() || session.pendingTownTrip
        || !['hunting', 'resting', 'following'].includes(session.plan)) return false;
    if (session.christmasCheckAt > now) return false;
    const travel = invoke('GameServer/Bot/AI/BotTownTravel');
    if (travel.hasCombatThreat(session, bot) || bot.state.fetchCasts?.() || session.activeTrade || session.botTrade
        || bot.fetchPrivateStoreType?.() || session.coldLifeState?.stats?.tradeMeeting || session.activeEnchantItem) return false;
    session.christmasCheckAt = now + 1000;
    const stock = actorStock(bot);
    if (stock(SANTA_HAT_ITEM)) equipSantaHat(session, bot);
    const order = hasOrders(stock);
    if (!order && !stock(TREE_ITEM) && !stock(SPECIAL_TREE_ITEM)) return false;
    const transit = invoke('GameServer/Bot/AI/TownTransitPolicy');
    const world = invoke('GameServer/World/World');
    const currentTown = transit.townAt(bot);
    if (!currentTown && plantTree(world, session, bot, stock, now)) return true;
    if (session.christmasRetryAt > now || !order || Number(bot.fetchKarma?.() || 0) > 0) return false;
    const leader = session.partyCompanion && session.followPlayerSession;
    if (leader && (!currentTown || transit.townAt(leader.actor) !== currentTown)) return false;
    if (session.hotBackgroundPartyId && !currentTown) return false;
    const home = botAI.getClosestTown(bot.fetchLocX(), bot.fetchLocY(), bot.fetchLocZ());
    const destination = santaDestination(currentTown || home.name);
    if (!destination || ((leader || session.hotBackgroundPartyId) && destination.name !== currentTown)) return false;
    const town = destination.name;
    const santa = Christmas.santas(world).find(npc => santaTown(transit.pointOf(npc)) === town);
    if (!santa) return false;
    const resume = session.plan;
    const travelNeeded = currentTown !== town;
    if (travelNeeded) {
        const destinationTown = town === home.name ? undefined : { name: town, x: destination.locX, y: destination.locY, z: destination.locZ };
        const outcome = travel.request(session, bot, botAI, VISIT_REASON, { announce: false, destinationTown });
        if (!['walk', 'escape'].includes(outcome)) {
            if (session.pendingTownTrip?.reason === VISIT_REASON) session.pendingTownTrip = undefined;
            session.christmasRetryAt = now + RETRY_DELAY;
            return false;
        }
    }
    session.plan = 'shopping';
    const target = { ...transit.pointOf(santa), head: santa.fetchHead?.(), npcSelfId: SANTA_ID, actorId: santa.fetchId(), town };
    session.christmasVisit = { santa, target, leader, resume, travel: travelNeeded, expiresAt: now + VISIT_TIMEOUT };
    return visitSanta(session, bot, session.christmasVisit, now);
}

async function settleEndedEvent() {
    if (Christmas.eventEnabled()) return;
    const sellPrice = require('../Items/NpcSellRules').npcBuyPrice;
    const Data = invoke('GameServer/DataCache');
    const prices = new Map(EXCHANGE_INPUTS.map(id => [id, sellPrice(Data.items.find(item => item.selfId === id)?.template?.price)]));
    return invoke('Database').sellEndedChristmasStock(prices);
}

module.exports = { keepsForEvent, tick, settleEndedEvent };
