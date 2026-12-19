'use strict';
const assert = require('node:assert/strict');
require('../src/Global');

const Party = invoke('GameServer/Clan/PlayerClanParty');
const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty');
const Guests = invoke('GameServer/Bot/Population/HotPartyGuests');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Companion = invoke('GameServer/Bot/AI/PartyCompanionService');
const Takeover = invoke('GameServer/Bot/AI/PlayerPartyTakeover');
const World = invoke('GameServer/World/World');
const party = { partyId: 'hunt', leaderId: 11, memberIds: [11, 12], status: 'active', stats: {} };
const clan = { id: 8, leaderId: 15, members: [{ id: 11, name: 'Wolf', level: 40 }, { id: 12 }, { id: 15 }, { id: 52 }] };
const offer = { partyId: 'hunt', partyLeaderId: 11 };

function participant(id, bot = false) {
    const actor = {
        x: 0, clan: 8, level: 40, automation: { abortAll() {} },
        fetchId: () => id, fetchName: () => 'Actor' + id, fetchIsOnline: () => true, isDead: () => false,
        fetchClassId: () => 10, fetchLevel: () => actor.level, fetchClanId: () => actor.clan,
        fetchLocX: () => actor.x, fetchLocY: () => 0, fetchLocZ: () => 0,
        fetchHp: () => 50, fetchCp: () => 40, fetchMp: () => 20,
        fetchMaxHp: () => 60, fetchMaxCp: () => 60, fetchMaxMp: () => 60
    };
    actor.session = { actor, accountId: (bot ? 'bot_' : 'player_') + id, sent: [],
        hotBackgroundPartyId: bot ? party.partyId : null, dataSendToMe(packet) { this.sent.push(packet); } };
    return actor.session;
}

const player = participant(52), leader = participant(11, true), support = participant(12, true);
const join = () => Party.join(player, clan, offer);
const roster = () => Hot.roster(leader);
const ids = () => roster().map(member => member.actor.fetchId());

function kill(killer) {
    const rewards = new Map();
    invoke(path.actor).experienceReward = (recipient, actor, exp, sp) => rewards.set(actor.fetchId(), { exp, sp });
    World.removeNpc = () => {};
    invoke('GameServer/Bot/AI/BotEventJournal').record = () => {};
    invoke('GameServer/Quest/QuestService').onKill = async () => {};
    invoke('GameServer/Social/SharedHuntMemory').recordHot = () => {};
    const npc = { fetchId: () => 1000001, fetchAcquiredExp: () => 100, fetchRewardSp: () => 30,
        fetchLocX: () => 0, fetchLocY: () => 0, fetchLevel: () => 40 };
    invoke('GameServer/Actor/Generics/NpcDied')(killer, killer.actor, npc);
    return rewards;
}

