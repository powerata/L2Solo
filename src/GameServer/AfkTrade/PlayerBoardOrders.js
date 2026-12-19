'use strict';

const Html = require('../World/Generics/HtmlKit');
const Rules = require('./BoardRules');
const { BUY, SELL } = Rules;
const PAGE = 6;
const number = n => n.toLocaleString('en-US');
const money = n => number(n) + ' a';
const valid = value => /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
const action = (label, command, role = 'primary') => ({ label, command: 'board orders ' + command, role });
const back = { label: 'My orders', command: 'board orders', role: 'back' };
const messages = {
    market_busy: 'Finish other trades, shop management or combat before using the market.',
    market_in_town: 'Visit any town to trade on the market.',
    market_slots: 'Make room in your bag before buying this item.',
    market_weight: 'This purchase would exceed your weight limit.',
    invalid_order: 'Enter a positive whole quantity and unit price.',
    items_missing: 'This item is no longer available in your bag.',
    insufficient_funds: 'You do not have enough Adena to reserve this purchase.',
    duplicate_order: 'You already have an order for this item. Cancel it before replacing it.',
    record_changed: 'This order has changed. Check the remaining quantity.'
};

function create({ exchange, page, model, send, itemName, marketCommand, current }) {
    function render(session, { title, message, rows = [], actions, input, details = [], itemId = 0, pageNo = 1, search = false }) {
        let body = Html.font(title, Html.COLOR.title) + '<br>' + Html.font(message) + '<br>';
        if (search) body += Html.columns([
            Html.cell('<edit var="order_query" width=170 height=15 length=48>', { width: 180 }),
            Html.cell(Html.button('Search', 'board search $order_query', { width: 80 }), { width: 90 })
        ]) + '<br>';
        if (itemId) body += Html.font(itemName(itemId), Html.COLOR.title) + '<br>';
        if (details.length) body += Html.keyValueRows(details.map(([key, value]) => [key, Html.esc(value)])) + '<br>';
        if (input) body += Html.columns([
            Html.cell('<edit var="order_value" width=140 height=15 length=16>', { width: 150 }),
            Html.cell(Html.button(input.label, input.command + ' $order_value', { width: 108 }), { width: 120 })
        ]) + '<br>';
        for (const row of rows) {
            body += Html.link(row.name, row.select.command) + '<br1>'
                + Html.font([row.mode, row.quantity, row.price].filter(Boolean).join(' | ')) + '<br>';
        }
        for (const a of actions) body += Html.link(a.label, a.command) + '<br1>';
        return send(session, page(body), model(session, { title, message, screen: search || rows.length ? 'search' : 'detail',
            rows, actions: input ? [input, ...actions] : actions, details, page: pageNo, itemId, itemName: itemId ? itemName(itemId) : '' }));
    }

    function list(session, side, offset = 0, query = '', note = '') {
        const own = !side;
        const entries = own ? exchange().orders(session.actor) : exchange().choices(session.actor, side, query);
        const start = Math.min(offset, Math.max(0, Math.ceil(entries.length / PAGE) - 1) * PAGE);
        session.playerBoardOrders = { playerId: session.actor.fetchId(), side, start, query };
        const rows = entries.slice(start, start + PAGE).map(entry => ({
            itemId: entry.selfId,
            name: (entry.enchant ? '+' + entry.enchant + ' ' : '') + itemName(entry.selfId),
            mode: own ? entry.storeType === BUY ? 'Buying' : 'Selling' : side === SELL ? 'In your bag' : 'Buy order',
            quantity: entry.count ? number(entry.count) : '',
            price: own ? money(entry.price) + ' each' : '',
            select: own ? action('Review order', 'review ' + entry.recordId + ' ' + entry.revision)
                : action('Select', 'select ' + (entry.objectId || entry.selfId))
        }));
        const actions = own ? [...(exchange().enabled() ? [action('Sell from bag', 'sell'), action('Place buy order', 'buy')] : []),
            { label: 'Back to market', command: marketCommand(session), role: 'back' }] : [back];
        if (start) actions.unshift(action('Previous', 'page ' + (start - PAGE), 'prev'));
        if (start + PAGE < entries.length) actions.push(action('Next', 'page ' + (start + PAGE), 'next'));
        const title = own ? 'My orders' : side === SELL ? 'Sell from bag' : 'Place buy order';
        const message = note || (own ? rows.length ? 'Select an order to review or cancel it.' : 'You have no open orders.'
            : side === BUY && !query ? 'Search by item name, even if nobody is selling it.'
                : rows.length ? 'Select an item to set quantity and price.' : 'No matching tradable items.');
        return render(session, { rows, actions, title, message, pageNo: 1 + start / PAGE, search: !own });
    }

    // Both clients have one numeric input. Each step consumes only the draft
    // from the preceding screen. An old confirmation cannot post a new draft.
    function editor(session, draft, note = '') {
        const token = session.playerBoardOrderSerial = (session.playerBoardOrderSerial || 0) + 1;
        session.playerBoardOrders = { playerId: session.actor.fetchId(), token, draft };
        const selling = draft.side === SELL;
        const details = draft.enchant ? [['Enchant', '+' + draft.enchant]] : [];
        if (selling) details.push(['In bag', number(draft.available)]);
        if (draft.count) details.push(['Quantity', number(draft.count)]);
        if (draft.price) {
            const total = draft.count * draft.price;
            details.push(['Unit price', money(draft.price)], [selling ? 'Total' : 'Reserved', money(total)]);
            if (selling) details.push(['Seller fee', Rules.feePercent() + '% per sale'], ['If sold in full', money(total - Rules.fee(total))]);
        }
        const input = !draft.price && action(draft.count ? 'Set price' : 'Set quantity', 'value ' + token, 'quantity');
        const message = note || (!draft.count ? 'How many units?' : !draft.price ? 'Enter the price per unit in Adena.'
            : selling ? 'The market will hold these items until sold or cancelled.' : 'The market will hold the full payment until filled or cancelled.');
        return render(session, { title: selling ? 'Sell from bag' : 'Place buy order', itemId: draft.selfId, details, message, input,
            actions: draft.price ? [action('Post order', 'post ' + token), back] : [back] });
    }

    function review(session, id, revision) {
        const line = exchange().orders(session.actor).find(row => row.recordId === id && row.revision === revision);
        if (!line) return list(session, null, 0, '', messages.record_changed);
        session.playerBoardOrders = { playerId: session.actor.fetchId(), id, revision };
        const selling = line.storeType === SELL;
        return render(session, { title: selling ? 'Sell order' : 'Buy order', itemId: line.selfId,
            message: selling ? 'Cancel to return unsold items to your bag.' : 'Cancel to recover the remaining Adena.',
            details: [...(line.enchant ? [['Enchant', '+' + line.enchant]] : []), ['Remaining', number(line.count)],
                ['Unit price', money(line.price)], [selling ? 'Total' : 'Reserved', money(line.price * line.count)]],
            actions: [action('Cancel order', 'withdraw ' + id + ' ' + revision), back] });
    }

    async function handle(session, parts) {
        const [,, verb, first, second] = parts, state = session.playerBoardOrders;
        const actor = session.actor, epoch = session.nativeBoardEpoch;
        if (!exchange().enabled() && (state?.side || !['page', 'review', 'withdraw'].includes(verb))) return list(session);
        if (state && state.playerId !== actor.fetchId()) return list(session);
        if (parts[1] === 'search' && state?.side) {
            const query = parts.slice(2).join(' ').trim();
            if (query.length > 48 || /[\p{Cc}$]/u.test(query)) return list(session, state.side);
            return list(session, state.side, 0, query);
        }
        if (!verb) return list(session);
        if (verb === 'sell' || verb === 'buy') return list(session, verb === 'sell' ? SELL : BUY);
        if (!state) return list(session);
        if (verb === 'page' && Number.isSafeInteger(Number(first)) && Number(first) >= 0 && Number(first) % PAGE === 0)
            return list(session, state.side, Number(first), state.query);
        if (verb === 'review' && valid(first) && valid(second)) return review(session, Number(first), Number(second));
        if (verb === 'select' && state.side && valid(first)) {
            const row = exchange().selection(actor, state.side, Number(first));
            if (!row) return list(session, null, 0, '', messages.items_missing);
            return editor(session, { side: state.side, objectId: row.objectId, selfId: row.selfId, enchant: row.enchant, available: row.count });
        }
        if (verb === 'value' && state.draft && first === String(state.token) && !state.draft.price) {
            const draft = state.draft, value = Number(second);
            if (!valid(second) || parts.length !== 5 || draft.count && !Number.isSafeInteger(draft.count * value))
                return editor(session, draft, messages.invalid_order);
            if (!draft.count && draft.side === SELL && value > draft.available) return editor(session, draft, messages.items_missing);
            return editor(session, { ...draft, [draft.count ? 'price' : 'count']: value });
        }
        const post = verb === 'post' && state.draft?.price && first === String(state.token) && parts.length === 4;
        const cancel = verb === 'withdraw' && state.id && Number(first) === state.id && Number(second) === state.revision && parts.length === 5;
        if (!post && !cancel) return list(session, null, 0, '', messages.record_changed);
        session.playerBoardOrders = undefined;
        session.playerBoardOrderPending = state;
        try {
            const result = await (post ? exchange().post(session, state.draft) : exchange().withdraw(session, state.id, state.revision));
            if (session.actor !== actor || current && !current() || session.nativeBoardVersion >= 1 && session.nativeBoardEpoch !== epoch) return;
            return list(session, null, 0, '', result.ok ? post ? 'Order posted.' : 'Order cancelled. Your remaining balance has been returned.'
                : messages[result.reason] || 'The order could not be updated.');
        } finally {
            if (session.playerBoardOrderPending === state) session.playerBoardOrderPending = undefined;
        }
    }

    return { list, handle };
}
module.exports = { create, messages };
