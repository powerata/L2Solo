'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
invoke('GameServer/DataCache').init();
const { BoardIndex, SELL, BUY } = require('../src/GameServer/AfkTrade/BoardIndex');
const Window = require('../src/GameServer/AfkTrade/PlayerBoardWindow');
const Board = require('../src/GameServer/World/Generics/CommunityBoard');
const index = new BoardIndex();
const session = { actor: { fetchId: () => 55, fetchClanId: () => 0 }, nativeCommunityRevision: 9998,
    dataSendToMe(packet) { packets.push(packet); } };
const packets = [];
let resolved = 0;
const afk = { boardIndex: () => index, isBoardReady: () => true,
    itemName: id => id === 1 ? 'Short Sword' : id === 2 ? 'Long Sword' : 'Blade <A> & B ' + id,
    offerOf(line) { resolved++; return { sourceName: 'Owner ' + line.ownerId, itemName: this.itemName(line.selfId) }; } };
const workshops = { boardRecords: () => [2, 3].map(id => ({
    id, kind: 'workshop', ownerId: id, ownerName: 'Smith' + id, town: 'Giran', entries: [{ recipeId: 5 }], revision: 1
})), lookup: id => ({ price: id === 2 ? 30 : 20, recipe: { productId: 1, materials: [{ selfId: 2, amount: 2 }] },
    state: { simulation: { revision: 1 }, name: 'Smith' + id, loc: { locX: 0, locY: 0, locZ: 0 } } }) };
const service = require('../src/GameServer/AfkTrade/PlayerBoardService').create({
    afk: () => afk, globalMarket: () => true, workshops: () => workshops,
    life: () => ({ cachedState: () => null }), meetings: () => ({ playerOfferAllowed: () => true })
});
const market = Window.create({ service: () => service, afk: () => afk, townOf: () => 'Giran', workshops: () => workshops });
function put(id, selfId, price, extra = {}) {
    index.put({ id, ownerId: 100 + id, revision: 2, storeType: SELL, town: 'Giran', kind: 'shop',
        lines: [{ lineId: id, selfId, count: 2, price, enchant: extra.enchant || 0 }], ...extra });
}
function html() {
    assert.deepEqual(packets.slice(-3).map(p => [...p.slice(0, 2)]), [[110, 1], [110, 1], [110, 1]]);
    const body = packets.at(-3).toString('utf16le', 2).split('\0')[8].split('\x08')[1];
    assert(body.length < 3800);
    assert.doesNotMatch(body, /too large|undefined|NaN|\[object Object\]|bypass (?:-h|board)|<button/i);
    return body;
}
function find(label) {
    const result = [...html().matchAll(/<a action="bypass (community \d+ \d+)(?: [^"]*)?">([^<]+)<\/a>/g)].find(m => m[2] === label);
    assert(result, label + ' missing from ' + html());
    return result[1].split(' ');
}
const click = (label, input = '') => Board.handle(session, [...find(label), ...(input ? input.split(' ') : [])]);
const visibleIds = () => session.nativeCommunityWindow.actions.filter(a => a.query?.selfId && a.op === 'browse')
    .map(a => a.query.selfId);

async function main() {
    for (let id = 1; id <= 10000; id++) put(id, 1 + Math.floor((id - 1) / 100), 500 + id);
    put(10001, 1, 200, { enchant: 3 });
    put(10002, 1, 1, { ownerId: 55 });
    put(10003, 1, 2, { custodyPolicy: 1, town: 'Orc Village' });
    put(10004, 1, 80, { storeType: BUY });
    put(10005, 1, 90, { storeType: BUY });
    Board.open(session);
    await click('Market Board');
    const first = html(), ids = visibleIds();
    assert(ids.length >= 8 && ids.length <= 10);
    assert.match(first, /Short Sword<\/a>.*?>501<.*?>200<.*?>100</);
    assert.match(first, /\+3 Short Sword/);
    assert.match(first, /of 101 items/);
    assert.equal(resolved, 0, 'summary must not materialize 10,000 individual offers');
    await click('Next');
    const second = visibleIds();
    assert(!ids.includes(second[0]));
    await click('Blade &lt;A&gt; &amp; B ' + second[0]);
    await click('Back to items');
    assert.deepEqual(visibleIds(), second);
    await click('Previous');
    assert.deepEqual(visibleIds(), ids);
    const catalogue = [...ids];
    while (html().includes('>Next</a>')) {
        await click('Next');
        catalogue.push(...visibleIds());
        assert(catalogue.length <= 101);
    }
    assert.deepEqual(catalogue, [1, ...Array.from({ length: 100 }, (_, i) => i + 1)]);
    await click('Search', 'short sword');
    assert.match(html(), /of 2 items/);
    await click('Short Sword');
    const seen = [];
    do {
        seen.push(...session.nativeCommunityWindow.actions.filter(a => a.command?.startsWith('board answer shop '))
            .map(a => Number(a.command.split(' ')[3])));
        if (!html().includes('>Next</a>')) break;
        await click('Next');
    } while (seen.length <= 100);
    assert.deepEqual(seen, Array.from({ length: 100 }, (_, i) => i + 1));
    await click('First');
    await click('Back to items');
    await click('+3 Short Sword');
    assert.match(html(), /Owner 10101/);
    assert.doesNotMatch(html(), />501</);
    await click('Back to items');
    await click('Filters');
    assert.match(html(), /\$category \$grade \$source \$town/);
    await click('Apply filters', 'Weapons NG Global NotATown');
    assert.match(html(), /Choose a value/);
    await click('Apply filters', 'Weapons NG Meetings Orc Village');
    assert.match(html(), /Orc Village.*Name: short sword.*of 1 items/);
    await click('Short Sword');
    assert.match(html(), />Meet<\/a>/);
    await click('Back to items');
    await click('Clear');
    await click('Sell items');
    assert.match(html(), /Top bid.*Short Sword.*?>90<.*?>4<.*?>2</);
    await click('Short Sword');
    assert.match(html(), /Owner 10105.*Owner 10104/);
    await click('Craft');
    assert.match(html(), /Fee from.*Short Sword.*?>20</);
    await click('Short Sword');
    assert.match(html(), /Smith3.*Smith2/);
    Object.assign(session.actor, { fetchLocX: () => 0, fetchLocY: () => 0, fetchLocZ: () => 0 });
    await click('Craft');
    assert.match(html(), /Confirm craft.*Required material.*Long Sword/);
    await click('Back to market');
    await click('Buy items');
    await click('Short Sword');
    let release;
    service.answer = () => new Promise(resolve => { release = resolve; });
    const pending = click('Buy');
    Board.open(session);
    const count = packets.length;
    release({ ok: false, reason: 'record_changed' });
    await pending;
    assert.equal(packets.length, count);
    market.meetingResult(session, { state: 'completed', id: 1 });
    assert.equal(packets.length, count, 'a completed meeting must not reopen Chat');
    assert(packets.every(p => p[0] === 0x6e && p[1] === 1), 'no NPC or close packet while browsing');
    console.log('PASS Community market grouping, filters, navigation, workshops and stale replies');
}
const original = Window.open;
Window.open = market.open;
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { Window.open = original; });
