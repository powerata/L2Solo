'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
const Board = invoke('GameServer/World/Generics/CommunityBoard');
const Bypass = invoke('GameServer/World/Generics/NpcBypasses/Community');
const Clans = invoke('GameServer/Clan/ClanService');
const Territory = invoke('GameServer/Clan/ClanTerritory');
const DB = invoke('Database');
const actor = { fetchId: () => 55, fetchClanId: () => 1, fetchIsOnline: () => true };
const packets = [];
const session = { actor, accountId: 'player', dataSendToMe: p => packets.push(p) };
const state = { mode: 'autonomous', goal: { type: 'item', status: 'executing',
    target: { itemName: 'Proof of Blood' }, progress: 3, required: 7 } };
const inspect = () => {
    let html;
    for (const [i, packet] of packets.slice(-3).entries()) {
        assert.deepEqual([...packet.subarray(0, 2)], [0x6e, 1]);
        const values = packet.toString('utf16le', 2).split('\0');
        assert(values.length >= 10 && values.slice(9).every(s => !s), 'only checksum padding after the page');
        for (const tab of values.slice(0, 8)) assert.match(tab, /^bypass community \d+ \d+$/);
        const [part, text] = values[8].split('\x08');
        assert.equal(part, String(101 + i));
        if (i === 0) html = text;
        else assert.equal(text, '');
    }
    assert.ok(html.length < 3800 && html.startsWith('<html><body>') && html.endsWith('</body></html>'));
    assert.doesNotMatch(html, /too large|undefined|NaN|\[object Object\]/);
    assert.match(html, /table width=610/);
    return html;
};
const find = label => {
    const links = inspect().matchAll(/<a action="bypass (community \d+ \d+)">([^<]+)<\/a>/g);
    const link = [...links].find(m => m[2] === label);
    assert.ok(link, label + ' missing from ' + inspect());
    return link[1].split(' ');
};
const click = label => Bypass(session, find(label));

async function main() {
    const rows = Array.from({ length: 18 }, (_, i) => ({ id: i + 1, name: 'Clan' + i,
        level: 4, leaderId: i + 101, allyId: i < 2 ? 1 : 0, allyName: i < 2 ? 'Realm' : '' }));
    DB.fetchClans = async () => rows;
    DB.fetchClanCharacters = async () => [{ id: 55, clanId: 1, name: 'Player', level: 55 },
        ...rows.map(r => ({ id: r.leaderId, clanId: r.id, name: 'Leader' + r.id, level: 50 }))];
    DB.fetchClanSimulationClans = async () => rows.map(row => ({ clanId: row.id, mode: 'autonomous', state }));
    await Clans.reload();
    const War = invoke('GameServer/Clan/ClanWarRuntime').view;
    for (let id = 3; id <= 13; id++) War.accept({ fromClanId: id, toClanId: 1, active: 1, revision: id });
    War.accept({ fromClanId: 1, toClanId: 3, active: 1, revision: 14 });
    const ground = { name: 'Valley <West>', spotId: 'valley', members: 4, rivals: 2, status: 'contested', netPerHour: 45000 };
    Territory.summary = () => ground;
    Territory.summaries = () => [ground, { name: 'Second camp', spotId: 'camp', members: 5, rivals: 0, status: 'holding' }];
    const World = invoke('GameServer/World/World');
    World.user = { sessions: [session] };
    const Player = invoke('GameServer/Clan/PlayerClan');
    const config = invoke('GameServer/Bot/Population/PopulationConfig');
    config.speechLanguage = 'ru';
    await Player.tick();
    assert.equal(packets.at(-1)[0], 0x4a);
    assert.equal(packets.at(-1).readInt32LE(5), 4);
    assert.match(packets.at(-1).toString('utf16le', 9), /Leader1\0На споте Valley <West> чужие, их 2/);
    const before = packets.length;
    await Player.tick();
    assert.equal(packets.length, before, 'identical threat cannot spam clan chat');
    state.goal.target.itemName = 'Steel';
    await Player.tick();
    assert.match(packets.at(-1).toString('utf16le', 9), /Народ, новая цель — Steel/);
    const report = invoke('GameServer/Clan/PlayerClanReport');
    assert.equal(report.goalName({ type: 'level', target: { level: 2 } }, 1, true), 'собрать Adena на 2 лвл клана');
    assert.equal(report.goalName({ type: 'strategy', plan: { kind: 'strategy_wait', label: 'Build the treasury' } }, 3, true), 'пополнить казну клана');
    config.speechLanguage = 'en';
    state.goal.target.itemName = 'Iron Ore';
    await Player.tick();
    assert.match(packets.at(-1).toString('utf16le', 9), /New goal - Iron Ore/);
    state.goal.target.itemName = 'Steel';

    invoke('GameServer/Network/Opcodes').table[0x57](session);
    assert.doesNotMatch(inspect(), /<button|Btn1_normal/i);
    assert.match(inspect(), /L2UI\.bbs_folder/);
    assert.ok(find('Market Board'));
    assert.match(inspect(), /My clan - Clan0/);
    assert.match(inspect(), /Valley &lt;West&gt;/);
    const stale = find('Clans');
    await click('Clans');
    assert.match(inspect(), /Steel \(3\/7\)/);
    assert.match(inspect(), /4 \/ Rivals 2/);
    assert.match(inspect(), /Estimated net Adena\/hour 45,000/);
    assert.doesNotMatch(inspect(), /NaN%|contested \(\d+%\)/);
    const count = packets.length;
    await Bypass(session, stale);
    assert.equal(packets.length, count);
    await click('Field report');
    assert.match(inspect(), /Second camp - holding/);
    assert.match(inspect(), /Mutual war - Clan2/);
    assert.match(inspect(), /Declared against us/);
    assert.match(inspect(), /Allies - Clan1/);
    await click('Next');
    assert.match(inspect(), /Previous/);
    await click('Goals and parties');
    const execute = DB.execute;
    DB.execute = async ([query]) => query.includes('clan_gear_offers')
        ? Array.from({ length: 5 }, (_, i) => ({ id: i + 1, warehouseId: i + 9, selfId: 6582, enchant: 5,
            reason: 'Missing equipment and another upgrade', expiresAt: Date.now() + 60000 }))
        : query.includes('clanOwnerId') ? Array.from({ length: 13 }, () => ({ selfId: 6364, enchant: 4 })) : [];
    await click('Equipment');
    assert.match(inspect(), /Accept and equip/);
    await click('Next');
    assert.match(inspect(), /Decline/);
    await click('Recent issues');
    assert.match(inspect(), /No equipment issued yet/);
    await click('Equipment');
    await click('My clan');
    DB.execute = execute;
    await click('All clans');
    await click('Next');
    assert.match(inspect(), /Previous/);
    for (const label of ['Party', 'Trade', 'Adventures']) await click(label);
    const old = find('Home');
    session.actor = { ...actor };
    const sent = packets.length;
    await Bypass(session, old);
    assert.equal(packets.length, sent, 'board belongs to the actor that opened it');
    session.actor = actor;
    Board.open(session);
    let resolve;
    DB.fetchClanSimulationClans = () => new Promise(done => { resolve = done; });
    const pending = click('Clans');
    Board.open(session);
    resolve([]);
    await pending;
    assert.match(inspect(), /Market Board/, 'reopening invalidates a late clan read');
    console.log('Community Board C4 packet bounds, tabs, clan monitoring, pagination and stale actions passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
