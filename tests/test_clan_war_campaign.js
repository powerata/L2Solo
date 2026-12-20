const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
require('../src/Global');
const DB = invoke('Database'), Life = invoke('GameServer/Bot/Population/BotLifeState');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
const Clans = invoke('GameServer/Clan/ClanService'), War = invoke('GameServer/Clan/ClanWarRuntime');
const Social = invoke('GameServer/Clan/ClanSocialRuntime');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const Policy = require('../src/GameServer/Clan/ClanWarPolicy');
const Config = require('../src/GameServer/Clan/ClanWarConfig');
const SocialPolicy = require('../src/GameServer/Clan/ClanSocialPolicy');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-war-campaign-'));
options.default.Database.historyPath = path.join(dir, 'history.sqlite');
options.default.Database.path = path.join(dir, 'world.sqlite');
let at = Date.now(), director;
const traits = { assertiveness: 1, commitment: 1, ambition: 1, caution: 0, empathy: 0, sociability: 1 };
const personaFor = () => ({ traits });
const state = id => Life.cachedState(id);
const World = invoke('GameServer/World/World');
const hot = (id, x) => ({ fetchId: () => id, fetchLocX: () => x, fetchLocY: () => 15000, fetchLocZ: () => -5000,
    fetchClanId: () => state(id).stats.clanId, fetchIsOnline: () => true, isDead: () => false });
