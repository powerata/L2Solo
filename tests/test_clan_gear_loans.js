'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
require('../src/Global');
const Database = invoke('Database');
const Data = invoke('GameServer/DataCache');
const Backpack = invoke('GameServer/Model/Backpack');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Player = invoke('GameServer/Clan/ClanPlayerEquipment');
const Exchange = invoke('GameServer/Clan/ClanWarehouseEquipmentService');
const Policy = invoke('GameServer/Clan/ClanWarehouseEquipmentPolicy');
const sql = (query, args = []) => Database.execute([query, args]);

async function main() {
    Data.init();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clan-gear-loans-'));
    const file = path.join(dir, 'world.sqlite');
    const seed = new DatabaseSync(file);
    seed.exec(fs.readFileSync(path.resolve(__dirname, '../database/sql/sqlite.sql'), 'utf8')
        .replace(/^\s*clan(OwnerId|LoanSlot) INTEGER .*$/gm, ''));
    const sword = Data.items.find(item => item.etc?.rank === 'd' && item.template?.kind === 'Weapon.Sword' && item.etc?.slot === 7);
    seed.exec(`INSERT INTO accounts(username,password) VALUES ('member','a'),('bot_gear','b');
        INSERT INTO clans(id,name,level,leaderId) VALUES (71,'Loans',2,1);
        INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
        VALUES (1,'bot_gear','Leader',10,0,20,500,250,0,0,0,0,0,0,0,71),
            (2,'member','Player',4,0,20,500,250,0,0,0,0,0,0,0,71);
        INSERT INTO bot_life_state(characterId,accountName,characterName,level,activity,phase,inventorySummary,statsJson,updatedAt)
            VALUES(1,'bot_gear','Leader',20,'hunting','cold','{}','{"classId":10}',1);
        INSERT INTO clan_simulation_clans(clanId,mode,stateJson,createdAt,updatedAt)
            VALUES(71,'autonomous','{"mode":"autonomous","updatedAt":1}',1,1);`);
    seed.prepare("INSERT INTO items(id,characterId,selfId,name,amount,enchant,equipped,slot) VALUES(101,2,?,'Private',1,0,1,7)")
        .run(sword.selfId);
    seed.close();
    options.default.Database.path = file;
    Database.init();
    const originals = [];
    function stub(object, name, method) {
        const original = object[name];
        originals.push(() => { object[name] = original; });
        object[name] = method;
    }
    try {
        await Life.init();
        await invoke('GameServer/Clan/ClanService').init();
        const clan = { id: 71, leaderId: 1, name: 'Loans', members: [
            { id: 1, level: 20, classId: 10, phase: 'cold' },
            { id: 2, level: 20, classId: 4, isPlayer: true }
        ] };
        const before = await sql('SELECT * FROM items WHERE characterId=2');
        assert.equal(before[0].clanOwnerId, 0, 'legacy item stays personal');
        const backpack = new Backpack(Array.from({ length: 16 }, () => ({})));
        backpack.items = before.map(row => Policy.materialize(row));
        backpack.equipPaperdoll(7, 101, sword.selfId);
        const actor = { backpack, fetchId: () => 2, fetchClanId: () => 71, fetchLevel: () => 20, fetchClassId: () => 4,
            fetchName: () => 'Player', isDead: () => false, fetchIsOnline: () => true };
        const session = { actor, dataSendToMe() {}, dataSendToOthers() {} };
        stub(invoke(global.path.actor), 'calculateStats', () => {});
        stub(invoke('GameServer/Skills/ToggleSkills'), 'syncEquipment', () => {});
        stub(invoke('GameServer/Network/Response'), 'itemsList', () => Buffer.alloc(0));
        stub(invoke('GameServer/Network/Response'), 'charInfo', () => Buffer.alloc(0));
        const add = (id, enchant) => sql(`INSERT INTO clan_warehouse_items(id,clanId,selfId,name,kind,amount,enchant)
            VALUES(?,71,?,'Sword','Weapon.Sword',1,?)`, [id, sword.selfId, enchant]);
        const offers = () => sql('SELECT * FROM clan_gear_offers WHERE expiresAt>0');
        const stock = () => Database.fetchClanWarehouseItems(71);
        const show = async action => {
            const links = [], lines = [];
            const board = { current: () => true, title: t => lines.push(t), line: t => lines.push(t),
                link: (name, data) => links.push(data.request), send() {} };
            await Player.show(session, clan, {}, action, board);
            return { lines, find: kind => links.find(link => link.kind === kind) };
        };
        const list = await show({ kind: 'gearBrowse' });
        const choice = list.find('gearRequest');
        assert(choice, 'there must be compatible catalog upgrades');
        await show(choice);
        const prepared = await Player.withPlayers(clan);
        const human = prepared.members[1];
        assert.equal(human.gearRequest.itemId, choice.itemId);
        assert.equal(human.adena, 0);
        assert.equal(human.stats.equipment[0].selfId, sword.selfId);
        await show({ kind: 'gearClear' });
        assert.equal((await Player.withPlayers(clan)).members[1].gearRequest, undefined);

        await add(201, 3);
        assert.equal((await Exchange.resolveClan(71)).offered, 1, 'offline human gets an offer');
        assert.equal((await stock())[0].reservedAmount, 1);
        assert.equal((await offers())[0].characterId, 2);
        const accept = (await show({ kind: 'gear' })).find('gearAccept');
        assert(accept);
        assert.equal(await Database.declineClanGear(71, 1, accept.offerId), false);
        session.activeTrade = true;
        await show(accept);
        assert.equal((await offers()).length, 1, 'trade blocks claim');
        session.activeTrade = false;
        await show(accept);
        await show(accept);
        assert.equal((await offers()).length, 0);
        assert.equal((await stock()).length, 0);
        const owned = await sql('SELECT * FROM items WHERE characterId=2 ORDER BY id');
        assert.equal(owned.length, 2);
        assert.equal(owned[0].id, 101);
        assert.equal(owned[0].equipped, 0);
        assert.equal(owned[0].clanOwnerId, 0);
        assert.equal(owned[1].clanOwnerId, 71);
        assert.equal(backpack.fetchEquippedWeapon().fetchClanOwnerId(), 71);
        const fighter = { level: 78, classId: 4, clanId: 71 };
        const weapon = { id: 33, selfId: 6364, equipped: 1, slot: 7, amount: 1, enchant: 0 };
        assert(Policy.plan(fighter, [weapon], { selfId: 6582, amount: 1 }), 'Health on the same blade is an upgrade');
        assert.equal(Policy.plan(fighter, [{ ...weapon, selfId: 6582 }], { selfId: 6364, amount: 1 }), null);
        const entrants = [3, 5, 6, 8, 11, 42].map(id => ({
            member: { ...fighter, id, characterId: id, stats: {}, inventory: {},
                performance: { confidence: 1, activity: id === 42 ? 1 : 0.1, reliability: id === 42 ? 1 : 0.1 } },
            rows: []
        }));
        const best = () => Exchange.rank(clan, entrants, { id: 603, selfId: 6364, amount: 1 })[0].member.id;
        assert.equal(best(), 42, 'the stronger contributor wins even at the end of the roster');
        entrants[5].member.isPlayer = true;
        assert.equal(best(), 42, 'the same history gets the same result for a player');
        const mages = [[10, 75, 7724], [11, 61, 317]].map(([id, level, selfId]) => {
            const rows = [{ id: id * 10, selfId, amount: 1, enchant: 0, equipped: 1, slot: 7 }];
            return { rows, member: { id, level, classId: 12, clanId: 71, stats: { classId: 12 },
                inventory: Life.inventorySummaryFromItems(rows) } };
        });
        const distribute = () => Exchange.rank(clan, mages, { id: 604, selfId: 5643, amount: 1 })[0].member.id;
        assert.equal(distribute(), 11, 'when both swords are personal, prefer the larger improvement');
        Object.assign(mages[0].rows[0], { clanOwnerId: 71, clanLoanSlot: 7 });
        assert.equal(distribute(), 10, 'a loan can be passed down to improve both mages');
        backpack.unequipPaperdoll(7);
        backpack.items.find(item => item.fetchId() === owned[1].id).setEquipped(false);
        await sql('UPDATE items SET equipped=0,slot=0 WHERE id=?', [owned[1].id]);
        await add(202, 2);
        assert.equal((await Exchange.resolveClan(71)).offered, 0, 'hiding a loan must not grant an inferior copy');
        await add(203, 6);
        await Exchange.resolveClan(71);
        await show((await show({ kind: 'gear' })).find('gearAccept'));
        assert.equal(backpack.fetchEquippedWeapon().fetchEnchantLevel(), 6);
        assert.deepEqual((await stock()).map(item => item.enchant).sort(), [2, 3]);
        assert.equal((await show({ kind: 'gearHistory' })).lines.filter(line => line.includes('Player')).length, 2);

        await add(205, 7);
        await Exchange.resolveClan(71);
        await show((await show({ kind: 'gear' })).find('gearDecline'));
        assert.equal((await offers()).length, 0, 'declined copy is not immediately offered again');
        await add(206, 8);
        await Exchange.resolveClan(71);
        const stale = (await show({ kind: 'gear' })).find('gearAccept');
        await sql('UPDATE clan_gear_offers SET expiresAt=1 WHERE expiresAt>0');
        await Player.tick();
        await show(stale);
        assert((await stock()).every(item => item.reservedAmount === 0));
        assert.equal(backpack.fetchEquippedWeapon().fetchEnchantLevel(), 6);

        // A far-away executor may receive a drop in its inventory summary
        // before any physical item exists. Only the matching goal can claim it.
        const target = { memberId: 1, recipientId: 2, itemId: sword.selfId, slot: 7 };
        assert((await Player.commission(clan, { goalKey: 'cold-drop', target })).ok);
        const summary = { [sword.selfId]: { selfId: sword.selfId, name: 'Loot', amount: 1, enchant: 9, slot: 7 } };
        await sql(`UPDATE bot_life_state SET statsJson=json_set(statsJson,'$.equipmentPlan.clanGoal.goalKey','cold-drop'),
            inventorySummary=? WHERE characterId=1`, [JSON.stringify(summary)]);
        await Player.tick();
        await Player.tick();
        assert.equal((await sql('SELECT * FROM items WHERE characterId=1')).length, 0);
        assert.equal((await offers()).length, 1, 'cold delivery creates one offer after repeated ticks');
        assert.equal((await stock()).find(row => row.enchant === 9).reservedAmount, 1);
        await sql(`CREATE TRIGGER reject_return BEFORE INSERT ON clan_warehouse_items
            WHEN NEW.enchant=6 BEGIN SELECT RAISE(ABORT,'storage unavailable'); END`);
        await assert.rejects(Database.removeCharacterFromClan(2, 0, 71), /storage unavailable/);
        assert.equal((await offers()).length, 1);
        assert.equal((await sql('SELECT clanId FROM characters WHERE id=2'))[0].clanId, 71);
        assert.equal((await sql('SELECT enchant FROM items WHERE characterId=2 AND clanOwnerId=71'))[0].enchant, 6);
        await sql('DROP TRIGGER reject_return');
        stub(invoke('GameServer/World/World'), 'registeredActorById', id => id === 2 ? { session } : null);
        await Database.removeCharacterFromClan(2, 0, 71);
        assert.deepEqual((await stock()).map(item => item.enchant).sort(), [2, 3, 6, 7, 8, 9]);
        assert((await stock()).every(item => item.reservedAmount === 0));
        assert.deepEqual(backpack.fetchItems().map(item => item.fetchId()), [101]);
        assert.deepEqual((await sql('SELECT id FROM items WHERE characterId=2')).map(row => row.id), [101]);
        assert.equal((await sql('SELECT * FROM clan_gear_offers')).length, 0);
        console.log('Clan loans, personal gear, Alt+B requests, reservations, replay, expiry and departure passed');
    } finally {
        originals.reverse().forEach(restore => restore());
        await Database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
