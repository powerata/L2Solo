const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = path.join(os.tmpdir(), 'l2-hot-party-' + require('node:crypto').randomUUID());
fs.mkdirSync(dir);
const databasePath = path.join(dir, 'test.sqlite');
const historyPath = path.join(dir, 'history.sqlite');
const fixtureConfig = path.join(dir, 'fixture.ini');
const defaultConfig = fs.readFileSync(path.resolve('config/default.ini'), 'utf8');
const laterSections = defaultConfig.indexOf('[AuthServer]'); assert(laterSections > 0);
fs.writeFileSync(fixtureConfig, `[Database]\npath = ${databasePath}\nhistoryPath = ${historyPath}\n\n${defaultConfig.slice(laterSections)}`);
process.env.L2NODE_CONFIG_FILE = fixtureConfig; delete process.env.L2NODE_SHARED_CONFIG_FILE;
require('../src/Global');
assert.strictEqual(options.default.Database.path, databasePath);
assert.strictEqual(options.default.Database.historyPath, historyPath);
console.log('Isolated native paths:', databasePath, historyPath);
const Database = invoke('Database');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Coordinator = invoke('GameServer/Bot/Population/EconomyCoordinator');
const Lifecycle = invoke('GameServer/Bot/Population/HotPartyLifecycle');
const Manager = invoke('GameServer/Bot/BotManager');
const World = invoke('GameServer/World/World');
const AI = invoke('GameServer/Bot/BotAI');
const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
const Tactics = invoke('GameServer/Bot/AI/BotPvpTactics');
const Population = invoke('GameServer/Bot/Population/PopulationService');
const at = Date.now();
const saved = [];
function replace(object, key, value) { saved.push(() => { object[key] = value; }); object[key] = value; }
async function createParty(ids, extraStats = {}) {
    const prepared = Parties.prepareCommit({ partyId: `hot-test-${ids[0]}`, leaderId: ids[0], memberIds: ids,
        spotId: 'test', status: 'hot', startedAt: at,
        stats: { objective: { npcId: 10, ...(extraStats.objective || {}) },
            coldCompetition: { conflictUntil: at + 600000 }, ...extraStats } });
    const assigned = ids.map((id, index) => Life.preparePartyAssignment(Life.cachedState(id), prepared.row.partyId,
        index ? 'mage' : 'tank', ids[0], null));
    const formed = await Database.commitBackgroundPartyMembership({ party: prepared.row, members: assigned, expectedPhase: 'hot', canCommitHot: () => true });
    assert(formed.ok, JSON.stringify(formed));
    Life.acceptPartyAssignments(assigned, formed.lifeRows);
    const party = Parties.acceptRow(formed.partyRow);
    for (const id of ids) {
        const session = Manager.findSessionById(id);
        session.coldLifeState = Life.cachedState(id);
        session.hotBackgroundPartyId = party.partyId;
    }
    return party;
}
function fakeSession(state, data) {
    let hp = 80, mp = 70, dead = false;
    const actor = { fetchId: () => state.characterId, fetchName: () => state.name, fetchLocX: () => data.locX,
        fetchLocY: () => data.locY, fetchLocZ: () => data.locZ, isDead: () => dead, fetchIsOnline: () => true,
        fetchLevel: () => state.level, fetchHp: () => hp, fetchMaxHp: () => 100, setHp: value => { hp = value; },
        fetchMp: () => mp, fetchMaxMp: () => 100, setMp: value => { mp = value; }, fetchClanId: () => 0,
        state: { fetchDead: () => dead, setDead: value => { dead = value; } }, destructor() { this.destroyed = true; },
        automation: { replenishVitals() {}, stopReplenish() {} } };
    const session = { actor, accountId: state.accountName, coldLifeState: state, spawnData: data,
        fetchAccountId() { return this.accountId; },
        plan: 'hunting', dataSendToOthers() {} };
    actor.session = session;
    return session;
}

