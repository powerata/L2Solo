const assert = require('assert');
require('../src/Global');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const { PartyAdmission } = require('../src/GameServer/Bot/Population/PartyAdmission');
const View = require('../src/GameServer/Clan/ClanWarView');
const Config = require('../src/GameServer/Clan/ClanWarConfig');
const World = invoke('GameServer/World/World');
const AT = 1800000000000;

async function fixture(count = 2, membersPerClan = 3) {
    const admission = new PartyAdmission(), view = new View(), states = new Map(), clans = new Map(), parties = [];
    const counters = { writes: 0, reads: 0, forms: 0, reviews: 0 };
    const sessions = new Map();
    World.registeredActorById = id => {
        const session = sessions.get(id);
        return session && { session, actor: session.actor };
    };
    World.fetchVisibleUsers = () => [];
    const f = { admission, view, states, clans, parties, counters, sessions, allowed: false, failFormation: false, now: AT, membership: 1,
        config: { maxPlayingPopulation: 8 } };
    for (let n = 0; n < count; n++) {
        const id = 10 + n, enemy = 10 + (n ^ 1), members = [];
        for (let m = 0; m < membersPerClan; m++) {
            const characterId = id * 100 + m;
            members.push({ id: characterId });
            sessions.set(characterId, { actor: { fetchId: () => characterId, fetchClanId: () => id,
                fetchIsOnline: () => true, isDead: () => false, fetchLocX: () => 1, fetchLocY: () => 2, fetchLocZ: () => 3 } });
            states.set(characterId, { characterId, accountName: 'bot_queue', name: `QueueFighter${characterId}`, phase: 'hot',
                activity: 'hunting', level: 60, spotId: 'home', loc: { locX: 1, locY: 2, locZ: 3 },
                vitals: { hp: 100, maxHp: 100, mp: 100, maxMp: 100 }, stats: { clanId: id, classId: m ? 0 : 15 } });
        }
        clans.set(id, { id, members, leaderId: members[0].id });
        view.accept({ fromClanId: id, toClanId: enemy, active: 1, revision: n + 1, declaredAt: AT });
    }
    const director = new ClanWarDirector({
        database: { fetchClanWarPlans: async () => [], execute: async () => { counters.reads++; return [...clans.keys()].map(clanId => ({ clanId })); },
            saveClanWarPlan: async (clanId, revision) => { counters.writes++; return { ok: true, row: { revision: revision + 1 } }; } },
        life: { cachedState: id => states.get(id), subscribePublications: listener => {
            for (const characterId of states.keys()) listener({ characterId }); return () => {};
        } },
        parties: { active: () => parties, admitted: () => parties },
        clans: { all: () => [...clans.values()], findById: id => clans.get(id), membershipRevision: () => f.membership },
        war: { view, refresh: async () => {} },
        updateDemand: ids => admission.syncWarRequests(ids), canWork: () => f.allowed, now: () => f.now,
        formationStatus: () => f.formation,
        form: async (members, operation) => {
            counters.forms++;
            const release = admission.reserveWar(parties, f.config, operation.clanId, f.now);
            f.formation = { clanId: operation.clanId, reason: !release ? 'party_capacity_wait' : f.failFormation ? 'member_busy' : 'formed' };
            if (!release) return null;
            try {
                if (f.failFormation) return null;
                const party = { partyId: `party-${operation.clanId}`, status: 'hot', memberIds: members.map(s => s.characterId),
                    stats: { warOperation: operation } };
                parties.push(party);
                for (const state of members) sessions.get(state.characterId).hotBackgroundPartyId = state.partyId = party.partyId;
                return party;
            } finally { release(); }
        }
    });
    await director.start();
    for (const [id] of clans) director.plans.set(id, { revision: 0, nextReviewAt: AT + 3600000,
        intel: [{ enemyClanId: 10 + ((id - 10) ^ 1), spotId: 'enemy-farm', loc: { locX: 10, locY: 20, locZ: 3 }, at: AT, observerId: id * 100 }] });
    director.review = async () => { counters.reviews++; };
    director.maintain = async () => {};
    f.director = director;
    f.pulse = async (time = f.now + 5000) => { f.now = time; await director.pulse(time); };
    f.ordinary = () => admission.reserve(parties, f.config, { now: f.now });
    return f;
}
async function run() {
    const f = await fixture();
    f.parties.push({ stats: {}, memberIds: [] }, { stats: {}, memberIds: [] });
    await f.pulse();
    const queuedAt = f.director.inspect().assembly.queue[0].queuedAt;
    for (let n = 0; n < 60; n++) await f.pulse();
    assert.equal(f.counters.forms, 0, 'load admission forbids heavy formation');
    assert.equal(f.counters.reads, 1, 'cached waiting does not read SQLite after startup');
    assert.equal(f.counters.writes, 0, 'waiting does not persist repeated campaign plans');
    assert.equal(f.director.inspect().assembly.queue[0].queuedAt, queuedAt, 'ready priority survives five minutes of delayed reviews');
    f.parties.pop();
    assert.equal(f.ordinary(), null, 'ordinary recruitment cannot reclaim the promised free slot after one minute');
    f.allowed = true;
    f.director.review = async () => { f.counters.reviews++; f.allowed = false; };
    await f.pulse();
    assert.equal(f.counters.forms, 1, 'the army is attempted before diplomacy can consume admission');
    assert.equal(f.parties.filter(p => p.stats.warOperation).length, 1);
    assert.equal(f.parties.at(-1).stats.warOperation.clanId, 10, 'FIFO chooses the oldest clan');
    assert.equal(f.director.inspect().assembly.queue.length, 1, 'only one formation attempt per five-second tick');
    f.parties.shift(); f.allowed = true;
    await f.pulse();
    assert.equal(f.parties.filter(p => p.stats.warOperation).length, 2, 'the second clan uses the next naturally free slot');
    assert.equal(f.admission.pending, 0);
    f.director.stop();

    const full = await fixture(); full.allowed = true;
    full.parties.push(...[1, 2].map(() => ({ memberIds: [], stats: { objective: { priority: 'required' } } })));
    await full.pulse();
    assert.equal(full.counters.forms, 1, 'a full budget permits only one cheap admission attempt, not one per clan');
    assert.equal(full.counters.writes, 0); assert.equal(full.parties.length, 2, 'required parties are never evicted');
    assert.equal(full.director.inspect().assembly.queue.length, 2);
    assert(!full.admission.canReclaim(full.parties, full.config), 'waiting armies cannot cause futile reclamation for an ordinary request');
    full.parties.pop(); assert.equal(full.ordinary(), null); full.director.stop();
    full.parties.push({ memberIds: [], stats: {} });
    assert(full.admission.canReclaim(full.parties, full.config), 'normal required-party reclamation resumes when military demand is gone');

    const borrowed = await fixture(); borrowed.allowed = true;
    const hunters = { partyId: 'live', status: 'hot', memberIds: [1100, 1101, 1102], leaderId: 1100, spotId: 'home', stats: {} };
    for (const id of hunters.memberIds) {
        borrowed.states.get(id).partyId = hunters.partyId;
        borrowed.sessions.get(id).hotBackgroundPartyId = hunters.partyId;
    }
    borrowed.parties.push(hunters, { memberIds: [], stats: {} });
    borrowed.director.setOperation = async (party, operation) => {
        assert.equal(party, hunters);
        party.stats.warOperation = operation;
        return party;
    };
    await borrowed.pulse();
    assert.equal(borrowed.director.inspect().assembly.queue[0].reason, 'party_capacity_wait');
    await borrowed.pulse();
    assert.equal(hunters.stats.warOperation.clanId, 11, 'an existing party can move without consuming a free population slot');
    assert.deepEqual([...borrowed.admission.warWaiters.keys()], [10], 'the waiting clan keeps its promised slot');
    borrowed.director.stop();

    const retry = await fixture(); retry.allowed = true; retry.failFormation = true;
    await retry.pulse();
    assert.deepEqual([...retry.admission.warWaiters.keys()], [11], 'a refused native formation gives the next clan its turn');
    assert.equal(retry.director.assemblyChecks.get(10).reason, 'member_busy');
    retry.states.get(1000).vitals.hp = 0;
    retry.allowed = false; await retry.pulse();
    assert.deepEqual([...retry.admission.warWaiters.keys()], [11], 'losing the healer releases demand even while workers are busy');
    retry.view.accept({ fromClanId: 11, toClanId: 10, active: 0, revision: 3, declaredAt: AT });
    await retry.pulse();
    assert.equal(retry.admission.warWaiters.size, 0, 'war withdrawal releases both demands without SQL admission');
    const release = retry.ordinary(); assert.equal(typeof release, 'function'); release(); retry.director.stop();

    const staleRoster = await fixture();
    const healer = staleRoster.sessions.get(1000);
    for (const key of ['activeTrade', 'trade', 'clanCommandParty', 'hotCompetitionCommit', 'supplyErrandPhase',
        'characterLeaving', 'hotBackgroundPartyId', 'botSiegeParty', 'clanAllianceQuest', 'pendingActorTeleport']) {
        healer[key] = true;
        await staleRoster.pulse();
        assert.deepEqual([...staleRoster.admission.warWaiters.keys()], [11], key + ' takes priority over an old hot snapshot');
        delete healer[key];
    }
    staleRoster.sessions.delete(1000);
    await staleRoster.pulse();
    assert.deepEqual([...staleRoster.admission.warWaiters.keys()], [11], 'a disconnected healer cannot reserve capacity');
    staleRoster.sessions.set(1000, healer);
    await staleRoster.pulse();
    assert.deepEqual([...staleRoster.admission.warWaiters.keys()], [11, 10], 'a newly free healer can join the next formation');
    staleRoster.director.stop();

    const one = await fixture(); one.allowed = true; one.failFormation = true;
    one.config.maxPlayingPopulation = 20;
    one.parties.push(...Array.from({ length: Config.maxActiveOperations - 1 }, (_, i) =>
        ({ memberIds: [], stats: { warOperation: { clanId: 50 + i } } })));
    await one.pulse(); one.failFormation = false;
    await one.pulse();
    assert.equal(one.parties.at(-1).stats.warOperation.clanId, 11, 'even a single remaining operation slot is shared fairly');
    one.parties.shift();
    await one.pulse();
    assert.equal(one.parties.at(-1).stats.warOperation.clanId, 10, 'a deferred clan retries after yielding a turn');
    one.director.stop();

    const stale = await fixture(); await stale.pulse();
    await stale.pulse(AT + Config.intelTtlMs + 1);
    assert.equal(stale.admission.warWaiters.size, 0, 'expired sightings cannot reserve slots'); stale.director.stop();

    const disabled = await fixture(); await disabled.pulse();
    const wasEnabled = Config.enabled;
    try { Config.enabled = false; await disabled.pulse(); assert.equal(disabled.admission.warWaiters.size, 0); }
    finally { Config.enabled = wasEnabled; disabled.director.stop(); }
    const stopped = await fixture(); await stopped.pulse(); stopped.director.stop();
    assert.equal(stopped.admission.warWaiters.size, 0, 'shutdown releases managed demand');

    const stopping = await fixture(); stopping.allowed = true;
    let finish;
    stopping.director.form = () => new Promise(resolve => { finish = resolve; });
    const pending = stopping.pulse(); stopping.director.stop(); finish(null); await pending;
    assert.equal(stopping.admission.warWaiters.size, 0, 'an async formation result cannot restore priority after shutdown');

    const many = await fixture(40, 40);
    let peak = 0, total = 0;
    for (let n = 0; n < 120; n++) {
        await many.pulse();
        const metrics = many.director.inspect().assembly;
        assert(metrics.checks <= 8, 'each tick checks at most four waiting and four other clans');
        assert(metrics.queue.length <= Config.maxActiveOperations);
        peak = Math.max(peak, metrics.refreshMs); total += metrics.refreshMs;
    }
    assert.equal(many.counters.reads, 1); assert.equal(many.counters.writes, 0); assert.equal(many.counters.forms, 0);
    // Existing operations can consume global military capacity between ticks.
    many.parties.push(...Array.from({ length: 4 }, (_, n) => ({ stats: { warOperation: { clanId: 100 + n } } })));
    await many.pulse(); assert.equal(many.admission.warWaiters.size, 0); many.director.stop();

    // A diplomatic review that changes nothing but its next time is not
    // written; a new sighting is.
    const quiet = await fixture(2, 3);
    Object.assign(quiet.director, { review: ClanWarDirector.prototype.review, social: { clans: new Map(), indexes: new Map() },
        personaFor: () => null });
    quiet.director.war.combatAt = () => 0;
    quiet.director.clans.clanOfMember = id => quiet.clans.get(Math.floor(id / 100));
    quiet.director.plans.clear();
    for (const id of [1100, 1101, 1102]) quiet.director.index({ ...quiet.states.get(id), spotId: 'away' }, id);
    const clan = quiet.clans.get(10), review = at => quiet.director.review(clan, at);
    await review(AT + Config.reviewMs);
    assert.equal(quiet.counters.writes, 1, 'the first plan is written');
    const first = quiet.director.plans.get(10);
    await review(AT + 2 * Config.reviewMs + 1);
    assert.equal(quiet.counters.writes, 1, 'an unchanged review is not written');
    assert.deepEqual({ ...quiet.director.plans.get(10), nextReviewAt: 0 }, { ...first, nextReviewAt: 0 });
    assert(quiet.director.plans.get(10).nextReviewAt > first.nextReviewAt, 'the next review time still moves on');
    const enemy = quiet.states.get(1100);
    quiet.director.index({ ...enemy, spotId: 'home' }, 1100);
    await review(AT + 3 * Config.reviewMs + 2);
    assert.equal(quiet.counters.writes, 1, 'a stored spot cannot reveal an enemy through fog of war');
    const Spots = invoke('GameServer/Bot/AI/SpotService');
    const old = [World.registeredActorById, World.fetchVisibleUsers, Spots.findCurrentSpot, utils.isInPeaceZone];
    const actor = id => ({ fetchId: () => id, fetchLocX: () => 1, fetchLocY: () => 2, fetchLocZ: () => 3 });
    try {
        World.registeredActorById = id => ({ actor: actor(id), session: {} });
        World.fetchVisibleUsers = () => [{ actor: actor(1100) }];
        Spots.findCurrentSpot = () => ({ id: 'home' });
        utils.isInPeaceZone = () => false;
        await review(AT + 4 * Config.reviewMs + 3);
    } finally {
        [World.registeredActorById, World.fetchVisibleUsers, Spots.findCurrentSpot, utils.isInPeaceZone] = old;
    }
    assert.equal(quiet.counters.writes, 2, 'a visible enemy is reported by a live clan member');
    assert.equal(quiet.director.plans.get(10).intel[0]?.enemyClanId, 11);
    quiet.director.stop();

    // A clan C4 lets wage no war (under level 3 or 15 members) and in no war row has
    // no war review; one that grows into it, or is drawn into a war row, has.
    const gate = await fixture(2, 3); gate.allowed = true;
    const reviewed = new Set();
    gate.director.review = async clan => { reviewed.add(clan.id); };
    const small = { id: 30, level: 2, members: Array.from({ length: 20 }, (_, n) => ({ id: 3000 + n })), leaderId: 3000 };
    gate.clans.set(30, small); gate.director.autonomous.add(30);
    for (let n = 0; n < 3; n++) await gate.pulse();
    assert.deepEqual([...reviewed].sort(), [10, 11], 'a clan that cannot wage war takes no war review');
    small.level = 3; gate.membership++; reviewed.clear(); // a level-up reloads the clans
    for (let n = 0; n < 3; n++) await gate.pulse();
    assert(reviewed.has(30), 'a level 3 clan with a full roster is reviewed');
    small.level = 1; small.members = small.members.slice(0, 3); gate.membership++; reviewed.clear();
    gate.view.accept({ fromClanId: 10, toClanId: 30, active: 1, revision: 9, declaredAt: AT });
    for (let n = 0; n < 3; n++) await gate.pulse();
    assert(reviewed.has(30), 'a clan in a war row is reviewed whatever its size');
    gate.director.stop();
    // The review resumes after the last clan it visited, whatever left the list.
    const turn = await fixture(8, 3); turn.allowed = true;
    const order = [];
    turn.director.review = async clan => { order.push(clan.id); };
    await turn.pulse();
    turn.view.accept({ fromClanId: 10, toClanId: 11, active: 0, revision: 20, declaredAt: AT });
    turn.view.accept({ fromClanId: 11, toClanId: 10, active: 0, revision: 21, declaredAt: AT });
    await turn.pulse();
    assert.deepEqual(order, [10, 11, 12, 13, 14, 15, 16, 17], 'no clan is skipped or reviewed twice when the list changes');
    turn.director.stop();

    const a = new PartyAdmission(), cap = { maxPlayingPopulation: 4 };
    a.syncWarRequests([10]); const inFlight = a.reserveWar([], cap, 10, AT);
    assert(inFlight); a.syncWarRequests([11]);
    assert.equal(a.reserveWar([], cap, 11, AT + 1), null, 'persistent priority still counts in-flight native commits');
    inFlight(); a.syncWarRequests([]);
    assert.equal(a.warWaiters.size, 0);
    console.log(`Military queue: five-second retry, durable ready priority, FIFO, shared cap, load admission, cancellation and bounded cached work passed (40 clans / 1600 members: mean ${(total / 120).toFixed(3)} ms, peak ${peak.toFixed(3)} ms)`);
}
const lookup = World.registeredActorById, visible = World.fetchVisibleUsers;
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    World.registeredActorById = lookup; World.fetchVisibleUsers = visible;
});
