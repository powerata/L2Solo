'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixture = require('./helpers/isolatedSocialDatabase')('autonomous-membership');
require('./helpers/databaseIsolation');
require('../src/Global');
fixture.assertConfigured(options.default);
const DB = invoke('Database');
const Outlook = invoke('GameServer/Clan/ClanOutlook');
const Clans = invoke('GameServer/Clan/ClanService');
const Social = invoke('GameServer/Clan/ClanSocialRuntime');
const View = invoke('GameServer/Clan/ClanSocialView');
const sql = (statement, ...args) => DB.execute([statement, args]);
const member = async id => (await sql('SELECT * FROM characters WHERE id=?', id))[0];
const state = { version: 1, mode: 'autonomous', clanId: 10, level: 1, leaderId: 1, memberIds: [1],
    goal: { goalKey: 'supply', status: 'active' }, recruitmentDemand: {
        ownerSection: 'goal', goalKey: 'supply', newMemberIds: [1, ...Array.from({ length: 14 }, (_, i) => 100 + i)] } };
const writeState = () => sql('UPDATE clan_simulation_clans SET stateJson=? WHERE clanId=10', JSON.stringify(state));
const join = (characterId, opts = {}) => DB.joinPlayerToAutonomousClan({ clanId: 10, characterId, expectedLeaderId: 1, ...opts });

// Exercise the actual C4 opcode handlers and rendered links against the same
// SQLite world. Only the player connection and the client are stand-ins.
async function applyThroughBoard(id) {
    const actor = {
        fetchId: () => id, fetchName: () => 'Admit' + id, fetchIsOnline: () => true,
        fetchLevel: () => 45, fetchClassId: () => 1, fetchTitle: () => '',
        clan: 0, fetchClanId: () => actor.clan, setClanId: value => actor.clan = value,
        fetchClanPrivileges: () => 0, fetchClanJoinExpiryTime: () => 0
    };
    const opcodes = invoke('GameServer/Network/Opcodes').table;
    let html = '', changed;
    const session = actor.session = { actor, accountId: 'user_admit', dataSendToOthers() {}, dataSendToMe(packet) {
        if (packet[0] !== 0x6e) return;
        const page = packet.toString('utf16le', 2).split('\0')[8];
        if (!page?.startsWith('101\x08')) return;
        html = page.slice(4);
        changed?.();
    } };
    invoke('GameServer/World/World').user = { sessions: [session] };
    async function click(label) {
        const entry = [...html.matchAll(/<a action="bypass (community \d+ \d+)">([^<]+)<\/a>/g)]
            .find(m => m[2].startsWith(label));
        assert.ok(entry, 'No ' + label + ' in ' + html);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Board did not answer ' + label)), 3000);
            changed = () => { clearTimeout(timer); resolve(); };
            opcodes[0x21](session, Buffer.concat([Buffer.from([0x21]), Buffer.from(entry[1] + '\0', 'utf16le')]));
        });
    }
    opcodes[0x57](session);
    for (const label of ['Clans', 'Team - Lv.', 'Apply to join', 'Accept invitation']) await click(label);
    assert.match(html, /You joined Team/);
    assert.equal(actor.fetchClanId(), 10);
    assert.equal((await member(id)).clanId, 10);
    assert.equal(Clans.clanOfMember(id).leaderId, 1);
    assert.equal((await DB.fetchClanSimulationClans([20])).length, 0);
}

async function seed() {
    await sql("INSERT INTO accounts(username,password) VALUES ('bot_pop_admit','x'),('user_admit','x')");
    for (const id of [1, 2, 3, 4]) {
        await sql(`INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ)
            VALUES (?,?,?,1,0,45,500,200,0,0,0,0,1,1,1)`, id, id <= 2 ? 'bot_pop_admit' : 'user_admit', 'Admit' + id);
        if (id <= 2) await sql(`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,statsJson,updatedAt)
            VALUES (?,'bot_pop_admit',?,'cold','hunting','{"generatedCold":true}',?)`, id, 'Admit' + id, Date.now());
    }
    await sql("INSERT INTO clans(id,name,level,leaderId) VALUES (10,'Team',1,1),(20,'Friends',1,2)");
    await sql('UPDATE characters SET clanId = 10*id WHERE id <= 2');
    await sql(`INSERT INTO clan_simulation_clans(clanId,version,mode,createdAt,updatedAt,stateJson)
        VALUES (10,1,'autonomous',?,?,?)`, Date.now(), Date.now(), JSON.stringify(state));
}

