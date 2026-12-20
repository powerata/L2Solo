const Diagnostics = require('./EconomyDiagnostics');
const CombinedErrands = require('../Population/CombinedErrandPolicy');
const Packet = require('./StatsPacket');
const MarketOpportunity = invoke('GameServer/Bot/Economy/MarketOpportunity');
const PurchaseFunding = invoke('GameServer/Bot/Economy/PurchaseFunding');
const OfferOrder = require('./OfferOrder');
const OfferQuery = require('./OfferQuery');
const PriceDecision = require('./PriceDecision');
const Trace = require('../DecisionTrace');
function purchaseObservation(state, selfId, requested, budget, phase, reason, extra) {
    if (!Diagnostics.active()) return;
    Diagnostics.count('market', phase, reason);
    if (!Trace.detailed(state?.characterId)) return;
    Trace.detail({ owner: Number(state.characterId), phase, reason, item: Number(selfId), requested: Number(requested),
        wallet: Number(state.adena ?? state.inventory?.[57]?.amount), budget, available: budget,
        reserve: Number(Packet.refillReserve(state.stats?.money)), owned: Number(state.inventory?.[selfId]?.amount || 0),
        decisionSeq: Number(state.stats?.decisionSeq), activityLeaf: Number(state.stats?.activityLeaf),
        revision: Number(state.simulation?.revision), wishKey: state.stats?.wishFocus?.[0], town: state.currentRegion,
        errandAt: Number(state.stats?.marketErrand?.at), ...extra });
}

function priceRefused(state, line, count, board = null) {
    if (line?.custodyPolicy !== 1 && !line?.conditional) return false;
    board ||= invoke('GameServer/AfkTrade/AfkTradeService').boardIndex();
    const indexed = board.records.get(Number(line.recordId))?.find(row => Number(row.lineId) === Number(line.lineId));
    if (!indexed || Number(indexed.revision) !== Number(line.revision ?? line.expectedRevision)
        || Number(indexed.price) !== Number(line.price)) return false;
    return require('./MeetingPriceRefusals').rejects(indexed, count, state);
}

// What sells an item at a fixed price in each town: the NPC shops and the
// configured reserve (the city stores' shots and reserve gear lines: their stock
// never runs out for a cold bot, as the author's cold NPC restock had it).
// buyer: the bot's state (a reserve row naming its buyers: FixedShotOffers.offers).
function staticOffers(selfId, buyer) {
    return [...MarketOpportunity.npcOffersAll(selfId),
        ...MarketOpportunity.fixedStoreOffers(selfId, buyer)];
}

// The bot's round trip to a town in Adena, from its farming place
// (OfferOrder.tripCost); none to the town it is shopping in.
function tripFrom(state, timestamp = Date.now()) {
    return OfferOrder.purchaseTrip(state, spotId => invoke('GameServer/Bot/AI/SpotService').findById(spotId), timestamp);
}

// Keep the originating valuation through a trip. Zero is a real rate: it
// must not fall back to an unrelated funded item in the current packet.
function fundingTerms(options = {}) {
    const terms = {};
    if (typeof options.raidPreparationId === 'string') terms.raidPreparationId = options.raidPreparationId;
    for (const name of ['r', 'root', 'valueHours', 'survivalCost', 'survivalShare', 'side']) {
        if (options[name] !== undefined && options[name] !== null && Number.isFinite(Number(options[name]))) {
            terms[name] = Number(options[name]);
        }
    }
    return terms;
}

// The money the bot's own buy orders hold (its buy shop's escrow) is its own, as the
// planner counts it: a purchase pays PurchaseFunding.payable over the bag and that escrow
// at its place in the money queue (the queue's higher rows already hold the bids' money).
const ownEscrow = state => invoke('GameServer/Bot/Economy/BotAfkMarketService').buyOrderEscrow(state.characterId);

