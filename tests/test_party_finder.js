'use strict';
const assert = require('node:assert/strict');
require('./helpers/databaseIsolation');
require('../src/Global');

const Finder = invoke('GameServer/Bot/AI/PartyFinder');
const Reviews = invoke('GameServer/Bot/AI/PlayerHuntReview');
const Party = invoke('GameServer/Bot/AI/PartyCompanionService');
const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty');
const Groups = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Social = invoke('GameServer/Bot/AI/BotSocialMemory');
const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
const Manager = invoke('GameServer/Bot/BotManager');
const Progress = invoke('GameServer/Bot/Population/PartyProgressComparison');
const World = invoke('GameServer/World/World');
const Speak = invoke('GameServer/Network/Request/Speak');
const Answer = invoke('GameServer/Network/Request/AnswerForTeamUp');
const group = { partyId: 'forest', leaderId: 11, memberIds: [11, 12], status: 'hot', spotId: 'forest',
    stats: { agreement: { mode: 'turn', spoil: 'spoiler' } } };
const flush = () => new Promise(resolve => setImmediate(resolve));
function actor(id, classId, bot = false) {
    const body = {
        x: 10, level: 40, exp: 0,
        fetchId: () => id, fetchName: () => 'Hunter' + id, fetchIsOnline: () => true, isDead: () => false,
        fetchLevel: () => body.level, fetchClassId: () => classId, fetchClanId: () => bot ? 8 : 9,
        fetchHp: () => 100, fetchMaxHp: () => 100, fetchMp: () => 80, fetchMaxMp: () => 100,
        fetchCp: () => 30, fetchMaxCp: () => 100, fetchExp: () => body.exp,
        fetchLocX: () => body.x, fetchLocY: () => 20, fetchLocZ: () => 30
    };
    const coldLifeState = { characterId: id, level: 40, phase: 'hot', spotId: 'forest', activity: 'grouped',
        stats: { classId }, party: { partyId: 'forest', role: 'dps' }, vitals: { hp: 100 } };
    body.session = { actor: body, accountId: (bot ? 'bot_' : 'player_') + id, sent: [],
        coldLifeState: bot ? coldLifeState : null, hotBackgroundPartyId: bot ? 'forest' : null,
        dataSendToMe(packet) { this.sent.push(packet); } };
    return body.session;
}
const player = actor(51, 16), leader = actor(11, 2, true), dd = actor(12, 2, true);
const bots = [leader, dd], notices = [];
const now = Date.now();

