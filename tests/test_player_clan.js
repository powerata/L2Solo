'use strict';
const assert = require('node:assert/strict');
require('../src/Global');

const Database = invoke('Database');
const Clans = invoke('GameServer/Clan/ClanService');
const PlayerClan = invoke('GameServer/Clan/PlayerClan');
const Response = invoke('GameServer/Network/Response');
const World = invoke('GameServer/World/World');
const Social = invoke('GameServer/Clan/ClanSocialRuntime').view;
const action = invoke('GameServer/World/Generics/NpcBypasses/PlayerClan');
const at = Date.now();
const state = { mode: 'autonomous', goal: { type: 'level', target: { level: 2 },
    required: 800, progress: 450, status: 'executing' } };

function player(id) {
    const actor = {
        clan: 0, level: 40, cooldown: 0, privileges: 0,
        fetchId: () => id, fetchName: () => 'Hero' + id, fetchClassId: () => 10,
        title: 'Old title', fetchTitle: () => actor.title, setTitle: value => actor.title = value,
        fetchLevel: () => actor.level, fetchClanId: () => actor.clan, setClanId: value => actor.clan = value,
        fetchClanPrivileges: () => actor.privileges, setClanPrivileges: value => actor.privileges = value,
        fetchClanJoinExpiryTime: () => actor.cooldown, setClanJoinExpiryTime: value => actor.cooldown = value,
        fetchIsOnline: () => true
    };
    actor.session = { actor, accountId: 'player_' + id, sent: [],
        dataSendToMe(packet) { this.sent.push(packet); }, dataSendToOthers() {} };
    return actor.session;
}

const session = player(52);
function html() {
    return session.sent.at(-1).toString('utf16le', 5);
}
function command(label) {
    const link = [...html().matchAll(/action="bypass -h (player-clan \d+ \d+)">([^<]+)<\/a>/g)]
        .find(entry => entry[2].startsWith(label));
    assert.ok(link, label + ' missing in ' + html());
    return link[1].split(' ');
}
const click = label => action(session, command(label));

async function main() {
    const actor = session.actor;
    World.user = { sessions: [session] };
    Database.fetchClans = async () => [{ id: 8, name: 'North', leaderId: 11, level: 1, allyName: 'Realm' },
        { id: 9, name: 'HumanClan', leaderId: 12, level: 1 }];
    Database.fetchClanCharacters = async () => [{ id: 11, name: 'Wolf', clanId: 8, level: 40, classId: 2 }];
    Database.fetchClanSimulationClans = async () => [{ clanId: 8, mode: 'autonomous', state }, { clanId: 9, mode: 'player_managed' }];
    await Clans.reload();
    const clan = Clans.findById(8);
    await PlayerClan.open(session);
    assert.doesNotMatch(html(), /HumanClan/);
    const stale = command('North');
    await click('North');
    assert.match(html(), /Wolf/);
    assert.match(html(), /450\/800/);
    assert.match(html(), /Realm/);
    assert.match(html(), /Progress/);
    const view = session.nativeClanWindow;
    await action(session, stale);
    assert.equal(session.nativeClanWindow, view);

    actor.level = 1;
    await click('Apply');
    assert.match(html(), /more experience/);
    actor.level = 40;
    actor.cooldown = at + 60000;
    await click('Apply');
    assert.match(html(), /penalty/);
    actor.cooldown = 0;
    const history = new Map([['character:52', { at, trust: -6, hostility: 15, halfLife: 1e8 }]]);
    Social.indexes.set(8, history);
    await click('Apply');
    assert.match(html(), /remembers/);
    history.set('character:52', { at, trust: 3, hostility: 0, halfLife: 1e8 });
    await PlayerClan.tick(at);
    assert.match(session.sent.at(-1).toString('utf16le', 9), /\.clan/);
    assert.equal(actor.clan, 0);
    await PlayerClan.open(session);
    await click('Decline');
    assert.equal(session.nativeClanOffer, undefined);
    await PlayerClan.tick(at + 30000);
    assert.equal(session.nativeClanOffer, undefined, 'no repeat invitation after refusal');
    await click('Apply');
    session.nativeClanOffer.expiresAt = Date.now() - 1;
    await click('Accept');
    assert.match(html(), /expired/);
    await click('Apply');
    clan.leaderId = 999;
    await click('Accept');
    assert.match(html(), /leadership/);
    clan.leaderId = 11;
    await PlayerClan.open(session, 'North');
    await click('Apply');
    const before = command('Accept');
    session.actor = player(101).actor;
    assert.equal(action(session, before), undefined, 'another character cannot accept');
    session.actor = actor;
    let joins = 0;
    Database.joinPlayerToAutonomousClan = async ({ characterId, clanId, expectedLeaderId, validate }) => {
        joins++;
        assert.deepEqual([characterId, clanId, expectedLeaderId, validate()], [52, 8, 11, true]);
        return { ok: true };
    };
    await Promise.all([action(session, before), action(session, before)]);
    assert.equal(joins, 1);
    assert.equal(actor.clan, 8);
    assert.equal(actor.privileges, 0);
    assert.equal(actor.title, '', 'the committed join clears the previous title');
    assert.equal(clan.leaderId, 11);
    assert.equal(Clans.clanOfMember(52), clan);
    assert.ok(session.sent.some(packet => packet[0] === 0x53));
    assert.match(html(), /Warehouse Keeper/);

    Database.isAutonomousBotMember = async () => false;
    Database.syncPlayerManagedClan = async () => ({ ok: true });
    Database.removeCharacterFromClan = async () => ({ ok: false, code: 'stale_member' });
    await click('Leave clan');
    assert.match(html(), /24 hours/);
    await click('Confirm withdrawal');
    assert.equal(Clans.clanOfMember(52), clan);
    assert.equal(actor.clan, 8);
    Response.userInfo = Response.charInfo = Response.relationChanged = () => Buffer.from([1]);
    Database.removeCharacterFromClan = async (id, expiry, expected) => {
        assert.deepEqual([id, expected], [52, 8]);
        assert.ok(expiry >= at + Clans.JOIN_COOLDOWN_MS);
        return { ok: true };
    };
    await click('Leave clan');
    await click('Confirm withdrawal');
    assert.equal(actor.clan, 0);
    assert.equal(Clans.clanOfMember(52), null);
    assert.ok(actor.cooldown > at);
    console.log('Player clan admission, invitation, UI and withdrawal passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