// price: the unit price this money buys at (a board line's, else the NPC's). stepBids: the
// money of the step's own root bids its buyer takes back to pay (PurchaseFunding.payable).
function purchaseMoney(state, plan, spent = 0, price = plan.npcPrice, stepBids = 0) {
    const wallet = PurchaseFunding.budget(state);
    const limit = Number.isFinite(plan.money) ? Math.max(0, plan.money - spent) : Infinity;
    let funded;
    if (plan.purpose === 'clan') {
        // The treasury part was already credited by ClanMarketService. It
        // is excluded from personal free money before adding its remainder.
        const clanPart = Math.min(wallet, Math.max(0, Number(plan.tag?.clanPart || 0) - spent));
        funded = clanPart + PurchaseFunding.payable({ ...state, adena: wallet - clanPart }, ownEscrow(state),
            { free: true, ownClanErrand: { clanId: plan.tag?.clanId, selfId: plan.selfId } });
    } else {
        const terms = fundingTerms(plan);
        const options = { itemId: plan.selfId, ...terms };
        // An old errand has no valuation. It may still restore its actual
        // missing survival kit, never the former general purchasing cap.
        if (plan.purpose === 'shots' || (terms.r === undefined && terms.valueHours === undefined)) {
            const context = plan.economy?.kitCost ? plan.economy : invoke('GameServer/Bot/Economy/EconomyContext').keptKit(state);
            const survival = PurchaseFunding.stockTerms(null, plan.selfId, PurchaseFunding.survivalTranche(context, plan.selfId, Number(price) || null));
            options.survivalCost = survival.survivalCost;
            if (survival.survivalShare !== undefined) options.survivalShare = survival.survivalShare;
            // The stock wish's rank at the price paid, not the estimate.
            if (plan.purpose === 'shots' && terms.r === undefined) {
                options.quoteScale = PurchaseFunding.quoteScale(context.price?.(plan.selfId), Number(price));
            }
        }
        funded = PurchaseFunding.payable(state, ownEscrow(state), options, null, stepBids);
    }
    return Math.max(0, Math.floor(Math.min(limit, funded)));
}

