'use strict';

// The global market uses the same item/escrow custody as AFK stores. A bot's
// personal advertisement still goes through TradeMeetingService.
const Rules = require('./BoardRules');
const { SELL, BUY } = Rules;
const Templates = require('../Item/ItemTemplateIndex');
const Beginner = require('../Items/C4BeginnerShots');
const Karma = require('../Karma');
const { ITEM: { seal } } = require('../Clan/ClanAmbitionRules');
const { canSell } = require('../Items/NpcSellRules');
const positive = value => Number.isSafeInteger(value) && value > 0;
const failed = reason => ({ ok: false, reason });
const catalog = () => invoke('GameServer/DataCache').items;
const template = id => Templates.find(catalog(), id);
let questTools;

function tradable(row) {
    const id = Number(row?.selfId);
    return positive(id) && id !== 57 && id !== seal && !!row.template?.name
        && !String(row.template.kind).endsWith('.Quest') && Number(row.template.class2) !== 3
        && !row.template.questItem && !row.template.temporaryQuestTool
        && !(questTools ||= new Set(require('../Quest/QuestRegistry').equipmentTools())).has(id)
        && !Beginner.isRestricted(id) && !require('../Siege/CastleServices').isRegalia(id);
}

function saleItem(item) {
    if (!item || !canSell(item) || item.model?.reserved || item.model?.quest) return null;
    const selfId = Number(item.fetchSelfId()), row = template(selfId);
    if (!tradable(row)) return null;
    return { selfId, objectId: Number(item.fetchId()), name: row.template.name, enchant: Number(item.fetchEnchantLevel?.() || 0),
        count: row.etc?.stackable ? Number(item.fetchAmount()) : 1 };
}

function selection(actor, side, id) {
    if (side === SELL) return saleItem(actor.backpack.fetchItemRaw(id));
    const row = template(id);
    return side === BUY && tradable(row) ? { selfId: id, name: row.template.name, enchant: 0 } : null;
}

// A wanted item need not be held by the buyer or listed by a seller.
function choices(actor, side, query) {
    const term = query.toLowerCase();
    const matches = name => name?.toLowerCase().includes(term);
    const rows = side === SELL ? actor.backpack.fetchItems().map(saleItem).filter(row => matches(row?.name))
        : term ? catalog().filter(row => matches(row?.template?.name) && tradable(row))
            .map(row => ({ selfId: Number(row.selfId), name: row.template.name })) : [];
    return rows.sort((a, b) => a.name.localeCompare(b.name) || a.selfId - b.selfId || (a.objectId || 0) - (b.objectId || 0));
}

function rejected(error) {
    const reason = ({
        inventory_item_changed: 'items_missing', not_enough_adena: 'insufficient_funds',
        afk_trade_shop_changed: 'record_changed', afk_trade_price_changed: 'record_changed',
        afk_trade_stock_changed: 'record_changed', afk_trade_shop_unavailable: 'record_changed',
        afk_trade_demand_changed: 'record_changed', afk_trade_budget_changed: 'record_changed',
        board_ad_exists: 'duplicate_order', market_in_town: 'market_in_town', market_busy: 'market_busy',
        market_slots: 'market_slots', market_weight: 'market_weight'
    })[error.message];
    if (!reason) throw error;
    return failed(reason);
}

