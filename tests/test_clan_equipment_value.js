'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const isolated = require('./helpers/isolatedSocialDatabase')('clan-equipment-value');
require('../src/Global');
isolated.assertConfigured(options.default);
invoke('GameServer/DataCache').init();
const Value = invoke('GameServer/Clan/ClanEquipmentValue');
const Policy = invoke('GameServer/Clan/ClanEquipmentPolicy');
const Equipment = invoke('GameServer/Clan/ClanEquipmentService');
const Strategy = invoke('GameServer/Clan/ClanStrategyPolicy');
const Gear = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');

const member = (id, extra = {}) => ({ characterId: id, level: 78, classId: 4, phase: 'cold',
    stats: {}, inventory: { 6364: { selfId: 6364, equipped: true, amount: 1, enchant: 0, slot: 7 } }, ...extra });
const bot = member(1), hot = member(2, { phase: 'hot' });
const player = member(3, { isPlayer: true, phase: 'player', name: 'Member' });
const clan = { id: 12, leaderId: 1, level: 4, members: [bot, hot, player], state: { mode: 'autonomous' } };
const blade = { selfId: 6364, slot: 7 };
const health = { selfId: 6582, slot: 7 };
const plan = { grade: 's', target: health, status: 'active', strategy: 'market', market: { price: 50000 } };
const value = (who, item, options) => Value.evaluate(clan, who, item, options);
const equipped = value(bot, blade);
assert.equal(equipped.gain, 0);
assert(value(bot, { ...blade, enchant: 6 }).gain > 0, 'enchantment changes actual combat power');
for (const selfId of [6581, 6582, 6583]) {
    assert(value(bot, { ...blade, selfId }).gain > 0, 'Haste, Health and Focus are visible on the same blade');
}
assert(value(bot, health).score > value(bot, blade).score);
assert(value(bot, health, { plan }).score > value(bot, health,
    { plan: { ...plan, market: { price: 40000000 }, expectedEffort: 2000 } }).score);
assert.equal(value(player, health).score, value(bot, health).score, 'the same gear and history have the same value');
assert.equal(value(hot, health).score, value(bot, health).score);
const mage = level => member(level, { level, classId: 12, inventory: {
    7724: { selfId: 7724, equipped: true, amount: 1, enchant: 0, slot: 7 }
} });
const sword = { selfId: 5643, slot: 7 };
const worn = [{ id: 101, ...sword, equipped: true, amount: 1, enchant: 0 }];
const caster = { ...mage(78), id: 78, inventory: { 5643: worn[0] } };
const slower = { id: 102, selfId: 346, amount: 1, enchant: 0 };
assert.equal(value(caster, slower).score, 0, 'extra M.Atk does not pay for losing Acumen');
assert.equal(Policy.selectTargetMember([caster], new Map([[caster.id, { ...plan, target: { ...slower, slot: 7 } }]])),
    null, 'do not buy a weaker replacement just because it is the only plan');
assert.equal(invoke('GameServer/Clan/ClanWarehouseEquipmentService').rank(clan, [{ member: caster, rows: worn }], slower).length,
    0, 'the sole candidate may still be worse off after an exchange');
assert.equal(invoke('GameServer/Clan/ClanWarehouseEquipmentPolicy').plan(caster, worn, slower), null,
    'a previously offered item cannot weaken the current kit at claim time');
assert(value(mage(75), sword).score > value(mage(61), sword).score, 'the same gain has more impact at higher level');
const proven = { confidence: 0.8, pvp: 0.85, farm: 0.9, activity: 0.8 };
assert(value(mage(61), sword, { profile: proven, outlook: 'domination' }).score >
    value(mage(75), sword, { outlook: 'domination' }).score, 'effective lower-level members can win the same upgrade');
const activity = { activity: 1, reliability: 1, support: 1, pvp: 1, farm: 0.1, confidence: 1 };
assert(value(player, health, { profile: activity, outlook: 'domination' }).score >
    value(player, health, { profile: activity, outlook: 'progress' }).score);
assert.equal(value(bot, health, { profile: { ...activity, confidence: 0 } }).score, value(bot, health).score);
const armor = { selfId: 347, slot: 10 };
const shield = invoke('GameServer/DataCache').items.find(item => Number(item.etc?.slot) === 8 && item.stats?.pDef > 0);
assert(value(bot, shield).gain > 0, 'shield defence includes the chance to block');
assert(value(bot, armor, { profile: { ...activity, weaknesses: ['farm_deaths'] } }).score >
    value(bot, armor, { profile: activity }).score, 'recurring losses increase the value of protection');

