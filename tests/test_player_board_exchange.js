'use strict';
const assert = require('node:assert/strict');
process.env.BOT_GLOBAL_MARKET = 'true';
const { createWorld, Database } = require('./helpers/c4QuestHarness');
const Board = require('../src/GameServer/AfkTrade/PlayerBoardWindow');
const Community = require('../src/GameServer/World/Generics/CommunityBoard');
const Service = require('../src/GameServer/AfkTrade/PlayerBoardService');
const Native = require('../src/GameServer/AfkTrade/NativeBoard');
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const World = invoke('GameServer/World/World');
const Actor = invoke('GameServer/Actor/Actor');
const Afk = invoke('GameServer/AfkTrade/AfkTradeService');
const Data = invoke('GameServer/DataCache');
const seller = 735001, buyer = 735002, coal = 1870;
const giran = { locX: 83396, locY: 147904, locZ: -3400 }, dion = { locX: 15631, locY: 142885, locZ: -2704 };

async function login(id, point, native = false) {
    const [row] = await Database.execute(['SELECT * FROM characters WHERE id=?', [id]]);
    const session = { accountId: row.username, packets: [], socket: { write() {} },
        fetchAccountId() { return this.accountId; }, dataSendToMe(packet) { this.packets.push(packet); },
        dataSendToOthers() {}, dataSendToMeAndOthers() {} };
    const template = Data.classTemplates.find(r => r.classId === 0);
    session.actor = new Actor(session, { ...row, ...utils.crushOb(template), ...point,
        items: await Database.fetchItems(id), paperdoll: utils.tupleAlloc(16, {}) });
    session.actor.setIsOnline(true);
    World.insertUser(session);
    Board.open(session);
    if (native) await Native.handle(session, ['native-board', 'open', '2']);
    return session;
}

function click(session, prefix, input) {
    const model = session.nativeBoardModel;
    const action = [...model.actions, ...model.rows.flatMap(row => [row.select, row.primary])]
        .find(a => a?.command === prefix || a?.command?.startsWith(prefix + ' '));
    assert(action, JSON.stringify({ prefix, model }));
    const extra = input === undefined ? [] : [String(input)];
    if (!session.nativeBoardVersion) {
        const html = session.packets.filter(packet => packet[0] === 0x0f).at(-1).subarray(5).toString('utf16le');
        assert(html.includes('bypass -h ' + action.command), html);
        return Board.handle(session, [...action.command.split(' '), ...extra]);
    }
    const index = session.nativeBoardActions.findIndex(a => a.command === action.command);
    assert(index >= 0);
    return Native.handle(session, ['native-board', 'run', String(session.nativeBoardEpoch),
        String(session.nativeBoardRevision), String(index + 1), ...extra]);
}

async function post(session, side, count, price) {
    await click(session, 'board orders');
    await click(session, 'board orders ' + side);
    if (side === 'buy') await Native.handle(session, ['native-board', 'search', String(session.nativeBoardEpoch),
        String(session.nativeBoardRevision), 'Coal']);
    const row = session.nativeBoardModel.rows.find(r => r.itemId === coal);
    assert(row, JSON.stringify(session.nativeBoardModel));
    await click(session, row.select.command);
    await click(session, 'board orders value', count);
    await click(session, 'board orders value', price);
    const confirm = session.nativeBoardModel.actions.find(a => a.command.startsWith('board orders post'));
    await click(session, confirm.command);
    assert.equal(session.nativeBoardModel.message, 'Order posted.');
    await Board.handle(session, confirm.command.split(' '));
    assert.equal(Afk.ownerRecords(session.actor.fetchId()).length, 1, 'no second debit on duplicate confirmation');
}

async function cancel(session) {
    await click(session, 'board orders');
    await click(session, 'board orders review');
    await click(session, 'board orders withdraw');
    assert.match(session.nativeBoardModel.message, /Order cancelled/);
}

// Follow only links the stock C4 client actually received in ShowBoard.
function communityPage(session) {
    const packet = session.packets.filter(p => p[0] === 0x6e).at(-3);
    const html = packet.toString('utf16le', 2).split('\0')[8].split('\x08')[1];
    assert(html.length < 3800 && !/too large|bypass board|undefined/.test(html));
    return html;
}

