'use strict';

const Html = require('../World/Generics/HtmlKit');
const Templates = require('../Item/ItemTemplateIndex');
const { SELL, BUY } = require('./BoardRules');
const PAGE = 10;
const categories = ['Any', 'Weapons', 'Armor', 'Jewelry', 'Materials', 'Recipes', 'Supplies', 'Other'];
const grades = ['Any', 'NG', 'D', 'C', 'B', 'A', 'S'];
const types = { All: 'all', Global: 'all', Meetings: 'meeting', Shops: 'shop' };
const { esc, font } = Html;

function category(id) {
    const kind = Templates.find(invoke('GameServer/DataCache').items, id)?.template?.kind || '';
    if (kind.startsWith('Weapon.')) return 'Weapons';
    if (kind.startsWith('Armor.Jewel')) return 'Jewelry';
    if (kind.startsWith('Armor.')) return 'Armor';
    if (kind.startsWith('Other.Material')) return 'Materials';
    if (kind.startsWith('Other.Recipe')) return 'Recipes';
    return /^Other\.(Shot|Potion|Scroll|Arrow)/.test(kind) ? 'Supplies' : 'Other';
}

function grade(id) {
    const rank = invoke('GameServer/Bot/Economy/MarketCounters').gradeOf(id);
    return rank === 'none' ? 'NG' : rank.toUpperCase();
}

function columns(cells) {
    return '<table width=600 cellspacing=0 cellpadding=0><tr>' + cells.map(([width, html]) =>
        '<td FIXWIDTH=' + width + ' align=center>' + html + '</td>').join('') + '</tr></table>';
}

function table(head, rows) {
    return '<table width=600 cellspacing=0 cellpadding=1><tr>' + head.map(([width, label], i) =>
        '<td FIXWIDTH=' + width + (i ? ' align=right' : '') + '>' + font(label, 'LEVEL') + '</td>').join('')
        + '</tr>' + rows.map(row => '<tr><td>' + row.join('</td><td align=right>') + '</td></tr>').join('') + '</table>';
}

function select(name, values, active) {
    const choices = [active, ...values.filter(v => v !== active)];
    return '<combobox var="' + name + '" width=134 height=17 list="' + esc(choices.join(';')) + '">';
}