async function main() {
    World.user = { sessions: [player, leader, support] };
    World.registeredActorById = id => {
        const session = World.user.sessions.find(s => s.actor.fetchId() === id);
        return session && { session, actor: session.actor };
    };
    Parties.admitted = () => [party];
    Parties.find = id => id === party.partyId ? party : null;
    invoke('GameServer/Bot/Population/BotLifeState').cachedState = () => ({ loc: { locX: 875, locY: 218 } });
    const [cold] = Party.listings(player.actor, clan);
    assert.deepEqual(cold.loc, { locX: 875, locY: 218 });
    assert.equal(cold.nearby, false);
    assert.match(join(), /no longer available/);
    party.status = 'hot';
    player.actor.x = 8000;
    assert.match(join(), /Meet/);
    player.actor.x = 0;
    player.actor.level = 1;
    assert.match(join(), /level gap/);
    player.actor.level = 40;
    player.actor.clan = 7;
    assert.match(join(), /cannot join/);
    player.actor.clan = 8;
    const invitation = {};
    assert.equal(Companion.reserveCapacity(player, invitation), true);
    assert.match(join(), /current party/);
    Companion.releaseCapacity(player, invitation);

    party.stats.objective = { clanId: 8, clanGoalKey: 'blood', sourceKind: 'raid' };
    assert.deepEqual(Party.listings(player.actor, clan), []);
    assert.match(join(), /no longer available/);
    party.stats.objective = { clanId: 7, clanGoalKey: 'gear' };
    assert.match(join(), /no longer available/);
    party.stats.objective = { clanId: 8, clanGoalKey: 'gear', clanOperation: 'equipment' };
    assert.equal(Guests.acceptsGuests(party), false, 'ordinary guests cannot enter a clan operation');
    assert.match(join(), /joined/);
    assert.deepEqual(ids(), [11, 12, 52]);
    for (const key of ['travel', 'pvpEncounter']) {
        party.stats[key] = {};
        assert(!Guests.acceptsGuests(party, 8), 'no new admissions in transit or combat');
        Party.refresh(player);
        assert.deepEqual(ids(), [11, 12, 52], 'a clan member already present stays with the group');
        delete party.stats[key];
    }
    assert.deepEqual(party.memberIds, [11, 12], 'persistent roster remains unchanged');
    assert.equal(Hot.partyLeader(player), leader);
    assert.deepEqual(Companion.membersForLeader(player), []);
    assert.equal(Companion.hasCapacity(player), false);
    assert.equal((await Takeover.evaluate(player, party, [])).ok, false);
    assert.equal((await Takeover.evaluate(participant(91), party, [])).ok, false);
    const hud = player.sent.find(packet => packet[0] === 0x4e);
    assert.deepEqual([hud.readInt32LE(1), hud.readInt32LE(9)], [11, 2]);
    assert.ok(player.sent.some(packet => packet[0] === 0xee));
    Party.refresh(player);
    assert.ok(player.sent.some(packet => packet[0] === 0x52));
    assert.ok(player.sent.some(packet => packet[0] === 0xa7));
    assert.ok(invoke('GameServer/World/PvpPartyMembershipKeys')(player).includes('party:hunt'));
    invoke('GameServer/Network/Request/Speak').consume(player, { kind: 3, text: 'Ready' });
    assert.equal(player.sent.at(-1)[0], 0x4a);

    for (const killer of [player, support]) {
        const rewards = kill(killer);
        assert.equal(rewards.size, 3);
        assert.deepEqual(rewards.get(52), rewards.get(12));
        assert.ok(rewards.get(52).exp > 0 && rewards.get(52).sp > 0);
    }
    party.stats.agreement = { mode: 'turn' };
    const loot = () => Companion.resolveLootSession(leader, 111, leader.actor);
    assert.ok([loot(), loot(), loot()].includes(player));
    assert.deepEqual(Companion.adenaAllocations(player, 90, leader.actor).map(entry => entry.amount), [30, 30, 30]);
    player.actor.x = 8000;
    assert.equal(kill(support).has(52), false);
    assert.equal(Companion.adenaAllocations(leader, 90, leader.actor).length, 2);
    player.actor.x = 0;
    World.dismissParty(player);
    assert.equal(player.sent.at(-1)[0], 0x50);
    assert.deepEqual(ids(), [11, 12]);
    assert.equal(player.hotBackgroundPartyId, null);

    party.stats = { warOperation: { kind: 'guard_spot', targetSpotId: 'castle', clanId: 8, enemyClanId: 0,
        targetLoc: { locX: 100, locY: 0, locZ: 5 }, expiresAt: Date.now() + 60000 } };
    assert.match(join(), /joined/);
    party.stats.warOperation.status = 'returning';
    Party.refresh(player);
    assert.equal(player.playerClanParty, undefined);
    const wars = invoke('GameServer/Clan/ClanWarRuntime').view;
    party.stats.warOperation = { ...party.stats.warOperation, status: 'active', kind: 'attack', enemyClanId: 9 };
    wars.accept({ fromClanId: 8, toClanId: 9, active: 1, revision: 1 });
    assert.match(join(), /no longer available/, 'a unilateral declaration does not admit a player to an attack');
    wars.accept({ fromClanId: 9, toClanId: 8, active: 1, revision: 2 });
    assert.match(join(), /joined/);
    wars.accept({ fromClanId: 9, toClanId: 8, active: 0, revision: 3 });
    Party.refresh(player);
    assert.equal(player.playerClanParty, undefined);
    party.stats = {};
    assert.match(join(), /joined/);
    player.actor.clan = 0;
    Party.refresh(player);
    assert.equal(player.playerClanParty, undefined);
    player.actor.clan = 8;
    assert.match(join(), /joined/);
    const before = player.sent.length;
    player.characterLeaving = true;
    Companion.detachAll(player, { rebuildWindow: false, event: 'party_disconnected' });
    assert.equal(player.sent.length, before);
    assert.equal(player.hotBackgroundPartyId, null);
    assert.deepEqual(Guests.members(party), []);
    assert.deepEqual(ids(), [11, 12]);
    console.log('Autonomous clan party membership, XP, loot and HUD passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