async function run() {
    DB.init();
    await seed();
    const outlook = (primaryDrive, traits) => Outlook.of({ leaderId: 1, members: [{ characterId: 1, persona: { primaryDrive, traits } }] });
    const aggressive = { ambition: 0.8, assertiveness: 0.9, caution: 0.32 };
    assert.equal(outlook('progression', aggressive), 'domination');
    assert.equal(outlook('progression', { ...aggressive, caution: 0.8 }), 'progress');
    assert.equal(outlook('wealth', aggressive), 'wealth');
    assert.equal(outlook('social', aggressive), 'community');
    assert.equal((await join(2)).code, 'invalid');
    assert.equal((await join(3, { validate: () => false })).code, 'unavailable');
    assert.equal((await join(3, { expectedLeaderId: 2 })).code, 'stale_leader');
    assert.equal((await join(3, { clanId: 20, expectedLeaderId: 2 })).code, 'unavailable');
    assert.equal((await join(3)).code, 'full', 'reserved slots belong to pending bot recruitment');
    state.recruitmentDemand.newMemberIds.pop();
    await writeState();
    const attempts = await Promise.all([join(3), join(4)]);
    const id = attempts[0].ok ? 3 : 4;
    assert.equal(attempts.filter(r => r.ok).length, 1);
    assert.equal(attempts.find(r => !r.ok).code, 'full');
    assert.equal((await join(id)).code, 'already_member');
    assert.equal((await member(id)).clanPrivileges, 0);
    assert.equal((await DB.removeCharacterFromClan(id, 0, 20)).code, 'not_member');
    assert.equal((await DB.removeCharacterFromClan(1, 0, 10)).code, 'leader_cannot_leave');
    assert.equal((await member(id)).clanId, 10);
    const projection = await invoke('GameServer/Clan/ClanGoalService').clanProjectionById(10);
    assert.equal(projection.physicalMemberCount, 2);
    assert.equal(projection.members.find(m => m.id === id).level, 45);
    assert.deepEqual(projection.state.memberIds, [1]);
    assert(!invoke('GameServer/Clan/ClanGoalPolicy').operationMembers(projection.members).includes(id));

    await sql("INSERT INTO items(selfId,name,amount,enchant,equipped,slot,characterId) VALUES (57,'Adena',30000,0,0,0,?)", id);
    const money = (await sql('SELECT id FROM items WHERE characterId=? AND selfId=57', id))[0];
    const deposit = () => DB.transferPlayerInventoryBatchToClanWarehouse({ characterId: id, clanId: 10, transfers: [
        { item: { id: money.id, selfId: 57, stackable: true }, amount: 10000, resolveKey: 'admit-deposit' }] });
    await deposit();
    await assert.rejects(deposit(), /unique/i);
    assert.equal((await sql('SELECT amount FROM items WHERE id=?', money.id))[0].amount, 20000);
    assert.equal((await DB.fetchClanWarehouseItems(10))[0].amount, 10000);
    const contributions = await sql('SELECT * FROM clan_contributions WHERE clanId=10 AND characterId=? AND targetLevel=1', id);
    assert.equal(contributions.length, 1);
    assert.equal(contributions[0].amount, 10000);
    const events = invoke('GameServer/Clan/ClanReviewEvents');
    events.track({ ...projection, state: { ...projection.state, goal: { type: 'item', target: { itemId: 1864 } } } });
    await events.drain();
    await sql("INSERT INTO items(selfId,name,amount,enchant,equipped,slot,characterId) VALUES (1864,'Stem',1,0,0,0,?)", id);
    const stem = (await sql('SELECT id FROM items WHERE characterId=? AND selfId=1864', id))[0];
    await DB.transferPlayerInventoryBatchToClanWarehouse({ characterId: id, clanId: 10, transfers: [
        { item: { id: stem.id, selfId: 1864, stackable: true }, amount: 1, resolveKey: 'admit-stem' }] });
    assert.equal(events.pending(), 1, 'a requested material wakes the clan');

    await DB.close();
    DB.init();
    await sql('UPDATE clans SET allyId=10');
    await Clans.reload();
    assert.equal(Clans.clanOfMember(id).id, 10);
    const worker = new View();
    const send = () => Social.send({ workerEpoch: 42, post(kind, page) {
        assert.equal(kind, 'clan_social_page');
        if (page.memberships) worker.acceptMemberships(page.memberships, page.membershipVersion, page.activeClanIds);
        return true;
    } });
    send();
    assert(worker.assess({ id }, { id: 2 }, null, Date.now()).sameAlliance);
    await sql('UPDATE clans SET allyId=0 WHERE id=20');
    await Clans.reload();
    send();
    assert(!worker.assess({ id }, { id: 2 }, null, Date.now()).sameAlliance);
    await DB.removeCharacterFromClan(id, Date.now() + 60000, 10);
    assert.equal((await join(id)).code, 'cooldown');
    await sql('UPDATE characters SET clanJoinExpiryTime=0 WHERE id=?', id);
    const snapshot = JSON.parse((await sql('SELECT snapshotJson FROM clan_social_memory WHERE clanId=10'))[0].snapshotJson);
    const rep = snapshot.relations.find(r => r.kind === 'character' && r.targetId === id);
    assert(rep.trust > 0, 'a real contribution is remembered');
    const save = () => sql('UPDATE clan_social_memory SET snapshotJson=?, updatedAt=? WHERE clanId=10',
        JSON.stringify(snapshot), Date.now());
    rep.trust = -10;
    await save();
    assert.equal((await join(id)).code, 'reputation');
    rep.trust = 0;
    rep.discipline = { stage: 'expelled', banUntil: 1, stageAt: 1 };
    await save();
    assert((await join(id)).ok);
    await Clans.reload();
    const at = Date.now();
    rep.discipline = { stage: 'expulsion_pending', score: 40, warningAt: at - 4000, probationAt: at - 3000,
        lastOffenseAt: at - 2000, at, stageAt: at };
    snapshot.revision += 2;
    await save();
    assert(!(await DB.expelDisciplinedClanMember(10, id, snapshot.revision - 1)).ok);
    Social.view.accept(snapshot);
    await Social.enforceOne({ competitionActions: { canRun: () => true }, fenceBot: () => assert.fail('player fenced as bot') });
    const expelled = await member(id);
    assert.equal(expelled.clanId, 0);
    assert(expelled.clanJoinExpiryTime > at);
    assert(!Clans.clanOfMember(id));
    assert.equal((await sql('SELECT * FROM bot_life_state WHERE characterId=?', id)).length, 0);
    await applyThroughBoard(id === 3 ? 4 : 3);
    console.log('Autonomous player admission, physical contributions, ally updates, restart and discipline passed');
}
run().finally(async () => { await DB.close(); fs.rmSync(fixture.directory, { recursive: true, force: true }); })
    .catch(error => { console.error(error); process.exitCode = 1; });