// An independently useful 50% upgrade must beat a 1% improvement for a
// highly active beneficiary whose other slots are empty.
const weapon = pAtk => ({ slot: 7, stats: { pAtk }, etc: { slot: 7, rank: 's' } });
const current = member(4, { stats: { equipment: [weapon(100)] } });
assert(value(current, weapon(101), { profile: activity, cheap: true }).score
    < value(current, weapon(150), { cheap: true }).score);

const full = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12].map(slot => ({ slot, rank: 's' }));
const many = Array.from({ length: 44 }, (_, i) => member(10 + i, { stats: { equipment: full } }));
const lateHuman = member(800, { isPlayer: true, phase: 'player', inventory: {} });
const lateBot = member(801, { phase: 'hot', inventory: {} });
const roster = { ...clan, members: [...many, lateHuman, lateBot] };
const shortlist = time => Equipment.planningMemberOrder(roster, null, false, time);
const before = shortlist(60000);
assert.equal(before.length, 6);
assert.deepEqual(before.slice(0, 2).map(m => m.characterId), [800, 801]);
assert(before[0].delegated && before[1].delegated, 'active members do not receive autonomous jobs');
assert.notEqual(before.at(-1).characterId, shortlist(120000).at(-1).characterId, 'explore beyond blocked finalists');

const plans = new Map([[1, plan], [2, plan], [3, plan]]);
const previous = { type: 'equipment', status: 'executing', target: { memberId: 1, recipientId: 3, itemId: 6582, slot: 7 } };
const stable = Policy.selectTargetMember(clan.members, plans, previous, { priorities: new Map([[1, 106], [2, 90], [3, 100]]) });
assert.equal(stable.member, player, 'retain the intended recipient through minor changes');
const change = Policy.selectTargetMember(clan.members, plans, previous, { priorities: new Map([[1, 80], [2, 150], [3, 100]]) });
assert.equal(change.member, hot);
const goal = Policy.buildGoal(clan, { member: bot, recipient: player, plan }, previous);
assert.equal(goal.target.recipientId, 3);
assert.equal(goal.target.memberId, 1);
assert.deepEqual(goal.assignedMemberIds, [1]);
const snap = Strategy.snapshot(clan, { plans, priorities: new Map([[1, 80], [2, 150], [3, 100]]) });
assert.deepEqual(snap.candidates.find(c => c.id === 'equip_roster').target.upgrades.map(u => u.memberId), [2, 3, 1]);

const original = Gear.planFor;
try {
    const wishes = [];
    Gear.planFor = (state, options) => {
        wishes.push(options.wishTargetId);
        assert.equal(options.maxMarketPrice, 1000, 'only the treasury funds a delegated purchase');
        assert.equal(state.adena, 0);
        assert(!state.inventory[57]);
        assert(state.inventory[6364].equipped);
        return plan;
    };
    const projection = { ...player, adena: 100000, gearRequest: { itemId: 6582, slot: 7 },
        inventory: { ...player.inventory, 57: { selfId: 57, amount: 100000 } } };
    const blocked = Equipment.planForMember(projection, [], [], { clanShare: 1000, throwOnError: true });
    assert.equal(blocked.status, 'blocked');
    assert.deepEqual(wishes, [6582, undefined], 'an unfunded request allows a regular plan');
    assert.equal(projection.inventory[57].amount, 100000);
} finally { Gear.planFor = original; }

