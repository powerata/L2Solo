const assert = require('assert');
require('../src/Global');
invoke('GameServer/DataCache').init();
const ai = invoke('GameServer/Bot/AI/ClanAllianceSupportAI');
const service = invoke('GameServer/Clan/ClanAllianceService');
const Skillset = invoke('GameServer/Actor/Skillset');
const casts = [], moves = [];
let aborted = 0;

function member(id, clan, classId, x, hp) {
    const actor = {
        x, hp, mp: 100, classId, skillset: new Skillset(), effects: {},
        fetchId: () => id, fetchClanId: () => clan, fetchClassId: () => actor.classId, fetchLevel: () => 40,
        isDead: () => false, fetchIsOnline: () => true,
        fetchLocX: () => actor.x, fetchLocY: () => 0, fetchLocZ: () => 0,
        fetchMp: () => actor.mp, fetchMaxMp: () => 100, fetchHp: () => actor.hp, fetchMaxHp: () => 100,
        canUseSkill: () => true,
        state: {
            fetchHits: () => false, fetchDead: () => false, fetchPickinUp: () => false, fetchTowards: () => false,
            fetchSeated: () => actor.seated, setSeated: value => { actor.seated = value; },
            fetchCasts: () => actor.casting, setCasts: value => { actor.casting = value; },
            fetchAnimated: () => actor.animated, setAnimated: value => { actor.animated = value; }
        },
        automation: { abortAll() { aborted++; }, replenishVitals() {} },
        moveTo({ to, previewOnly }) {
            if (!previewOnly) moves.push(to);
            return { routeUsable: true, routedTo: to, route: [to] };
        },
        select() {}, unselect() {}
    };
    actor.session = { actor, botSession: true, dataSendToMeAndOthers() {} };
    return actor;
}

const leader = member(2000001, 1, 5, 0, 20);
leader.effects.clan_alliance_poison = { key: 'clan_alliance_poison', type: 'debuff' };
const bot = member(2000002, 2, 17, 200, 100);
bot.skillset.populateSnapshot([{ selfId: 1015, level: 1 }]);
const cost = bot.skillset.fetchSkill(1015).fetchConsumedMp();
bot.seated = true;
bot.mp = cost;
const state = { stage: 'gathering', leaderId: leader.fetchId(), members: [] };
service.records.set(leader.fetchClanId(), state);
const session = Object.assign(bot.session, { plan: 'resting', partyCompanion: true, followPlayerSession: leader.session,
    currentTargetId: 2000099, pendingPartyChatResult: { targetId: 2000099 } });
leader.session.partyRevivalAttempt = { providerId: bot.fetchId(), targetId: 2000099 };
const generics = { skillExec(s, b, request) { casts.push(request); bot.casting = true; } };
const tick = () => ai.tick(session, bot, generics);
function finishPosture() {
    clearTimeout(bot.postureTimer);
    bot.state.setAnimated(false);
}
const currentTime = Date.now;
let now = currentTime();
try {
    Date.now = () => now;
    assert(tick());
    assert.strictEqual(ai.leaderFor(session), leader, 'a party healer from another clan still protects the poisoned leader');
    assert.strictEqual(bot.seated, false, 'resting support wakes to heal even with low MP if one cast is affordable');
    assert.strictEqual(session.pendingPartyChatResult, undefined, 'old courier order is cancelled');
    assert.strictEqual(session.currentTargetId, undefined);
    assert.strictEqual(leader.session.partyRevivalAttempt, null, 'support releases the remote resurrection assignment');
    finishPosture();
    tick();
    assert.strictEqual(casts[0].id, leader.fetchId(), 'buffer heals only the poisoned leader');
    assert.strictEqual(casts[0].selfId, 1015);
    const abortsDuringCast = aborted;
    tick();
    assert.strictEqual(aborted, abortsDuringCast, 'active healing is not interrupted by the next tick');
    assert.strictEqual(casts.length, 1);
    bot.casting = false; bot.mp = 0; now += 3000;
    tick();
    assert(bot.seated, 'out-of-mana support regenerates beside the leader');
    finishPosture();
    bot.mp = cost; bot.classId = 16;
    tick();
    finishPosture();
    tick();
    assert.strictEqual(casts.length, 2, 'healer resumes before full MP recovery');
    bot.casting = false; bot.x = 85000; now += 3000;
    tick();
    assert.strictEqual(moves.length, 1, 'a displaced support returns only toward the leader');
    assert(moves[0].locX < bot.x && moves[0].locX >= leader.fetchLocX());
    assert.strictEqual(casts.length, 2, 'no healing out of range');
    state.members = [{ id: bot.fetchId(), delivered: false }];
    assert.strictEqual(tick(), false, 'assigned courier still performs its own quest task');
    state.members[0].delivered = true;
    assert(ai.leaderFor(session), 'finished support courier resumes leader healing');
    state.stage = 'cured';
    assert(ai.leaderFor(session), 'support stays while the leader has received but not used the medicine');
    delete leader.effects.clan_alliance_poison;
    assert.strictEqual(tick(), false, 'antidote releases normal party behavior');
    assert.strictEqual(session.clanAllianceSupportLeaderId, undefined);
    leader.effects.clan_alliance_poison = { key: 'clan_alliance_poison', type: 'debuff' };
    state.stage = 'gathering'; bot.classId = 5;
    assert.strictEqual(ai.leaderFor(session), null, 'combat roles do not enter support duty');
} finally {
    Date.now = currentTime;
    finishPosture();
    service.records.delete(leader.fetchClanId());
}
console.log('Clan poison support: leader-only healing, rest interruption, movement and duty release passed');