function create({ afk, database, meetings, human, enabled }) {
    function access(session, actor, { returning = false } = {}) {
        if ((!enabled() && !returning) || !human(session) || !afk().isBoardReady() || session.actor !== actor
            || session.characterLeaving || session.activeTrade || session.botTrade || session.playerAutopilot
            || session.botSession || session.persistenceMode === 'ephemeral' || actor.fetchIsOnline?.() === false
            || invoke('GameServer/World/World').registeredActorById(actor.fetchId())?.session !== session
            || session.playerBoardCraftPending || session.activeEnchantItem || actor.fetchPrivateStoreType?.()
            || actor.state?.fetchCombats?.() || actor.state?.fetchCasts?.() || actor.state?.fetchHits?.()) throw Error('market_busy');
        const town = invoke('GameServer/Bot/AI/TownTransitPolicy').townAt(actor);
        if (!town || Karma.townFor(actor.fetchKarma?.(), town) !== town) throw Error('market_in_town');
        return town;
    }

    function orders(actor) {
        return afk().boardIndex().ownerLines(Number(actor.fetchId()))
            .filter(line => line.custodyPolicy !== 1 && (line.kind === 'sell_ad' || line.kind === 'buy_ad'))
            .sort((a, b) => b.recordId - a.recordId);
    }

    // A server switched back to local trade must still let the original
    // owner recover items and funds deposited before the restart.
    function manageable(actor) {
        return enabled() || afk().isBoardReady() && orders(actor).length > 0;
    }

    async function post(session, draft) {
        const actor = session.actor, ownerId = Number(actor.fetchId());
        const { side, selfId, objectId, enchant, count, price } = draft;
        if (![BUY, SELL].includes(side) || !positive(price) || !positive(count) || !positive(price * count)) return failed('invalid_order');
        try {
            const town = access(session, actor);
            const validate = () => {
                if (access(session, actor) !== town) throw Error('market_in_town');
                const current = selection(actor, side, side === SELL ? objectId : selfId);
                if (!current || current.selfId !== selfId || current.enchant !== enchant
                    || side === SELL && count > current.count) throw Error('inventory_item_changed');
            };
            validate();
            const row = template(selfId);
            const result = await database().createAfkTradeShop(ownerId, {
                kind: side === SELL ? 'sell_ad' : 'buy_ad', storeType: side, town, validate,
                lines: [{ selfId, objectId, count, price, enchant, name: row.template.name,
                    slot: Number(row.etc?.slot || 0), stackable: !!row.etc?.stackable }]
            });
            afk().refreshRecord(result.shop);
            afk().syncOnlineInventory(ownerId, result.ownerInventory);
            return { ok: true, action: 'posted', id: result.shop.id };
        } catch (error) { return rejected(error); }
    }

    async function withdraw(session, id, revision) {
        const actor = session.actor, ownerId = Number(actor.fetchId());
        try {
            const validate = () => access(session, actor, { returning: true });
            validate();
            if (!orders(actor).some(row => row.recordId === id && row.revision === revision)) return failed('record_changed');
            const result = await database().closeBoardRecord(ownerId, id, { expectedRevision: revision, validate });
            if (!result.closed) return failed('record_changed');
            afk().refreshRecord(result.record);
            afk().syncOnlineInventory(ownerId, result.ownerInventory);
            return { ok: true, action: 'withdrawn' };
        } catch (error) { return rejected(error); }
    }

    async function trade(session, request, line, offer) {
        const actor = session.actor, playerId = Number(actor.fetchId()), held = session.playerBoardPreparation;
        const amount = Number(request.amount ?? 1), total = line.price * amount;
        const selling = line.storeType === BUY;
        if (!positive(amount) || !Number.isSafeInteger(total) || total < 0 || amount > line.count || line.custodyPolicy === 1
            || !tradable(template(line.selfId))) return failed('record_changed');
        try {
            access(session, actor);
            if (!request.confirmed) {
                const match = selling ? actor.backpack.fetchItems().find(item => Number(item.fetchSelfId()) === line.selfId
                    && Number(item.fetchEnchantLevel?.() || 0) === line.enchant && saleItem(item)?.count >= amount) : null;
                if (selling && !match) return failed('items_missing');
                if (held?.preparationId) meetings().discard(held.preparationId);
                session.playerBoardPreparation = { kind: line.kind, id: line.recordId, lineId: line.lineId, selfId: line.selfId,
                    price: line.price, revision: line.revision, amount, exchange: true, playerId, objectId: match?.fetchId() };
                return { ok: true, action: 'confirm_trade', exchange: true, ownerName: offer.sourceName, side: line.storeType,
                    amount, price: line.price, total, selfId: line.selfId, enchant: line.enchant, town: line.town, available: line.count };
            }
            if (!held?.exchange || held.playerId !== playerId || held.id !== line.recordId || held.lineId !== line.lineId
                || held.selfId !== line.selfId || held.amount !== amount || held.price !== line.price
                || held.revision !== line.revision) return failed('record_changed');
            session.playerBoardPreparation = undefined;
            const validate = () => {
                access(session, actor);
                if (!selling) {
                    const capacity = invoke('GameServer/Inventory/PickupCapacity').check(actor, line.selfId, amount, {});
                    if (capacity.reason) throw Error('market_' + capacity.reason);
                    return;
                }
                const current = selection(actor, SELL, held.objectId);
                if (!current || current.selfId !== line.selfId || current.enchant !== line.enchant
                    || current.count < amount) throw Error('inventory_item_changed');
            };
            validate();
            const result = await afk()[selling ? 'sellToShop' : 'buyFromShop'](playerId, offer.store, line.selfId, amount, {
                objectId: held.objectId, lineId: line.lineId, expectedPrice: line.price, expectedRevision: line.revision, validate
            });
            return { ok: true, action: 'completed', exchange: true, amount, selling, total: result.totalPrice, fee: result.fee || 0 };
        } catch (error) { return rejected(error); }
    }

    return { enabled, manageable, orders, post, withdraw, trade, choices, selection };
}

module.exports = { create };