async function run() {
    Database.init();
    for (let id = 1; id <= 27; id++) {
        await Database.execute(['INSERT INTO accounts(username,password) VALUES (?,?)', [`bot_hot_${id}`, 'test']]);
        await Database.execute([`INSERT INTO characters(id,username,name,classId,race,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ)
            VALUES (?,?,?,0,0,100,100,0,0,0,0,0,0,0)`, [id, `bot_hot_${id}`, `Hot${id}`]]);
        await Database.execute([`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,spotId,hp,maxHp,mp,maxMp,level,
            lastResolvedAt,updatedAt,statsJson) VALUES (?,?,?,'hot','hunting','test',100,100,100,100,20,?,?,?)`,
        [id, `bot_hot_${id}`, `Hot${id}`, at - 60000, at, JSON.stringify({ role: 'mage' })]]);
    }
    await Life.init(); await Parties.init(); await Memory.ensureMany([1, 2, 3]);
    const beforeMemory = JSON.stringify([1, 2, 3].map(id => Memory.snapshot(id)));
    replace(World, 'user', { sessions: [] }); replace(Manager, 'sessions', []);
    replace(World, 'fetchVisibleRealPlayers', () => []);
    replace(World, 'fetchNpcsInRadius', () => []);
    replace(Tactics, 'stop', () => {});
    const Response = invoke('GameServer/Network/Response');
    replace(Response, 'charInfo', () => Buffer.alloc(0));
    replace(Response, 'relationChanged', () => Buffer.alloc(0));
    replace(Life, 'partySessionSnapshot', (session, state, phase) => ({ ...state, phase,
        vitals: { hp: session.actor.fetchHp(), maxHp: 100, mp: session.actor.fetchMp(), maxMp: 100 } }));

    replace(AI, 'wakeup', session => { session.aiActive = true; });
    replace(World, 'registeredActorById', id => {
        const session = Manager.sessions.find(s => s.actor.fetchId() === id);
        return session && { session, actor: session.actor };
    });
    replace(World, 'notifyUserStateChanged', () => {});
    replace(invoke('GameServer/Bot/AI/DecisionEvents'), 'raiseDecision', () => {});
    for (let id = 1; id <= 27; id++) {
        const session = fakeSession(Life.cachedState(id), { locX: 10, locY: 20, locZ: 30 });
        session.aiActive = true;
        Manager.sessions.push(session);
        World.user.sessions.push(session);
    }
    const identity = Manager.sessions.map(s => s.actor);
    assert((await Coordinator.fenceBot(1)).ok);
    Coordinator.notifyState(Life.cachedState(1));
    assert(!(await Coordinator.fenceBot(1)).ok, 'a state publication cannot release an owned lock');
    Coordinator.releaseFence(1);
    let party = await createParty([1, 2, 3]);
    const first = await Lifecycle.activate(party.partyId);
    assert(first.ok);
    assert.deepEqual(first.sessions, Manager.sessions.slice(0, 3));
    assert.equal(Lifecycle.cooldown, undefined);
    const left = await Population.releaseForSiegeSupply(Life.cachedState(1));
    assert(left && !left.party.partyId && left.phase === 'hot');
    const reduced = Parties.find(party.partyId);
    assert.deepEqual(reduced.memberIds, [2, 3]);
    assert(reduced.memberIds.includes(reduced.leaderId));
    assert.equal((await Lifecycle.releaseMember(party, 2, 'siege_supply', null)).ok, false,
        'a previous roster cannot release current members');
    assert((await Lifecycle.finish(reduced.partyId, 'test')).ok);
    assert.deepEqual(Manager.sessions.map(s => s.actor), identity);
    assert.equal(JSON.stringify([1, 2, 3].map(id => Memory.snapshot(id))), beforeMemory);
    assert(Manager.sessions.slice(0, 3).every(s => s.aiActive && !s.hotBackgroundPartyId && !s.coldLifeState.party.partyId));
    const recoveryPartyId = (await createParty([4,5,6,7,8,9,10,11,12])).partyId;
    assert(Parties.active().some(p => p.partyId === recoveryPartyId));
    party = await createParty([26, 27], {
        objective: { materialParty: true, reason: 'craft_material', status: 'open',
            spotId: 'test', npcId: 10, itemId: 4097, targetId: 5726, amount: 12, requiredTotal: 12 }
    });
    for (const memberId of party.memberIds) {
        const state = Life.cachedState(memberId);
        await Life.upsertState({ ...state, stats: { ...state.stats, partyRequest: party.stats.objective,
            equipmentPlan: { status: 'active', target: { selfId: 5726 } } } }, 'test_material_request');
    }
    assert((await Lifecycle.activate(party.partyId)).ok);
    const unsafeGroup = Manager.sessions.slice(25);
    const Material = require('../src/GameServer/Bot/Population/CraftMaterialParty');
    replace(invoke('GameServer/Bot/Population/SpotProfiles'), 'findById', () => ({ id: 'test' }));
    let capable = true;
    replace(Material, 'canHunt', () => capable);
    assert.equal((await Lifecycle.releaseUnsafeHunt(party.partyId)).reason, 'party_hunt_capable',
        'an unsafe-scan hint cannot dissolve a capable roster');
    capable = false;
    const settleBeforeReview = Life.settleWrites;
    Life.settleWrites = async ids => { await settleBeforeReview.call(Life, ids); unsafeGroup[1].pvpDefense = {}; };
    assert.equal((await Lifecycle.releaseUnsafeHunt(party.partyId)).reason, 'party_member_changed');
    assert.equal(Parties.find(party.partyId).status, 'hot', 'aggression during the wait aborts the whole release');
    assert(unsafeGroup.every(s => s.hotBackgroundPartyId === party.partyId && !s.hotHuntReview));
    Life.settleWrites = settleBeforeReview;
    delete unsafeGroup[1].pvpDefense;
    const actorsBeforeReview = unsafeGroup.map(s => s.actor);
    const expBeforeReview = unsafeGroup.map(s => s.coldLifeState.exp);
    unsafeGroup[0].actor.setHp(37); unsafeGroup[1].actor.setMp(23);
    const released = await Lifecycle.releaseUnsafeHunt(party.partyId);
    assert(released.ok, JSON.stringify(released));
    assert.equal(released.released, 2);
    assert.equal(Parties.find(party.partyId), null);
    assert.equal((await Database.execute(['SELECT status FROM bot_background_parties WHERE partyId=?', [party.partyId]]))[0].status, 'dissolved');
    assert.deepEqual(unsafeGroup.map(s => s.actor), actorsBeforeReview, 'native actors stay published in place');
    assert(unsafeGroup.every(s => World.user.sessions.includes(s) && s.aiActive && !s.hotBackgroundPartyId && !s.hotHuntReview));
    assert.deepEqual(unsafeGroup.map(s => Life.cachedState(s.actor.fetchId()).exp), expBeforeReview);
    assert.equal(unsafeGroup[0].actor.fetchHp(), 37, 'membership publication cannot restore old cached HP');
    assert.equal(unsafeGroup[1].actor.fetchMp(), 23, 'membership publication cannot restore old cached MP');
    assert(unsafeGroup.every(s => Life.cachedState(s.actor.fetchId()).phase === 'hot'
        && !Life.cachedState(s.actor.fetchId()).party.partyId));
    assert(unsafeGroup.every(s => Life.cachedState(s.actor.fetchId()).stats.partyRequest?.status === 'closed'));
    const releasedRows = await Database.execute(['SELECT phase,partyId,hp,mp FROM bot_life_state WHERE characterId IN (26,27) ORDER BY characterId']);
    assert(releasedRows.every(row => row.phase === 'hot' && !row.partyId));
    await Database.close(); Database.init();
    assert.strictEqual((await Database.execute(['SELECT status FROM bot_background_parties WHERE partyId=?', [recoveryPartyId]]))[0].status, 'hot');
    assert.strictEqual((await Database.execute(['SELECT COUNT(*) AS n FROM bot_life_state WHERE partyId=? AND phase=?', [recoveryPartyId, 'hot']]))[0].n, 9);
    await Database.close();
    require('child_process').execFileSync(process.execPath, ['-e', `
        require('./src/Global');
        require('assert').strictEqual(options.default.Database.path, process.argv[1]);
        require('assert').strictEqual(options.default.Database.historyPath, process.argv[2]);
        const D = invoke('Database'), L = invoke('GameServer/Bot/Population/BotLifeState'), P = invoke('GameServer/Bot/Population/BackgroundPartyState');
        D.init();
        Promise.all([L.init(), P.init()]).then(() => {
            const p = P.find(process.argv[3]);
            require('assert')(p?.status === 'hot' && p.memberIds.length === 9);
            require('assert')(p.memberIds.every(id => L.cachedState(id)?.phase === 'hot' && L.cachedState(id)?.party.partyId === p.partyId));
        }).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => D.close());
    `, options.default.Database.path, options.default.Database.historyPath, recoveryPartyId], { cwd: path.resolve(__dirname, '..'), stdio: 'pipe' });
    console.log('Live parties passed formation, re-election, stale revision, dissolution and restart checks');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    saved.reverse().forEach(restore => restore());
    await Database.close();
    fs.rmSync(dir, { recursive: true, force: true });
});