// The one purchase path of a cold bot: every
// board purchase is a trip to the seller's town. planPurchase picks the town
// (OfferQuery.cheapestTown over the board and the NPC shops, the bot's round
// trip included; none to the town it is shopping in); acquire buys there at
// once when the bot stands in it, else leaves it an errand and starts the
// author's market trip (GoalExecutor.beginMarketTravel); on arrival
// tryPurchase buys the errand (buyHere). One trip per purchase.
function planPurchase(state, selfId, amount, options = {}) {
    const { money = Infinity, maxPrice = Infinity, npc = true, towns = null,
        timestamp = Date.now(), cost = null } = options;
    const AfkTrade = invoke('GameServer/AfkTrade/AfkTradeService');
    const board = AfkTrade.boardIndex();
    // The selected executable quote funds its own missing mandatory units.
    // A personal estimate never becomes a second purse held across the trip.
    let fundingContext;
    const accept = line => {
        if (options.npcOnly || options.backedOnly && (line.conditional || line.custodyPolicy === 1)) return false;
        // The lines the bot's build quotes (OfferQuery.admits, the build's reader); a
        // raid's supply too: graded shots sell to bots only from crafters' lines, most
        // of them conditional ads bought in a meeting.
        return OfferQuery.admits(line, state);
    };
    // The units other bots' trips claim are gone for this buyer (OfferQuery.takeableUnits).
    const countOf = line => Math.max(0, OfferQuery.takeableUnits(line, state)
        - (options.claimed?.get(`${line.recordId}:${line.lineId}`) || 0));
    const acceptFill = (line, count) => {
        const refused = priceRefused(state, line, count, board);
        if (refused) options.onPriceRefusal?.(line, count);
        return !refused;
    };
    const moneyForTown = (_town, npcPrice, lines) => {
        if (!options.currentFunding) return money;
        const first = lines.find(line => accept(line) && Number(line.price) > 0 && Number(line.price) <= maxPrice
            && countOf(line) >= 1 && Number(line.ownerId ?? line.sourceId) !== Number(state.characterId)
            && (!(npcPrice > 0) || Number(line.price) <= npcPrice));
        const price = Number(first?.price || npcPrice || 0);
        fundingContext ||= options.economy?.kitCost ? options.economy : invoke('GameServer/Bot/Economy/EconomyContext').keptKit(state);
        return purchaseMoney(state, { ...options, economy: fundingContext, selfId: Number(selfId), npcPrice: price });
    };
    let plan;
    if (options.sourcePlan) {
        const source = options.sourcePlan;
        if (!source.town || towns && !towns.includes(source.town) || Number(source.selfId) !== Number(selfId)) return null;
        const quotes = (source.lines || []).map(entry => {
            const quoted = entry.line;
            if (!options.refreshSource) return quoted;
            // Earlier inputs bought from this shop may have advanced its
            // revision. Rebind only the same physical line at the same price
            // and custody; never broaden the producer's accepted sources.
            return board.records.get(Number(quoted.recordId))?.find(line =>
                line.lineId === Number(quoted.lineId) && line.storeType === quoted.storeType
                && line.ownerId === Number(quoted.ownerId) && line.selfId === Number(selfId)
                && line.price === Number(quoted.price) && line.enchant === Number(quoted.enchant || 0)
                && line.custodyPolicy === Number(quoted.custodyPolicy || 0));
        }).filter(Boolean);
        let npcPrice = 0;
        if (npc && Number.isSafeInteger(Number(source.npc)) && Number(source.npc) > 0) {
            const lineCost = (source.lines || []).reduce((sum, entry) => sum + Number(entry.price) * Number(entry.count), 0);
            const price = Number(source.npcPrice ?? (Number(source.cost) - lineCost) / Number(source.npc));
            if (staticOffers(selfId, state).some(offer => offer.town === source.town && Number(offer.price) === price)) npcPrice = price;
        }
        const filled = OfferQuery.fill(quotes, amount, { money: moneyForTown(source.town, npcPrice, quotes), maxPrice, npcPrice,
            excludeOwner: state?.characterId, accept, acceptFill, countOf });
        if (filled.units < amount) options.onUnfilled?.({ amount, planned: Number(source.npc || 0)
            + (source.lines || []).reduce((sum, entry) => sum + Number(entry.count), 0),
            money: moneyForTown(source.town, npcPrice, quotes), cost: Number(source.cost) });
        if (filled.units < amount || !Number.isFinite(Number(source.landed))) return null;
        plan = { ...filled, town: source.town, npcPrice, whole: true, spendBudget: moneyForTown(source.town, npcPrice, quotes),
            landed: filled.cost + Math.max(0, Number(source.landed) - Number(source.cost || 0)) };
    } else {
        plan = OfferQuery.cheapestTown(board, selfId, {
            amount, money, moneyForTown, maxPrice, towns, excludeOwner: state?.characterId, accept, acceptFill, countOf,
            requireRepeatable: options.purpose === 'raid_supply',
            npcOffers: npc ? staticOffers(selfId, state) : [], cost: cost || tripFrom(state, timestamp),
            quoteDepth: options.quoteDepth ? PriceDecision.QUOTE_DEPTH : 0
        });
        // An errand retains its finite quote depth, including a legal NPC
        // remainder. Arrival must not turn that selected source into a
        // partial buy or expand to the full public market.
        if (options.quoteDepth && !plan?.whole) plan = null;
    }
    // A reserved raid needs its whole missing stock. Check the actual mixed
    // quote plus the trip, rather than pricing every unit at the ceiling.
    // Reuse this planning pass at departure and arrival, with no second scan.
    if (options.purpose === 'raid_supply' && plan
        && (plan.units < amount || !Number.isFinite(plan.landed) || plan.landed > money)) plan = null;
    if (Diagnostics.active()) purchaseObservation(state, selfId, amount, money, 'purchase_plan', plan ? 'source_selected' : 'no_affordable_source',
        Trace.detailed(state.characterId) ? { planned: Number(plan?.units || 0), remaining: Math.max(0, amount - Number(plan?.units || 0)),
            cost: Number(plan?.cost), town: plan?.town, source: plan?.npc > 0 ? 'npc_and_board' : 'board', unitPrice: Number(plan?.npcPrice),
            caller: options.purpose || 'planPurchase' } : undefined);
    return plan ? { ...plan, selfId: Number(selfId), amount: Number(amount), money: plan.spendBudget ?? money, ...fundingTerms(options),
        ...(options.purpose ? { purpose: options.purpose } : {}), ...(options.tag ? { tag: options.tag } : {}) } : null;
}

function pendingErrand(state, timestamp = Date.now()) {
    const errands = CombinedErrands.pending(state, timestamp);
    return errands.find(errand => errand.town === state?.currentRegion) || errands[0] || null;
}

function errandGoal(errand) {
    return { type: 'market_errand', status: 'active', target: { itemId: errand.selfId, amount: errand.amount },
        plan: { expectedBenefit: 'market_errand', marketTown: errand.town, purpose: errand.purpose } };
}

module.exports = { planPurchase, tripFrom, pendingErrand, errandGoal };