const observer = hot(1, 50000), visibleEnemy = hot(19, 50500);
async function party(ids) {
    const prepared = Parties.prepareCommit({ partyId: `war-test-${ids[0]}`, leaderId: ids[0], memberIds: ids,
        spotId: 'test', startedAt: at, status: 'hot', nextResolveAt: at + 30000,
        stats: ids[0] === 1 ? { warOperation: { id: 'operation-1', clanId: 10, enemyClanId: 20 } } : {} });
    const assigned = ids.map(id => Life.preparePartyAssignment(state(id), prepared.row.partyId, 'dps', ids[0], at + 30000));
    const result = await DB.commitBackgroundPartyMembership({ party: prepared.row, members: assigned, expectedPhase: 'hot', canCommitHot: () => true });
    assert(result.ok, result.reason); Life.acceptPartyAssignments(assigned, result.lifeRows); return Parties.acceptRow(result.partyRow);
}
async function run() {
    invoke('GameServer/DataCache').init(); DB.init();
    await DB.execute(["INSERT INTO accounts(username,password) VALUES ('bot_war_campaign','test')"]);
    for (let id = 1; id <= 31; id++) {
        const clanId = id <= 15 ? 10 : id <= 30 ? 20 : 0;
        const stats = { clanId, classId: id === 1 ? 15 : 0 };
        await DB.execute([`INSERT INTO characters(id,username,name,classId,race,level,hp,maxHp,mp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,'bot_war_campaign',?,0,0,40,1000,1000,500,500,0,0,0,0,50000,15000,-5000,?)`, [id, `WarFighter${id}`, clanId]]);
        await DB.execute([`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,spotId,hp,maxHp,mp,maxMp,level,
            locX,locY,locZ,lastResolvedAt,updatedAt,statsJson)
            VALUES (?,'bot_war_campaign',?,'hot','hunting','test',1000,1000,500,500,40,50000,15000,-5000,?,?,?)`,
        [id, `WarFighter${id}`, at - 30000, at, JSON.stringify(stats)]]);
    }
    await DB.execute(["INSERT INTO clans(id,name,leaderId,level) VALUES (10,'CampaignA',1,3),(20,'CampaignB',16,3)"]);
    for (const clanId of [10, 20]) await DB.execute([`INSERT INTO clan_simulation_clans(clanId,version,mode,createdAt,updatedAt,stateJson)
        VALUES (?,1,'autonomous',?,?,?)`, [clanId, at, at, JSON.stringify({ clanId })]]);
    const social = SocialPolicy.empty(10);
    social.revision = 1;
    social.relations = [{ kind: 'clan', targetId: 20, at, halfLife: 7 * SocialPolicy.DAY,
        trust: -20, hostility: 45, fear: 0, familiarity: 5, reasons: [],
        evidence: [1, 2, 3].map(n => ({ episode: `war-test-${n}`, category: 'harm', subject: 15 + n,
            subjectClanId: 20, witness: 1, at: at - n * 60000, severity: 6, weight: 2 })) }];
    await DB.execute(['INSERT INTO clan_social_memory(clanId,snapshotJson,updatedAt) VALUES (?,?,?)', [10, JSON.stringify(social), at]]);
    assert(Policy.grievance(social.relations[0], traits, at, Config).ready);
    assert(!Policy.grievance({ ...social.relations[0], evidence: social.relations[0].evidence.slice(0, 1) }, traits, at, Config).ready);
    await Life.init(); await Parties.init(); await Clans.reload(); await Social.refresh(true);
    await Memory.ensureMany(Array.from({ length: 31 }, (_, i) => i + 1));
    const Population = invoke('GameServer/Bot/Population/PopulationService');
    World.registeredActorById = id => id === 1 ? { actor: observer, session: { actor: observer } } : null;
    World.fetchVisibleUsers = () => [{ actor: visibleEnemy, coldLifeState: { spotId: 'test' } }];
    try {
        Population.started = true;
        await Population.startClanWars();
        await new Promise(resolve => setImmediate(resolve));
        assert(Population.clanWars.active, 'native population startup must start the military director');
        assert.strictEqual(Population.clanWars.memory, Memory, 'native startup supplies the shared memory owner');
        assert(Population.clanWars.canWork(), 'the real admission callback must be callable after startup');
        assert.equal(Population.clanWars.states.size, 31);
        const started = Population.clanWars;
        await Population.startClanWars();
        assert.strictEqual(Population.clanWars, started, 'duplicate startup does not attach a second publication subscriber');
        started.personaFor = personaFor;
        await started.review(Clans.findById(10), Date.now());
        assert(War.view.between(10, 20).outgoing,
            'a declaration admitted with an idle writer must not reject itself once its own transaction is pending');
        const transition = DB.transitionClanWar;
        try {
            DB.transitionClanWar = function (...args) { Population.started = false; return transition.apply(this, args); };
            await started.review(Clans.findById(20), Date.now());
            assert(!War.view.between(10, 20).mutual, 'shutdown still revokes a diplomatic command before its impact');
        } finally { DB.transitionClanWar = transition; Population.started = true; }
    } finally {
        Population.clanWars?.stop(); Population.clanWars = null; Population.started = false;
    }
    director = new ClanWarDirector({ database: DB, life: Life, parties: Parties, clans: Clans, war: War,
        social: Social.view, memory: Memory, personaFor, form: async () => null, now: () => at });
    await director.start(); await new Promise(resolve => setImmediate(resolve)); at = Date.now();
    const responderPlan = director.plans.get(20);
    if (responderPlan) responderPlan.nextReviewAt = 0;
    assert.equal(director.states.size, 31, 'director hydrates its event-driven spatial index');
    await director.review(Clans.findById(10), at);
    assert.equal(War.view.between(10, 20).status, 'outgoing', 'three distinct grudges and a real sighting produce a declaration');
    assert(!Memory.assess({ id: 1 }, { id: 16 }, {}, at).diplomaticEnemy, 'one-sided war cannot grant hostile affiliation');
    await director.review(Clans.findById(20), at);
    assert(War.view.between(10, 20).mutual, 'responder can accept without an independent high hostility score');
    assert(Memory.assess({ id: 1 }, { id: 16 }, {}, at).diplomaticEnemy);
    const p = await party([1, 2, 3]); await party([16, 17, 31]);
    const withdrawal = await DB.transitionClanWar({ actorId: 16, targetClanId: 10, action: 'withdraw' });
    assert(withdrawal.ok); War.accept(withdrawal.row);
    const operation = { ...p.stats.warOperation, status: 'engaging' };
    const stale = await DB.setClanWarPartyOperation(p.partyId, p.revision, operation);
    assert.equal(stale.reason, 'war_changed', 'a committed withdrawal revokes an outstanding order before impact');
    assert(!Memory.assess({ id: 1 }, { id: 16 }, {}, at).diplomaticEnemy);
    const renewed = await DB.transitionClanWar({ actorId: 16, targetClanId: 10, action: 'declare' });
    assert(renewed.ok); War.accept(renewed.row);
    assert((await DB.setClanWarPartyOperation(p.partyId, p.revision, operation)).ok);
    assert(!Memory.assess({ id: 1 }, { id: 31 }, {}, at).diplomaticEnemy, 'a neutral companion is not a military target');
    const packet = invoke('GameServer/Network/Response').relationChanged;
    const subject = { fetchClanId: () => 20, fetchId: () => 16, fetchKarma: () => 0, fetchPvpFlag: () => 0 };
    assert(packet.relationFor(subject, { fetchClanId: () => 10 }) & 0x08000);
    assert(!(packet.relationFor(subject, { fetchClanId: () => 30 }) & 0x08000), 'war icons are viewer-specific');
    const plan = director.plans.get(10);
    assert(plan.intel.length && plan.intel.every(i => i.observerId), 'intel carries its actual local witness');
    const outside = { ...state(30), loc: { locX: 90000, locY: 90000, locZ: 5000 } };
    director.index(outside, 30);
    assert(!director.observe(Clans.findById(10), [], at).some(i => i.enemyIds.includes(30)), 'distant enemies are not visible from the server database');
    const oldLookup = World.registeredActorById, oldVisible = World.fetchVisibleUsers;
    try {
        const oneObserver = { ...Clans.findById(10), members: [{ id: 1 }] };
        assert(director.observe(oneObserver, [], at).some(i => i.enemyIds.includes(19)), 'live actors supply actual visible sightings');
        World.fetchVisibleUsers = () => [];
        assert.equal(director.observe(oneObserver, [], at).length, 0, 'hot observation cannot consult invisible cached targets');
    } finally { World.registeredActorById = oldLookup; World.fetchVisibleUsers = oldVisible; }
    assert.equal(Policy.operationOutcome({ clanId: 10, expiresAt: at + 1 }, [state(1)], { mutual: false }, at), 'war_ended');
    await DB.close(); DB.init();
    assert((await DB.fetchClanWarPlans()).some(r => r.clanId === 10 && JSON.parse(r.stateJson).lastDecision.reason === 'repeated_clan_aggression'));
    assert.equal((await DB.fetchClanWars()).filter(r => r.active).length, 2);
    assert(Parties.find(p.partyId));
    console.log('Clan war campaign: raised hostility, witnessed declaration, optional acceptance, revoked operation, neutral immunity, viewer masks and durable decisions passed');
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    director?.stop(); await DB.close(); fs.rmSync(dir, { recursive: true, force: true });
});
