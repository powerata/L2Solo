'use strict';

// Planning prices a whole order. ShoppingState pays for one available line at
// the seller. A partial fill is re-quoted from the actual backpack on the next visit.
function acquire(state, selfId, amount, options = {}) {
    const session = invoke('GameServer/World/World').registeredActorById(state.characterId)?.session;
    const actor = session?.actor;
    if (!actor || session.populationStaging || actor.isDead() || session.partyCompanion || session.hotBackgroundPartyId
        || session.trade || session.activeNegotiation || actor.fetchPrivateStoreType?.()) return null;
    if (options.clanOrder && Number(actor.fetchClanId()) !== options.clanOrder.clanId) return null;
    const plan = invoke('GameServer/Bot/Economy/ColdMarketService').planPurchase(state, selfId, amount, options);
    if (!plan) return null;
    if (session.companionShopping || session.townEscape || session.activeTrade || actor.state.fetchCombats())
        return { plan, pending: true };
    const market = invoke('GameServer/Bot/Economy/MarketOpportunity');
    const entry = plan.lines?.find(line => line.count > 0);
    const offer = entry ? invoke('GameServer/AfkTrade/AfkTradeService').offerOf(entry.line, plan.town)
        : market.npcOffers(selfId, plan.town).find(o => Number(o.price) === Number(plan.npcPrice));
    if (!offer || entry && Number(offer.price) !== Number(entry.price)
        || Number(offer.price) > Number(options.maxPrice ?? Infinity)) return null;
    const target = market.offerTarget(offer, plan.town);
    if (![target.locX, target.locY, target.locZ].every(Number.isFinite)) return null;
    const units = Math.min(amount, entry ? entry.count : plan.npc);
    if (!(units > 0)) return null;
    const ai = invoke('GameServer/Bot/BotAI');
    const travel = invoke('GameServer/Bot/AI/BotTownTravel').request(session, actor, ai, options.purpose, {
        preserveShoppingTarget: true, announce: false,
        destinationTown: { name: plan.town, x: target.locX, y: target.locY, z: target.locZ }
    });
    if (travel !== 'walk' && travel !== 'escape') return { plan, pending: travel === 'deferred' };
    session.companionShopping = {
        kind: entry ? 'market_purchase' : 'npc_equipment_purchase', itemId: selfId, amount: units,
        price: offer.price, sourceId: offer.sourceId, sourceType: offer.sourceType, lineId: offer.lineId,
        itemName: offer.itemName, target, clanOrder: options.clanOrder,
        ...(options.raidPreparationId ? { funding: { raidPreparationId: options.raidPreparationId, itemId: selfId } } : {})
    };
    session.shoppingTarget = target;
    session.resumeAfterShopping = 'hunting';
    ai.wakeup(session);
    return { plan, traveling: true };
}

// The buyer gets credit only at the counter. Interrupted trips therefore carry
// no funds. A failed purchase returns its advance, even if the shop view closed.
async function atCounter(session, errand, amount, current, buy) {
    const actor = session.actor;
    if (errand.funding?.raidPreparationId) {
        const state = actor && invoke('GameServer/Bot/Population/BotLifeState').cachedState(actor.fetchId());
        const marker = state && require('../Population/RaidSupplyPolicy').held(state);
        if (!current() || !marker || marker.id !== errand.funding.raidPreparationId
            || marker.supply?.selfId !== errand.itemId || marker.supply.priceCap < errand.price
            || marker.owner === 'clan' && Number(actor.fetchClanId()) !== Number(marker.clanId)
            || actor.isDead() || session.partyCompanion || session.hotBackgroundPartyId
            || Number(actor.backpack.fetchItemFromSelfId(errand.itemId)?.fetchAmount() || 0) + amount > marker.supply.target)
            throw Error('raid_order_changed');
    }
    const order = errand.clanOrder;
    if (!order) return buy();
    const valid = () => actor && session.actor === actor && current() && !actor.isDead()
        && !session.partyCompanion && !session.hotBackgroundPartyId && Number(actor.fetchClanId()) === order.clanId;
    if (!valid()) throw Error('clan_buyer_changed');
    const credit = invoke('GameServer/Clan/ClanPurchaseCredit');
    const life = invoke('GameServer/Bot/Population/BotLifeState');
    const id = Number(actor.fetchId());
    const state = life.cachedState(id);
    if (!state || state.phase !== 'hot' || state.party?.partyId) throw Error('clan_buyer_changed');
    const gear = order.kind === 'equipment';
    const goal = gear ? state.stats?.equipmentPlan : (await invoke('GameServer/Clan/ClanGoalService')
        .clanProjectionById(order.clanId))?.state?.goal;
    const actualKey = gear ? goal?.clanGoal?.goalKey : goal?.updatedAt;
    if (!valid() || actualKey !== order.key || Number(gear ? goal?.target?.selfId : goal?.target?.itemId) !== errand.itemId
        || (!gear && (goal.plan?.kind !== 'market' || Number(goal.progress) >= Number(goal.required))))
        throw Error('clan_goal_changed');
    const kind = gear ? 'clan_goal_purchase' : 'clan_level_purchase';
    const price = errand.price * amount;
    const advance = order.playerControlled ? { ok: true, clanPart: 0 }
        : await credit.fund(order.clanId, { ...state, adena: Number(actor.backpack.fetchItemFromSelfId(57)?.fetchAmount() || 0) },
            price, kind, gear ? null : goal, order.delegated);
    if (!advance.ok) throw Error(advance.code);
    let spent = 0;
    try {
        if (!valid()) throw Error('clan_buyer_changed');
        const result = await buy();
        if (!result) throw Error('clan_purchase_failed');
        spent = Number(result.totalPrice ?? result.totalAdena ?? price);
        if (!gear) session.clanMarketReceipt = { ...order, itemId: errand.itemId, price: spent,
            sourceId: errand.sourceId, sourceType: errand.sourceType, town: errand.target.town };
        return result;
    } finally {
        const change = Math.max(0, advance.clanPart - spent);
        if (change) {
            const returned = await credit.refund(order.clanId, id, change, kind + '_refund');
            if (!returned.ok) throw Error(returned.code);
        }
    }
}

module.exports = { acquire, atCounter };