async function main() {
    World.user = { sessions: [player, ...bots] };
    World.registeredActorById = id => {
        const session = World.user.sessions.find(s => s.actor.fetchId() === id);
        return session && { session, actor: session.actor };
    };
    Groups.admitted = () => [group];
    Manager.sessions = bots;
    Manager.findSessionById = id => bots.find(s => s.actor.fetchId() === id);
    Manager.botTell = (sender, to, message) => notices.push({ sender, to, message });
    Life.cachedState = id => Manager.findSessionById(id)?.coldLifeState;
    Groups.find = id => id === group.partyId ? group : null;
    Social.load = Social.recordEvent = async () => null;
    Memory.ensureMany = async () => {};
    Memory.assess = () => ({ ready: true });
    let veto = false;
    Progress.prepare = () => ({});
    Progress.compare = state => ({ accept: state.characterId !== 51 && !(veto && state.characterId === 12) });
    assert.equal(Finder.listing({ session: dd }), null);
    assert.deepEqual(Finder.listing({ session: leader }).need, ['healer', 'buffer', 'tank']);
    assert.equal(Finder.listing({ state: { activity: 'hunting', stats: {} } }), null);
    assert.equal(Finder.listing({ state: { activity: 'party_wait', stats: {} } }).goal, 'Leveling');
    assert.equal(Finder.listing({ state: { activity: 'party_wait', stats: { partyRequest: { status: 'closed' } } } }), null);
    dd.coldLifeState.stats.supplyErrand = {};
    assert.equal(Finder.listing({ session: leader }), null, 'the group waits for its supply runner');
    delete dd.coldLifeState.stats.supplyErrand;
    group.stats.objective = { kind: 'raid' };
    assert.equal(Finder.listing({ session: leader }), null);
    delete group.stats.objective;

    const search = Finder.start(player);
    await Finder.tick(player, now);
    assert.equal(notices.length, 1, 'a nearby party approaches a missing healer');
    const { speech } = invoke('GameServer/Bot/AI/BotSpeechLanguage');
    assert(notices[0].message.includes(speech('healer')));
    const packet = player.sent.at(-1);
    assert.equal(packet[0], 0x39);
    assert.equal(packet.readInt32LE(1 + 2 * (leader.actor.fetchName().length + 1)), 3);
    assert.equal(player.hotBackgroundPartyId, null);
    assert.equal(await World.answerForTeamUp(player, player.actor, { id: 0 }), false);
    assert.equal(player.pendingPartyInvite, null);
    await Finder.tick(player, now + 6 * 60000);
    assert.equal(notices.length, 1, 'no repeat offer from the declined group');
    await Finder.tick(player, now + 11 * 60000);
    assert(player.pendingPartyInvite);
    group.memberIds.push(13);
    assert.equal(await World.answerForTeamUp(player, player.actor, { id: 1 }), false, 'stale roster refused');
    group.memberIds.pop();
    assert.equal(player.hotBackgroundPartyId, null);
    Memory.ensureMany = async () => { group.memberIds.push(13); };
    assert.equal((await invoke('GameServer/Bot/AI/PlayerPartyTakeover').check(player, leader)).reason, 'party_changed',
        'a change during the social check invalidates the response');
    Memory.ensureMany = async () => {};
    group.memberIds.pop();
    player.actor.x = 9999;
    assert.equal(Finder.nearest(player), undefined);
    assert((await invoke('GameServer/Bot/AI/PlayerPartyTakeover').request({ playerSession: player, target: dd })).ok);
    assert(player.playerClanParty.travel, 'a remote member has time to meet the party');
    assert.equal(player.actor.x, 9999);
    World.dismissParty(player);
    player.actor.x = 5500;
    assert.equal(Finder.nearest(player), leader, 'the nearest group uses the full view');
    player.actor.x = 10;
    veto = true;
    await Finder.tick(player, now + 22 * 60000);
    assert(!player.pendingPartyInvite, 'a member can veto a candidate');
    veto = false;
    await Finder.tick(player, now + 23 * 60000);
    const pending = player.pendingPartyInvite;
    assert(pending);
    assert.equal(await Finder.answer(player, pending, true, pending.expiresAt), false);
    Speak.consume(player, { kind: 0, text: '.lfp off' });
    assert(search.off && !player.pendingPartyInvite);
    Finder.stop(player);
    player.actor.fetchClassId = () => 2;
    Finder.start(player);
    await Finder.tick(player);
    assert(!player.pendingPartyInvite, 'no unsolicited offer when the role is already filled');
    Speak.consume(player, { kind: 0, text: '.lfp' });
    await flush();
    assert(player.pendingPartyInvite, 'listing opens ordinary recruitment');
    Answer(player, Buffer.from([0x2a, 1, 0, 0, 0]));
    await flush();
    assert.equal(player.hotBackgroundPartyId, 'forest');
    assert.equal(Hot.partyLeader(player), leader);
    assert.deepEqual(group.memberIds, [11, 12]);
    assert.deepEqual(Hot.roster(leader), [...bots, player]);
    assert(player.sent.some(p => p[0] === 0x4e && p.readInt32LE(1) === 11));
    assert(!player.pendingPartyInvite);
    World.dismissParty(player);
    assert.deepEqual(Hot.roster(leader), bots);
    Manager.findSessionByName = () => dd;
    assert(await World.requestJoinBotPartyByName(player, player.actor, 'Hunter12'));
    assert.equal(Hot.partyLeader(player), leader);
    World.dismissParty(player);
    assert(await World.requestJoinBotPartyByName(player, player.actor, ''));
    assert.equal(Hot.partyLeader(player), leader);
    World.dismissParty(player);
    Finder.stop(player);

    // A group on the other side of the world remains simulated while it
    // advertises and while its offer is pending. Only acceptance activates it.
    player.actor.x = 130000;
    player.actor.fetchClassId = () => 16;
    group.status = 'active';
    for (const bot of bots) Object.assign(bot.coldLifeState, { phase: 'cold', name: bot.actor.fetchName(),
        loc: { locX: 10, locY: 20, locZ: 30 } });
    const lifecycle = invoke('GameServer/Bot/Population/HotPartyLifecycle');
    let activations = 0;
    lifecycle.activate = async (id, reason, options) => {
        assert.equal(id, group.partyId);
        assert.equal(reason, 'party_invite');
        assert.equal(options?.playerLoc, undefined);
        activations++;
        group.status = 'hot';
        for (const bot of bots) bot.coldLifeState.phase = 'hot';
        return { ok: true };
    };
    Finder.start(player);
    await Finder.tick(player);
    assert(!player.pendingPartyInvite, 'distant groups do not send unsolicited invites');
    Speak.consume(player, { kind: 0, text: '.lfp' });
    await flush();
    assert(player.pendingPartyInvite, 'a worldwide search includes cold parties');
    assert.equal(activations, 0);
    assert(await World.answerForTeamUp(player, player.actor, { id: 1 }));
    assert.equal(activations, 1);
    assert.equal(Hot.partyLeader(player), leader);
    assert.equal(leader.actor.x, 10);
    assert.equal(player.actor.x, 130000);
    World.dismissParty(player);
    Finder.stop(player);
    player.actor.x = 10;

    const solo = actor(99, 2, true);
    solo.hotBackgroundPartyId = null;
    solo.coldLifeState.party = null;
    Reviews.begin(player, solo, now);
    const at = now + 8 * 60000;
    assert.equal(Reviews.reason(player, solo, at), 'idle');
    player.actor.x += 200;
    assert.equal(Reviews.reason(player, solo, at), null);
    player.actor.x += 200;
    assert.equal(Reviews.reason(player, solo, now + 17 * 60000), 'progress');
    solo.actor.exp++;
    assert.equal(Reviews.reason(player, solo, now + 17 * 60000), null);
    solo.actor.exp++;
    assert.equal(Reviews.reason(player, solo, now + 25 * 60000), null, 'XP shows activity even for a stationary party');
    solo.playerHunt.wipes = 3;
    solo.currentTargetId = 55;
    assert.equal(Reviews.reason(player, solo, at), null);
    delete solo.currentTargetId;
    assert.equal(Reviews.reason(player, solo, at), 'wipes');
    solo.playerHunt.wipes = 0;
    solo.coldLifeState.stats.equipmentPlan = { next: { spotId: 'other' } };
    assert.equal(Reviews.reason(player, solo, at), 'plans');
    Party.membersForLeader = () => [solo];
    let left;
    Party.detach = (owner, bot, options) => { left = { owner, bot, options }; };
    Reviews.review(player, at);
    assert.equal(left.bot, solo);
    assert.equal(left.options.source, 'bot_left_plans');
    console.log('Party finder offers, guest membership, consent and autonomous departure passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