function communityAction(session, label, input) {
    const html = communityPage(session);
    const match = [...html.matchAll(/<a action="bypass (community \d+ \d+)(?: [^"]*)?">([^<]+)<\/a>/g)].find(m => m[2] === label);
    assert(match, label + ' missing from ' + html);
    return [...match[1].split(' '), ...(input == null ? [] : [String(input)])];
}

async function communityExchange(s, b, fixture) {
    const seller = s.actor.fetchId(), buyer = b.actor.fetchId();
    const click = (player, label, value) => Community.handle(player, communityAction(player, label, value));
    Community.open(s);
    await click(s, 'Market Board');
    await click(s, 'My orders');
    await click(s, 'Sell from bag');
    await click(s, 'Search', 'Coal');
    await click(s, 'Coal');
    await click(s, 'Set quantity', 3);
    await click(s, 'Set price', '0');
    assert.match(communityPage(s), /positive whole number.*Unit price in Adena/);
    await click(s, 'Set price', 100);
    await click(s, 'Post order');
    assert.match(communityPage(s), /Order posted/);
    Community.open(b);
    await click(b, 'Market');
    await click(b, 'Coal');
    await click(b, 'Buy');
    const old = communityAction(b, 'Buy now');
    await click(b, 'Set quantity', 2);
    assert.match(communityPage(b), /2 of 3.*200 a/);
    await Community.handle(b, old);
    assert.equal(await fixture.amount(buyer, 57), 10000);
    const fill = communityAction(b, 'Buy now');
    await Community.handle(b, fill);
    await Community.handle(b, fill);
    assert.match(communityPage(b), /Bought 2 units for 200 Adena/);
    assert.equal(await fixture.amount(buyer, 57), 9800);
    assert.equal(await fixture.amount(buyer, coal), 2);
    await click(s, 'Back to market');
    await click(s, 'My orders');
    await click(s, 'Coal');
    await click(s, 'Cancel order');
    assert.match(communityPage(s), /Order cancelled/);
    assert.equal(await fixture.amount(seller, coal), 23);
    await click(b, 'My orders');
    await click(b, 'Place buy order');
    await click(b, 'Search', 'Coal');
    await click(b, 'Coal');
    await click(b, 'Set quantity', 1);
    await click(b, 'Set price', 100);
    await click(b, 'Post order');
    await click(s, 'Back to market');
    await click(s, 'Sell items');
    await click(s, 'Coal');
    await click(s, 'Sell');
    assert.match(communityPage(s), /You receive.*95 a/);
    await click(s, 'Sell now');
    assert.match(communityPage(s), /Received 95 Adena/);
    assert.equal(await fixture.amount(seller, 57), 10285);
    assert.equal(await fixture.amount(buyer, coal), 3);

    // A bot's multi-line shop is usable directly through the C4 board with no world actor.
    const bot = 735005;
    await require('./helpers/nativeMarketFixture').character(Database, bot, 'VillageMiner', 'bot_village', giran);
    const stock = await Database.setItem(bot, { selfId: coal, name: 'Coal', amount: 2, stackable: true });
    await Afk.publishBot(bot, { storeType: Afk.SELL, title: 'Coal', town: 'Giran', ...giran,
        lines: [{ selfId: coal, objectId: stock.insertId, count: 2, price: 100, stackable: true }] });
    assert.equal(Afk.findOwnerProjection(bot), null);
    assert.equal(Afk.refreshVisibility(s), 0);
    Community.open(b);
    await click(b, 'Market');
    await click(b, 'Back to items');
    await click(b, 'Coal');
    await click(b, 'Buy');
    await click(b, 'Buy now');
    assert.match(communityPage(b), /Bought 1 unit.*100 Adena/);
    assert.equal(await fixture.amount(buyer, coal), 4);
    assert.equal(await fixture.amount(bot, 57), 95);
    assert.equal(Afk.findOwnerShop(bot).lines[0].count, 1);
    assert.equal(Afk.refreshVisibility(s), 0);
}