// Each interaction gets a new view. Store only navigation and filters between
// requests. The page's opaque actions carry the terms of a specific offer.
function create({ session, view, service, normalize, towns, itemName, amount, text, requestOf, ordersAvailable, globalMarket, meeting }) {
    const initial = () => ({ ...normalize(session), category: 'Any', grade: 'Any', search: '', offset: 0, history: [] });
    const saved = session.nativeCommunityMarket;
    let query = saved?.actor === session.actor ? saved.query : initial();
    const action = (op, args = {}) => ({ kind: 'market', op, ...args });
    const link = (label, op, args) => view.anchor(label, action(op, args));
    const browse = (label, changes) => link(label, 'browse', { query: { ...query, ...changes } });
    const catalogue = { selfId: 0, enchant: null, cursor: null, history: [], catalogueHistory: null };
    const reset = { ...catalogue, offset: 0 };
    const nameOf = row => (row.enchant ? '+' + row.enchant + ' ' : '') + itemName(row.selfId);
    const runLink = (label, command) => link(label, 'execute', { command });
    const typeLabel = () => query.tradeType === 'meeting' ? 'Meetings' : query.tradeType === 'shop' ? 'Shops'
        : query.side !== 'workshop' && globalMarket() ? 'Global' : 'All';

    function navigation() {
        const cells = [[SELL, 'Buy items'], [BUY, 'Sell items'], ['workshop', 'Craft']].map(([side, label]) =>
            [145, side === query.side ? font(label, 'LEVEL')
                : browse(label, { ...reset, side, tradeType: side === 'workshop' ? 'all' : query.tradeType })]);
        if (ordersAvailable(session)) cells.push([150, runLink('My orders', 'board orders')]);
        view.block(columns(cells));
    }

    function filters(note) {
        view.title('Filter market offers');
        if (note) view.line(note);
        const available = ['All towns', ...towns(session, { ...query, tradeType: 'all' })];
        const fields = ['category', 'grade', 'source', 'town'];
        const sources = query.side === 'workshop' ? ['All'] : [globalMarket() ? 'Global' : 'All', 'Meetings', 'Shops'];
        view.block(columns([[145, 'Category'], [145, 'Grade'], [145, 'Offer type'], [145, 'Town']]));
        view.block(columns([[145, select('category', categories, query.category)], [145, select('grade', grades, query.grade)],
            [145, select('source', sources, typeLabel())], [145, select('town', available, query.town || 'All towns')]]));
        view.block(columns([[200, link('Apply filters', 'apply', { fields, available, sources })],
            [200, link('Clear filters', 'clear')], [200, link('Back', 'browse')]]));
        if (query.search) view.line('Item name - ' + query.search);
        view.send();
    }

    function search() {
        view.block(columns([[75, 'Item name'], [205, view.edit('item', 195, 48)],
            [85, link('Search', 'search', { fields: ['item'] })], [85, link('Filters', 'filters')],
            [65, link('Clear', 'clear')], [75, link('Refresh', 'browse')]]));
        const mode = query.side === 'workshop' ? 'Workshops'
            : query.tradeType === 'all' ? globalMarket() ? 'Global market' : 'All offers' : typeLabel();
        view.line([mode, query.town || 'All towns', query.category !== 'Any' && query.category,
            query.grade !== 'Any' && query.grade + ' grade', query.search && 'Name: ' + query.search].filter(Boolean).join('  |  '));
    }

    // Measure real escaped HTML, including the footer. A clipped page resumes
    // at its first unseen entry, even with large prices or long merchant names.
    function results(head, rows, render, next, total) {
        if (!rows.length) view.line('No matching offers.');
        const history = query.history;
        const current = query.selfId ? query.cursor : query.offset;
        const jump = (position, trail) => ({ [query.selfId ? 'cursor' : 'offset']: position, history: trail });
        for (let n = Math.min(PAGE, rows.length); n >= 0; n--) {
            if (view.tryBlock(() => {
                const body = n ? table(head, rows.slice(0, n).map(render)) : '';
                const after = query.selfId ? rows[n]?.cursor || next : query.offset + n < total ? query.offset + n : null;
                const caption = query.selfId ? 'Page ' + (history.length + 1) :
                    (n ? (query.offset + 1) + '-' + (query.offset + n) + ' of ' : '') + total + ' items';
                return body + '<br>' + columns([
                    [100, history.length ? browse('First', jump(query.selfId ? null : 0, [])) : ''],
                    [120, history.length ? browse('Previous', jump(history.at(-1), history.slice(0, -1))) : ''],
                    [230, caption],
                    [120, after != null && n ? browse('Next', jump(after, [...history, current])) : '']
                ]);
            })) return;
        }
    }

    function items() {
        search();
        const groups = service.catalogue(session, query);
        if (!groups) return view.line('The market board is not ready.');
        const term = query.search.toLowerCase(), craft = query.side === 'workshop';
        const matches = groups.filter(row => (!term || nameOf(row).toLowerCase().includes(term))
            && (query.category === 'Any' || category(row.selfId) === query.category)
            && (query.grade === 'Any' || grade(row.selfId) === query.grade));
        if (query.offset >= matches.length && query.offset) query = { ...query, offset: 0, history: [] };
        const head = [[260, 'Item'], [140, craft ? 'Fee from' : query.side === BUY ? 'Top bid' : 'Price from'],
            [100, craft ? 'Grade' : query.side === BUY ? 'Wanted' : 'Units'], [85, craft ? 'Crafters' : 'Offers']];
        results(head, matches.slice(query.offset, query.offset + PAGE), row => [
            browse(text(nameOf(row), 'Unknown item', 38), { selfId: row.selfId, enchant: row.enchant,
                cursor: null, catalogueHistory: query.history, history: [] }),
            amount(row.price), craft ? grade(row.selfId) : amount(row.count), amount(row.offers)
        ], null, matches.length);
    }

    function offers() {
        const craft = query.side === 'workshop', sell = query.side === BUY;
        view.title(text(nameOf(query), 'Unknown item', 120));
        view.block(columns([[180, browse('Back to items', { ...catalogue, history: query.catalogueHistory || [] })],
            [250, esc(query.town || 'All towns')], [160, link('Refresh', 'browse')]]));
        const page = service.entries(session, { ...query, kind: craft ? 'workshop' : undefined, limit: PAGE, byPrice: true });
        if (!page.available) return view.line('The market board is not ready.');
        const head = [[154, craft ? 'Crafter' : sell ? 'Buyer' : 'Seller'], [131, 'Town'], [104, craft ? 'Fee' : 'Price each'],
            [90, craft ? 'Map' : 'Units'], [104, 'Action']];
        results(head, page.entries, entry => {
            const request = requestOf(entry);
            const town = text(entry.town, 'Location', 20);
            const location = entry.exchange ? esc(entry.town ? town : 'Global') : craft ? esc(town) : runLink(town, 'board locate ' + request);
            return [esc(text(entry.ownerName, 'Merchant', 21)), location, amount(entry.price),
                craft ? runLink('Locate', 'board locate ' + request) : amount(entry.count),
                runLink(craft ? 'Craft' : entry.conditional ? 'Meet' : sell ? 'Sell' : 'Buy', 'board answer ' + request)];
        }, page.next);
    }

    function list(message = '') {
        if (!view.current()) return;
        session.playerBoardOrders = undefined;
        if (session.playerBoardPreparation?.exchange) session.playerBoardPreparation = undefined;
        navigation();
        if (message) view.line(message);
        const pending = meeting(session);
        if (pending) view.block(esc(pending.phase) + ' - ' + runLink('Cancel trade', 'board cancel'));
        if (session.playerBoardWaypoint) view.block('Tracking ' + esc(session.playerBoardWaypoint.name) + ' - ' + runLink('Stop tracking', 'board untrack'));
        if (query.selfId) offers();
        else items();
        session.nativeCommunityMarket = { actor: session.actor, query };
        view.send();
    }

    function numberField(request) {
        const label = request.label === 'Set price' ? 'Unit price in Adena' : 'Quantity';
        view.form([['value', label, 140, 16]], [[request.label, request]]);
    }

    // Reuse the same confirmation, quantity and order models as the native
    // window. The client receives short action references only.
    function present(model) {
        if (!view.current()) return;
        view.title(model.title);
        if (model.itemName) view.line(model.itemName);
        if (model.message) view.line(model.message);
        if (model.details?.length) view.block(Html.keyValueRows(model.details.map(([k, v]) => [k, esc(v)]),
            { width: 590, labelWidth: 180 }));
        const orders = session.playerBoardOrders;
        if (orders?.side && !orders.draft) {
            view.form([['order', 'Item name', 250, 48]], [['Search', action('execute', { command: 'board search', fields: ['order'] })]]);
        }
        if (model.rows?.length) {
            const materials = !model.rows[0].select;
            const rows = model.rows.map(row => {
                const name = esc(text(row.name, 'Unknown item', 55));
                return materials ? [name, esc(row.quantity)] : [runLink(text(row.name, 'Unknown item', 38), row.select.command),
                    esc(row.mode), esc(row.quantity), esc(row.price)];
            });
            view.block(table(materials ? [[425, 'Required material'], [150, 'Units']]
                : [[255, 'Item'], [110, 'Type'], [90, 'Units'], [130, 'Price']], rows));
        }
        const links = [];
        for (const entry of model.actions || []) {
            if (entry.role === 'quantity') {
                numberField(action('execute', { command: entry.command, label: entry.label, fields: ['value'] }));
            } else links.push(entry.command.startsWith('board list ') ? link(entry.label, 'browse') : runLink(entry.label, entry.command));
        }
        if (links.length) view.block(columns(links.map(html => [Math.floor(590 / links.length), html])));
        view.send();
    }

    async function run(request, input, handle) {
        if (request.op === 'execute') {
            if (session.playerBoardAgreePending || session.playerBoardCraftPending || session.playerBoardOrderPending) {
                view.line('A trade is already in progress.');
                view.link('Refresh', action('browse'));
                return view.send();
            }
            if (request.fields?.[0] === 'value' && (!/^[1-9]\d{0,15}$/.test(input) || !Number.isSafeInteger(Number(input)))) {
                view.line('Enter a positive whole number.');
                numberField(request);
                view.link('Back to market', action('browse'));
                return view.send();
            }
            const parts = request.command.split(' ');
            if (request.fields) parts.push(input);
            return handle(parts);
        }
        if (request.op === 'filters') return filters();
        if (request.op === 'apply') {
            const [cat, rank, source, ...rest] = input.split(' '), town = rest.join(' ');
            if (!categories.includes(cat) || !grades.includes(rank) || !request.sources.includes(source)
                || !request.available.includes(town)) return filters('Choose a value from each list.');
            query = { ...query, ...reset, category: cat, grade: rank, tradeType: types[source], town: town === 'All towns' ? null : town };
        } else if (request.op === 'search') {
            if (input.length > 48 || /[<>]/.test(input)) return list('Enter up to 48 characters of the item name.');
            query = { ...query, ...reset, search: input };
        } else if (request.op === 'clear') query = { ...initial(), side: query.side, town: null };
        else if (request.query) query = request.query;
        return list();
    }
    return { run, present, list, close: view.close, current: view.current };
}

module.exports = { create };