async function courierPurchase() {
    const DB = invoke('Database');
    const Life = invoke('GameServer/Bot/Population/BotLifeState');
    const Goals = invoke('GameServer/Clan/ClanGoalService');
    const Warehouse = invoke('GameServer/Clan/ClanWarehouseEquipmentService');
    const Market = invoke('GameServer/Bot/Economy/ColdMarketService');
    const planning = require('../src/GameServer/Clan/ClanPlanningCoordinator');
    const courier = 4821101, customer = 4821102, clanId = 92;
    const seed = new (require('node:sqlite').DatabaseSync)(isolated.world);
    seed.exec(fs.readFileSync(path.resolve(__dirname, '../database/sql/sqlite.sql'), 'utf8'));
    seed.exec(`
        INSERT INTO accounts(username,password) VALUES ('bot_pop_courier','test-only'),('human','test-only');
        INSERT INTO clans(id,name,level,leaderId) VALUES (92,'Courier',3,4821101);
        INSERT INTO clan_simulation_clans(clanId,mode,stateJson,createdAt,updatedAt)
            VALUES (92,'autonomous','{"mode":"autonomous","warehouseRevision":0,"updatedAt":1}',0,0);
        INSERT INTO clan_warehouse_items(clanId,selfId,name,kind,amount,enchant,reservedAmount)
            VALUES (92,57,'Adena','Other.Currency',3000000,0,0);
        INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (4821101,'bot_pop_courier','Courier',1,0,40,500,250,0,0,0,0,75000,141000,-3400,92),
                   (4821102,'human','Customer',1,0,40,500,250,0,0,0,0,75000,141000,-3400,92),
                   (4821103,'bot_pop_courier','Helper',1,0,40,500,250,0,0,0,0,75000,141000,-3400,92);
        INSERT INTO bot_life_state(characterId,accountName,characterName,level,adena,activity,phase,currentRegion,locX,locY,locZ,
            inventorySummary,statsJson,updatedAt)
            VALUES (4821101,'bot_pop_courier','Courier',40,5000000,'hunting','cold','Ant fields',75000,141000,-3400,
            '{"57":{"selfId":57,"name":"Adena","amount":5000000},"6364":{"selfId":6364,"amount":1,"equipped":true,"slot":7}}',
            '{"classId":1,"money":[77000,0,15000,0]}',1);
        INSERT INTO bot_life_state(characterId,accountName,characterName,level,adena,activity,phase,currentRegion,locX,locY,locZ,
            inventorySummary,statsJson,updatedAt)
            SELECT 4821103,accountName,'Helper',level,adena,activity,phase,currentRegion,locX,locY,locZ,inventorySummary,statsJson,updatedAt
            FROM bot_life_state WHERE characterId=4821101;
        INSERT INTO items(selfId,name,amount,enchant,equipped,slot,characterId)
            VALUES (57,'Adena',5000000,0,0,0,4821101),(6364,'Weapon',1,0,1,7,4821101),(57,'Adena',65000,0,0,0,4821102),
                   (57,'Adena',5000000,0,0,0,4821103),(6364,'Weapon',1,0,1,7,4821103);
    `);
    seed.close();
    DB.init();
    planning.start();
    try {
        await DB.initClanHalls();
        await Life.init();
        const row = async (sql, params = []) => (await DB.execute([sql, params]))[0];
        const treasury = async () => (await row('SELECT amount FROM clan_warehouse_items WHERE clanId=92 AND selfId=57')).amount;
        const projection = await Goals.clanProjectionById(clanId);
        const human = projection.members.find(m => m.isPlayer);
        assert.equal(human.characterId, customer);
        const requested = Equipment.planForMember(human, [], [], { clanShare: 3000000 });
        assert.equal(requested.strategy, 'market');
        const alternative = Equipment.planForMember({ ...human, gearRequest: { itemId: 999999, slot: 7 } }, [], [],
            { clanShare: 3000000 });
        assert.equal(alternative.target.selfId, requested.target.selfId, 'an unreachable request allows a native NPC upgrade');
        const itemId = requested.target.selfId, slot = requested.target.slot;
        const Rules = invoke('GameServer/AfkTrade/BoardRules');
        const Afk = invoke('GameServer/AfkTrade/AfkTradeService');
        const Native = require('./helpers/nativeMarketFixture');
        const seller = 95245, ask = 54320, discount = 40000;
        let sale;
        if (Rules.globalMarket()) {
            await Afk.init();
            await Native.character(DB, seller, 'Seller', 'bot_producer_native');
            const name = requested.target.name || 'Blade';
            const stock = await DB.setItem(seller, { selfId: itemId, name, amount: 1, stackable: false });
            const { opened } = await Afk.openBotRecords(seller, 'sell_ad', [{
                storeType: Afk.SELL, town: 'Giran', title: 'Weapon', lines: [{
                    objectId: Number(stock.insertId), selfId: itemId, name, price: ask, enchant: 0, count: 1, stackable: false
                }]
            }]);
            [sale] = opened;
            assert.equal(sale.custodyPolicy, 0);
            assert.equal(Native.amount(await DB.fetchItems(seller), itemId), 0);
        }
        assert(await DB.requestClanGear(clanId, customer, itemId, slot));
        const result = await Equipment.resolveClan(projection, null, { spots: [] });
        assert(result.ok && result.goal, JSON.stringify([result.reason, result.code, result.selection?.plan?.reason]));
        assert.equal(result.goal.target.recipientId, customer);
        assert.equal(result.goal.target.memberId, courier);
        assert.equal(result.goal.target.itemId, itemId);
        assert.deepEqual(result.goal.assignedMemberIds, [courier]);
        const state = await Life.findByCharacterId(courier);
        assert.equal(state.stats.marketErrand?.selfId, itemId, result.assignment.purchase?.code);
        assert.equal(state.stats.equipmentPlan.clanGoal.goalKey, result.goal.goalKey);
        const price = result.selection.plan.market.price;
        assert.equal(await treasury(), 3000000 - price);
        assert.equal(state.stats.marketErrand.tag.clanPart, price, 'courier does not co-finance a delivery');
        const commission = () => row('SELECT * FROM clan_gear_commissions WHERE characterId=?', [courier]);
        assert.equal((await commission()).goalKey, result.goal.goalKey);
        assert.equal((await commission()).receivedId, null);
        const again = await Equipment.resolveClan(await Goals.clanProjectionById(clanId), result.goal, { spots: [] });
        assert.equal(again.reason, 'market_buyer_traveling');
        assert.equal(await treasury(), 3000000 - price);
        if (sale) {
            assert.equal(price, ask, 'the worker chooses the cheaper physical listing');
            await Afk.repriceBot(seller, sale.lines[0].id, discount, sale.revision);
        }
        const travel = state.stats.travel;
        const arrived = await Life.upsertState({ ...state, activity: 'shopping', currentRegion: travel.townName,
            loc: travel.to, stats: { ...state.stats, travel: null } }, 'clan_courier_arrival');
        const bought = await Market.tryPurchase(arrived, { type: 'market_errand', status: 'active' });
        assert(bought.purchased, bought.reason);
        const physical = await row('SELECT * FROM items WHERE characterId=? AND selfId=?', [courier, itemId]);
        assert.equal(physical.clanOwnerId, clanId);
        assert.equal((await commission()).receivedId, physical.id);
        const pending = await Equipment.planningForClan(await Goals.clanProjectionById(clanId), result.goal, { spots: [] });
        assert.notEqual(pending.plans.get(customer)?.target?.selfId, itemId, 'do not repeat a received purchase');
        const dispatched = await Warehouse.resolveClan(clanId);
        assert.equal(dispatched.offered, 1, JSON.stringify(dispatched));
        assert(!await commission());
        assert(!(await Life.findByCharacterId(courier)).stats.equipmentPlan?.clanGoal,
            'a completed delivery must leave the courier available for the next part');
        const offer = await row(`SELECT o.characterId,w.selfId,w.reservedAmount FROM clan_gear_offers o
            JOIN clan_warehouse_items w ON w.id=o.warehouseId WHERE o.clanId=?`, [clanId]);
        assert.deepEqual({ ...offer }, { characterId: customer, selfId: itemId, reservedAmount: 1 });
        assert(!await row('SELECT * FROM items WHERE characterId=? AND selfId=?', [courier, itemId]));
        assert(!await row('SELECT * FROM bot_life_state WHERE characterId=?', [customer]));
        assert.equal((await row('SELECT amount FROM items WHERE characterId=? AND selfId=57', [customer])).amount, 65000);
        assert.equal(await treasury(), 3000000 - (sale ? discount : price), 'unspent credit returns to the clan');
        assert.equal(Native.amount(await DB.fetchItems(courier), 57), 5000000);
        if (sale) assert.equal(Native.amount(await DB.fetchItems(seller), 57), discount - Rules.fee(discount));
        assert((await DB.commissionClanGear({ clanId, characterId: courier, recipientId: customer,
            itemId, slot, goalKey: 'inactive-order' })).ok);
        await DB.execute([`INSERT INTO items(selfId,name,amount,enchant,equipped,slot,characterId)
            VALUES (?,'Private purchase',1,0,0,0,?)`, [itemId, courier]]);
        assert.equal((await row('SELECT clanOwnerId FROM items WHERE selfId=? AND characterId=?', [itemId, courier])).clanOwnerId, 0,
            'an inactive goal cannot capture a later personal purchase of the same item');
        assert.equal((await commission()).receivedId, null);
        console.log('Clan equipment value, bounded selection, player funding, delivery and strategy checks passed');
    } finally {
        await planning.shutdown();
        await DB.close();
        fs.rmSync(isolated.directory, { recursive: true, force: true });
    }
}

courierPurchase().catch(error => { console.error(error); process.exitCode = 1; });