(async () => {
    const fixture = await createWorld([{ id: seller, name: 'CoalMiner' }, { id: buyer, name: 'CoalSmith' },
        { id: 735003, name: 'BoardMiner' }, { id: 735004, name: 'BoardSmith' }], 'player-exchange');
    Config.globalMarket = true;
    Config.marketFeePercent = 5;
    try {
        World.user = { sessions: [], revision: 0 };
        for (const id of [seller, buyer, 735003, 735004]) {
            const username = 'exchange_' + id;
            await Database.createAccount(username, 'test');
            await Database.execute(['UPDATE characters SET username=? WHERE id=?', [username, id]]);
            await Database.setItem(id, { selfId: 57, name: 'Adena', amount: 10000 });
        }
        await Database.setItem(seller, { selfId: coal, name: 'Coal', amount: 25 });
        await Database.setItem(seller, { selfId: 5789, name: 'Beginner shots', amount: 10 });
        await Life.init();
        await Afk.init();
        let s = await login(seller, giran);
        assert.equal(Service.exchange.selection(s.actor, Afk.BUY, 57), null);
        assert.equal(Service.exchange.selection(s.actor, Afk.BUY, 5789), null);
        assert.equal(Service.exchange.selection(s.actor, Afk.BUY, 748), null, 'temporary quest gear');
        assert.equal(Service.exchange.choices(s.actor, Afk.SELL, '').length, 1);
        const held = s.actor.backpack.fetchItemFromSelfId(coal);
        held.model.clanOwnerId = 12;
        assert.equal(Service.exchange.selection(s.actor, Afk.SELL, held.fetchId()), null, 'clan loan');
        held.model.clanOwnerId = 0;
        held.setEquipped(true);
        assert.equal(Service.exchange.selection(s.actor, Afk.SELL, held.fetchId()), null, 'worn gear');
        held.setEquipped(false);
        const rejected = await Service.exchange.post(s, { side: Afk.BUY, selfId: coal, count: 100, price: 101, enchant: 0 });
        assert.equal(rejected.reason, 'insufficient_funds');
        assert.deepEqual(Afk.ownerRecords(seller), []);
        await post(s, 'sell', 10, 100);
        assert.equal(await fixture.amount(seller, coal), 15);
        assert.equal(s.actor.backpack.fetchItemFromSelfId(coal).fetchAmount(), 15);
        assert.equal(s.actor.fetchPrivateStoreType(), 0);
        const [ask] = Service.exchange.orders(s.actor);
        assert.equal(ask.town, 'Giran');
        assert.equal(ask.custodyPolicy, 0);
        assert.deepEqual(Service.itemIds(s, { side: Afk.SELL }), [], 'search excludes own offers');
        World.removeUser(s);
        assert.equal((await Service.exchange.withdraw(s, ask.recordId, ask.revision)).reason, 'market_busy', 'retired session');
        Afk._resetForTests();
        await Database.close();
        Database.init();
        await Afk.init();
        const b = await login(buyer, dion, true);
        assert.equal(b.playerBoardView.town, null);
        assert.equal(b.nativeBoardModel.rows[0].mode, 'Global market');
        assert.equal((await Service.exchange.withdraw(b, ask.recordId, ask.revision)).ok, false);
        await click(b, 'board answer sell_ad');
        const stale = b.nativeBoardModel.actions.find(a => a.command.startsWith('board fill'));
        await click(b, 'board quantity', 4);
        await Board.handle(b, stale.command.split(' '));
        assert.match(b.nativeBoardModel.message, /offer has changed/);
        assert.equal(await fixture.amount(buyer, 57), 10000);
        await click(b, 'board answer sell_ad');
        b.actor.setMaxLoad(1);
        await click(b, 'board fill');
        assert.match(b.nativeBoardModel.message, /weight limit/);
        assert.equal(await fixture.amount(buyer, 57), 10000);
        b.actor.setMaxLoad(1000000);
        await click(b, 'board answer sell_ad');
        const reserved = invoke('GameServer/Inventory/PickupCapacity').reserve(b.actor, 1, 79, {});
        assert(!reserved.reason, reserved.reason);
        await click(b, 'board fill');
        assert.match(b.nativeBoardModel.message, /room in your bag/);
        reserved.release();
        assert.equal(await fixture.amount(buyer, 57), 10000);
        await click(b, 'board answer sell_ad');
        await click(b, 'board quantity', 4);
        const fill = b.nativeBoardModel.actions.find(a => a.command.startsWith('board fill'));
        await click(b, 'board fill');
        assert.match(b.nativeBoardModel.message, /Bought 4/);
        await Board.handle(b, fill.command.split(' '));
        assert.equal(await fixture.amount(buyer, 57), 9600);
        assert.equal(b.actor.backpack.fetchItemFromSelfId(coal).fetchAmount(), 4);
        assert.equal(await fixture.amount(seller, 57), 10380, 'seller is offline and pays the fee');
        s = await login(seller, giran);
        assert.equal(s.actor.backpack.fetchTotalAdena(), 10380);
        assert.equal((await Service.exchange.withdraw(s, ask.recordId, ask.revision)).ok, false, 'old size cannot be cancelled');
        await cancel(s);
        assert.equal(await fixture.amount(seller, coal), 21, 'only unsold units are returned');
        Board.open(b);
        assert.equal(b.nativeBoardModel.rows.length, 0);
        await post(b, 'buy', 5, 200);
        assert.equal(await fixture.amount(buyer, 57), 8600);
        assert.equal(Afk.ownerRecords(buyer)[0].escrowAdena, 1000);
        Board.show(s, { side: Afk.BUY });
        await click(s, 'board answer buy_ad');
        await click(s, 'board quantity', 2);
        assert(s.nativeBoardModel.details.some(([label, value]) => label === 'You receive' && value === '380 a'));
        s.actor.setLocXYZ({ locX: 0, locY: 0, locZ: 0 });
        await click(s, 'board fill');
        assert.match(s.nativeBoardModel.message, /Visit any town/);
        assert.equal(await fixture.amount(seller, coal), 21);
        s.actor.setLocXYZ(giran);
        await click(s, 'board answer buy_ad');
        await click(s, 'board quantity', 2);
        await click(s, 'board fill');
        assert.match(s.nativeBoardModel.message, /Received 380 Adena/);
        assert.equal(await fixture.amount(seller, coal), 19);
        assert.equal(s.actor.backpack.fetchTotalAdena(), 10760);
        assert.equal(b.actor.backpack.fetchItemFromSelfId(coal).fetchAmount(), 6);
        assert.equal(Afk.ownerRecords(buyer)[0].escrowAdena, 600);
        Board.open(b);
        await cancel(b);
        assert.equal(await fixture.amount(buyer, 57), 9200);
        assert.equal(b.actor.backpack.fetchTotalAdena(), 9200);
        assert.deepEqual(Afk.ownerRecords(buyer), []);
        // The global book also contains AFK shops, whose items are backed.
        // A live private store retains its own physical packet path.
        const inventoryId = s.actor.backpack.fetchItemFromSelfId(coal).fetchId();
        assert(await Afk.begin(s, Afk.SELL));
        assert(await invoke('GameServer/PrivateStore').publishSell(s, false, [{ objectId: inventoryId, count: 2, price: 40 }]));
        assert(Afk.findOwnerProjection(seller)?.actor, 'a player AFK shop remains visible in global mode');
        Board.open(b);
        await click(b, 'board answer shop');
        await click(b, 'board fill');
        assert.equal(await fixture.amount(buyer, coal), 7);
        assert.equal(await fixture.amount(seller, 57), 10798);
        await click(b, 'board answer shop');
        await Afk.stop(s);
        await click(b, 'board fill');
        assert.match(b.nativeBoardModel.message, /offer has changed/);
        assert.equal(await fixture.amount(buyer, coal), 7);
        assert.equal(await fixture.amount(seller, coal), 18);
        Board.open(s);
        await post(s, 'sell', 2, 100);
        await post(b, 'buy', 3, 90);
        assert.equal(await fixture.amount(seller, coal), 16);
        assert.equal(await fixture.amount(buyer, 57), 8890);
        World.removeUser(s);
        World.removeUser(b);
        Config.globalMarket = false;
        await Afk.init();
        const old = await login(seller, giran);
        assert.equal(old.playerBoardView.town, 'Giran');
        await click(old, 'board orders');
        assert(!old.nativeBoardModel.actions.some(a => /orders (sell|buy)$/.test(a.command)));
        await Board.handle(old, ['board', 'orders', 'sell']);
        assert.equal(old.nativeBoardModel.title, 'My orders', 'cannot publish after rollback');
        Board.open(old);
        await cancel(old);
        assert.equal(await fixture.amount(seller, coal), 18);
        await cancel(await login(buyer, dion, true));
        assert.equal(await fixture.amount(buyer, 57), 9160);
        Board.open(old);
        assert(!old.nativeBoardModel.actions.some(a => a.command === 'board orders'));
        Config.globalMarket = true;
        await Database.setItem(735003, { selfId: coal, name: 'Coal', amount: 25 });
        await communityExchange(await login(735003, giran), await login(735004, dion), fixture);
        console.log('PASS Alt+B global exchange: HTML and native orders, reserve, restart, offline partial fills, cancellation and town checks');
    } finally { Afk._resetForTests(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
