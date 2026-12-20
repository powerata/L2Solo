const assert = require('assert');

require('../src/Global');

const Takeover = invoke('GameServer/Bot/AI/PlayerPartyTakeover');
const Companion = invoke('GameServer/Bot/AI/PartyCompanionService');
const ClanService = invoke('GameServer/Clan/ClanService');
const InteractionMemory = invoke('GameServer/Social/InteractionMemoryRuntime');
const BotSocialMemory = invoke('GameServer/Bot/AI/BotSocialMemory');
const BotAvailability = invoke('GameServer/Bot/AI/BotAvailability');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Database = invoke('Database');

const saved = [];
function replace(object, key, value) {
    saved.push(() => { object[key] = value; });
    object[key] = value;
}

function player(level = 20, clanId = 0) {
    return {
        accountId: 'player_account',
        actor: {
            fetchId: () => 9001,
            fetchName: () => 'Player',
            fetchLevel: () => level,
            fetchClanId: () => clanId,
            fetchIsOnline: () => true,
            isDead: () => false
        }
    };
}

function state(id, level = 20, partyId = 'party-test', extras = {}) {
    return {
        characterId: id,
        name: `Bot${id}`,
        level,
        phase: 'cold',
        activity: 'hunting',
        party: { partyId, role: 'dps', leaderId: 1 },
        vitals: { hp: 100, maxHp: 100, mp: 100, maxMp: 100 },
        stats: {},
        ...extras
    };
}

async function run() {
    replace(Companion, 'membersForLeader', () => []);
    replace(InteractionMemory, 'ensureMany', async () => true);
    replace(BotSocialMemory, 'load', async () => null);
    replace(BotAvailability, 'evaluateState', () => ({
        relationshipReason: null,
        memory: { trust: 0, recentlyAbandonedAt: null }
    }));
    replace(BotAvailability, 'evaluate', () => ({
        relationshipReason: null,
        memory: { trust: 0, recentlyAbandonedAt: null }
    }));
    replace(ClanService, 'findById', () => null);

    let members = [state(1), state(2)];
    let party = { partyId: 'party-test', memberIds: [1, 2], status: 'active', stats: {} };
    let result = await Takeover.evaluate(player(20), party, members);
    assert(result.ok, 'an ordinary compatible leveling party should accept');

    members = [state(1, 70), state(2, 70)];
    result = await Takeover.evaluate(player(20), party, members);
    assert.strictEqual(result.reason, 'level_mismatch', 'every member must remain eligible for party experience');

    members = [state(1), state(2)];
    BotAvailability.evaluateState = (_player, candidate) => ({
        relationshipReason: candidate.characterId === 2 ? 'relationship_hostile' : null,
        memory: { trust: candidate.characterId === 2 ? -8 : 0, recentlyAbandonedAt: null }
    });
    result = await Takeover.evaluate(player(20), party, members);
    assert.strictEqual(result.reason, 'relationship_hostile', 'one hostile member should veto a non-clan request');

    // Recent abandonment is temporary, unlike a hostile relationship.
    const refusalFor = async (memory) => {
        BotAvailability.evaluateState = (_player, candidate) => ({ relationshipReason: null,
            memory: candidate.characterId === 2 ? memory : { trust: 0, recentlyAbandonedAt: null } });
        const outcome = await Takeover.evaluate(player(20), party, members);
        return outcome.ok ? 'ok' : outcome.reason;
    };
    assert.strictEqual(await refusalFor({ trust: -6, recentlyAbandonedAt: null }), 'relationship_hostile');
    assert.strictEqual(await refusalFor({ trust: -6, recentlyAbandonedAt: Date.now() }), 'relationship_hostile');
    assert.strictEqual(await refusalFor({ trust: -5, recentlyAbandonedAt: null }), 'ok');
    assert.strictEqual(await refusalFor({ trust: 0, recentlyAbandonedAt: Date.now() - 5 * 60 * 1000 + 2000 }), 'recently_abandoned');
    assert.strictEqual(await refusalFor({ trust: 0, recentlyAbandonedAt: Date.now() - 5 * 60 * 1000 - 1 }), 'ok');

    ClanService.findById = id => Number(id) === 77
        ? { members: [{ id: 1 }, { id: 2 }, { id: 9001 }] }
        : null;
    members = [state(1, 70), state(2, 70)];
    result = await Takeover.evaluate(player(20, 77), party, members);
    assert(result.ok && result.clanmate, 'a same-clan roster should override level and social refusal');

    party = { ...party, stats: { objective: { sourceKind: 'raid', raidBossTemplateId: 29001 } } };
    result = await Takeover.evaluate(player(20, 77), party, members);
    assert.strictEqual(result.reason, 'party_busy', 'same clan must not bypass hard special-operation safety');

    party = { partyId: 'party-test', memberIds: [1, 2], status: 'active', stats: {
        coldCompetition: { outcome: 'pvp_retreated', conflictUntil: Date.now() - 1000, wait: null }
    } };
    members = [state(1, 20, party.partyId, { stats: {
        coldCompetition: { outcome: 'pvp_retreated', conflictUntil: Date.now() - 1000, wait: null }
    } }), state(2, 20, party.partyId)];
    BotAvailability.evaluateState = () => ({
        relationshipReason: null,
        memory: { trust: 0, recentlyAbandonedAt: null }
    });
    BotAvailability.evaluate = BotAvailability.evaluateState;
    result = await Takeover.evaluate(player(20), party, members);
    assert(result.ok, 'completed competition history must not keep a party permanently busy');

    party.stats.coldCompetition.wait = { until: Date.now() + 60000, combat: true };
    result = await Takeover.evaluate(player(20), party, members);
    assert.strictEqual(result.reason, 'party_busy', 'an active competition wait must still block takeover');

    party = { partyId: 'party-test', memberIds: Array.from({ length: 9 }, (_, index) => index + 1), status: 'active', stats: {} };
    members = party.memberIds.map((id) => state(id));
    result = await Takeover.evaluate(player(20), party, members);
    assert.strictEqual(result.reason, 'invalid_party_roster', 'nine bots cannot fit beside a player in a C4 party');

    party = { partyId: 'party-test', leaderId: 1, memberIds: [1, 2], status: 'active', stats: {} };
    replace(Parties, 'find', () => party);
    replace(Life, 'cachedState', id => state(id));
    replace(Database, 'takeOverBackgroundParty', () => { throw Error('cannot transfer ownership'); });
    const admission = invoke('GameServer/Bot/Population/GuestPartyAdmission');
    replace(admission, 'liveState', session => state(session.actor.fetchId()));
    replace(admission, 'admit', () => false);
    result = await Takeover.request({ playerSession: player(20), target: state(1) });
    assert.equal(result.reason, 'composition', 'a remote party can veto a candidate before activation');
}

run().then(() => {
    while (saved.length) saved.pop()();
    console.log('player party takeover policy tests passed');
}).catch((error) => {
    while (saved.length) saved.pop()();
    console.error(error);
    process.exit(1);
});
