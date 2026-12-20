'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('../src/Global');
const Territory = require('../src/GameServer/Clan/ClanTerritory');
const Policy = require('../src/GameServer/Clan/ClanTerritoryPolicy');
const Social = require('../src/GameServer/Clan/ClanSocialPolicy');
const WarPolicy = require('../src/GameServer/Clan/ClanWarPolicy');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const DB = invoke('Database'), Life = invoke('GameServer/Bot/Population/BotLifeState');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
const Clans = invoke('GameServer/Clan/ClanService'), War = invoke('GameServer/Clan/ClanWarRuntime');
const World = invoke('GameServer/World/World'), Spots = invoke('GameServer/Bot/AI/SpotService');
const Risk = invoke('GameServer/Bot/AI/BotPvpRisk'), Revenge = invoke('GameServer/Bot/AI/BotRevenge');
const Resources = require('../src/GameServer/Clan/ClanResources');
const spot = { id: 'camp', name: 'Camp', avgLevel: 40, density: 12, npcEntries: [{ production: 500 }] };
const valuable = { id: 'valuable', name: 'Rich fields', center: { locX: 64000, locY: 15000, locZ: -5000 } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-clan-territory-'));
options.default.Database.historyPath = path.join(dir, 'history.sqlite');
options.default.Database.path = path.join(dir, 'world.sqlite');
const changes = [];
function patch(object, key, value) { const old = object[key]; changes.push(() => { object[key] = old; }); object[key] = value; }
let at = Date.now() - 600000, director;
const persona = { primaryDrive: 'progression', traits: { ambition: 1, assertiveness: 1, caution: 0 } };
const state = id => Life.cachedState(id);
const view = () => Territory.summary(10);
const visit = () => director.territory.tick(at);
const advance = async ms => { at += ms; await visit(); };
async function form(selected, operation) {
    const ids = selected.map(s => s.characterId);
    const prepared = Parties.prepareCommit({ partyId: operation.kind, leaderId: ids[0], memberIds: ids,
        spotId: 'home', status: 'hot', startedAt: at, stats: { warOperation: operation } });
    const assigned = selected.map(s => Life.preparePartyAssignment(s, prepared.row.partyId, 'dps', ids[0], at + 30000));
    const result = await DB.commitBackgroundPartyMembership({ party: prepared.row, members: assigned, expectedPhase: 'hot', canCommitHot: () => true });
    assert(result.ok, result.reason);
    Life.acceptPartyAssignments(assigned, result.lifeRows);
    return Parties.acceptRow(result.partyRow);
}
async function setup() {
    invoke('GameServer/DataCache').init(); DB.init();
    await DB.execute(["INSERT INTO accounts(username,password) VALUES ('bot_guard','test')"]);
    for (const [id, clanId, x] of [[1, 10, 50000], [2, 20, 50060], [3, 0, 50100], [4, 10, 55000], [5, 10, 55000], [6, 10, 55000], [7, 10, 55000], [8, 10, 55000], [9, 10, 55000]]) {
        const classId = id === 4 || id === 7 ? 15 : 0;
        const stats = { clanId, classId };
        await DB.execute([`INSERT INTO characters(id,username,name,classId,race,level,hp,maxHp,mp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,'bot_guard',?,?,0,40,1000,1000,500,500,0,0,0,0,?,15000,-5000,?)`, [id, 'Guard' + id, classId, x, clanId]]);
        await DB.execute([`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,spotId,hp,maxHp,mp,maxMp,level,
            locX,locY,locZ,lastResolvedAt,updatedAt,statsJson)
            VALUES (?,'bot_guard',?,'hot','hunting','home',1000,1000,500,500,40,?,15000,-5000,?,?,?)`,
        [id, 'Guard' + id, x, at - 30000, at, JSON.stringify(stats)]]);
    }
    await DB.execute(["INSERT INTO clans(id,name,leaderId,level) VALUES (10,'Watch',1,1),(20,'Rivals',2,1)"]);
    await DB.execute([`INSERT INTO clan_simulation_clans(clanId,version,mode,createdAt,updatedAt,stateJson)
        VALUES (10,1,'autonomous',?,?,?)`, [at, at, '{"clanId":10}']]);
    await Life.init(); await Parties.init(); await Clans.reload();
    patch(Clans.findById(10).members.find(m => m.id === 1), 'persona', persona);
    patch(Spots, 'findCurrentSpot', loc => loc.locX < 51000 ? spot : loc.locX >= 64000 ? valuable : null);
    patch(Spots, 'findById', id => id === valuable.id ? valuable : null);
    patch(invoke('GameServer/Geodata/GeodataEngine'), 'getHeight', (_x, _y, z) => z);
    patch(Resources, 'rank', () => []);
    director = new ClanWarDirector({ life: Life, parties: Parties, memory: Memory, personaFor: () => persona, now: () => at,
        database: DB, clans: Clans, war: War, form });
    await director.start();
    Resources.tick(director, at); await new Promise(resolve => setImmediate(resolve));
}

function body(id, clan, bot = false) {
    const actor = { x: 50000, effects: {}, state: { fetchDead: () => false }, fetchId: () => id,
        fetchClanId: () => clan, fetchName: () => 'Guard' + id, fetchIsOnline: () => true, isDead: () => false,
        fetchKarma: () => 0, fetchHp: () => 1000, fetchMaxHp: () => 1000, fetchLevel: () => 40,
        fetchLocX() { return this.x; }, fetchLocY: () => 15000, fetchLocZ: () => -5000 };
    actor.session = { actor, plan: 'hunting', accountId: bot ? 'bot_guard' : 'human' };
    return actor;
}

async function hot() {
    const hunter = body(1, 10, true), visitor = body(3, 0), rival = body(2, 20);
    const session = hunter.session, speech = [];
    session.dataSendToOthers = message => speech.push(message);
    let nearby = [visitor.session], canWin = true;
    const reinforcements = [4, 5, 6, 7, 8, 9].map(id => body(id, 10, true));
    for (const actor of reinforcements) actor.x = 55000;
    patch(World, 'registeredActorById', id => {
        const actor = [hunter, visitor, rival, ...reinforcements].find(a => a.fetchId() === id);
        return actor ? { session: actor.session, actor } : null;
    });
    patch(World, 'fetchVisibleUsers', () => nearby);
    patch(Risk, 'defenseDecision', () => ({ action: canWin ? 'fight' : 'flee' }));
    patch(invoke('GameServer/Network/Response'), 'speak', (_, message) => message.text);
    patch(invoke('GameServer/Bot/BotAI'), 'promoteForPlayerInteraction', () => {});
    director.index({ ...state(1), phase: 'hot' }, 1);
    director.index(null, 2); director.index(null, 3);
    const human = { id: 3 };
    const team = { members: [{ id: 1 }, human], id: 10 };
    session.hotBackgroundPartyId = 'hunters';
    visitor.session.playerClanParty = { actor: visitor, partyId: 'hunters', clanId: 10 };
    const actualClan = visitor.fetchClanId;
    visitor.fetchClanId = () => 10;
    const group = director.territory.grounds(team).get(spot.id);
    assert.equal(group.members, 2);
    assert.deepEqual(group.hunters.map(h => h.state.characterId), [1], 'player is never assigned an AI order');
    visitor.x = 53000;
    assert.equal(director.territory.grounds(team).get(spot.id).members, 1);
    visitor.x = 50000;
    visitor.fetchClanId = actualClan;
    delete session.hotBackgroundPartyId;
    delete visitor.session.playerClanParty;
    await visit();
    assert.equal(view().members, 1, 'cached destinations outside the camp do not count');
    assert.equal('control' in view(), false);
    assert.match(speech[0], /Guard3/, 'the witness immediately warns an unaligned visitor');
    assert.equal(director.territory.orders(10, at).length, 0, 'a fair fight does not call another party');
    await advance(Policy.WARNING_MS - 1);
    assert.equal(session.pvpRevenge, undefined);
    visitor.x = 53000;
    await advance(1000);
    assert.equal(session.pvpRevenge, undefined, 'walking away cancels the threat');
    visitor.x = 50000;
    await advance(30000);
    assert.equal(speech.length, 2, 'returning needs a fresh warning');
    await advance(Policy.WARNING_MS);
    assert(Revenge.allows(session, visitor, at), 'the warning has elapsed');
    visitor.x = 53000;
    assert(!Revenge.allows(session, visitor, at), 'the native impact rechecks position');
    delete session.pvpRevenge;
    const sameParty = body(12, 0);
    session.coldLifeState = sameParty.session.coldLifeState = { party: { partyId: 'mixed' } };
    nearby = [sameParty.session, rival.session]; canWin = false;
    await advance(31000);
    assert.equal(session.pvpRevenge, undefined);
    const clan = Clans.findById(10);
    const assembly = director.prepareAssembly(clan, director.plans.get(10) || {}, at);
    assert.equal(assembly.intel?.kind, 'guard_spot', assembly.reason);
    assert.deepEqual(assembly.selected.map(s => s.characterId).sort(), [4, 5, 6]);
    const guard = await director.assemble(clan, director.plans.get(10) || {}, at, assembly);
    assert(WarPolicy.guard(guard?.stats.warOperation), 'the native party writer accepted the guard movement order');
    assert.equal(War.view.between(10, 20).mutual, false);
    canWin = true;
    await advance(5000);
    assert.equal(speech.length, 3, 'a neutral clan gets a warning');
    await advance(Policy.WARNING_MS);
    assert(Revenge.allows(session, rival, at));
    assert.equal(view().held, false, 'a rival holding the spot may be attacked without already owning it');
    assert(!Revenge.allows(session, sameParty, at), 'a protected first contact does not block the next eligible visitor');
    assert(session.nextPvpChatAt > at, 'the opener suppresses false self-defense chat');
    let event;
    const enqueue = Memory.events.enqueue;
    try {
        Memory.events.enqueue = e => { event = require('../src/GameServer/Social/InteractionMemoryPolicy').event(e); return true; };
        invoke('GameServer/Social/PvpResponsibility').record(hunter, rival, [], at);
        invoke('GameServer/Social/PvpInteractionMemory').record(rival.session, 1, false, at, [], hunter);
    } finally { Memory.events.enqueue = enqueue; }
    assert.equal(event.clan.responsibility, 'aggression');
    assert.equal(event.clan.guardClanId, 10);
    const own = Social.empty(10);
    assert.equal(Social.apply(own, event, at), own, 'no internal discipline for an ordered strike');
    assert(Social.apply(Social.empty(20), event, at).relations.length, 'the injured clan remembers it');
    const unauthorised = { ...event, clan: { ...event.clan, guardClanId: undefined } };
    assert(Social.apply(own, unauthorised, at).relations[0].discipline.score > 0, 'unrelated aggression is still punishable');
    patch(Clans.findById(10), 'allyId', 7); patch(Clans.findById(20), 'allyId', 7);
    assert(!Revenge.allows(session, rival, at), 'joining an alliance revokes even an accepted order');
    delete session.pvpRevenge;
    await advance(31000);
    assert.equal(view().rivals, 0);
    assert(!Resources.inspect(10, at).events.some(e => e.type === 'expelled'), 'cancelled attacks do not earn an eviction');
    assert.equal(director.territory.orders(10, at).length, 0);
    Clans.findById(20).allyId = 0;
    nearby = [rival.session];
    await advance(31000);
    await advance(Policy.WARNING_MS);
    assert(Revenge.allows(session, rival, at));
    Revenge.onAttack(hunter, rival, at);
    assert(Resources.inspect(10, at).events.some(e => e.type === 'assault' && e.enemyClanId === 20));
    delete session.pvpRevenge;
    patch(Resources, 'rank', () => [
        { spotId: valuable.id, loc: valuable.center, score: 10000, netPerHour: 10000, capacity: 3 },
        { spotId: 'other', loc: valuable.center, score: 500, netPerHour: 500, capacity: 3 }
    ]);
    await advance(5000);
    const plan = director.plans.get(10);
    const second = director.prepareAssembly(clan, plan, at);
    assert.equal(second.intel?.spotId, valuable.id, second.reason);
    assert.deepEqual(second.selected.map(s => s.characterId).sort(), [7, 8, 9], 'the guard cannot be sent twice');
    const capture = await director.assemble(clan, plan, at, second);
    assert.equal(capture.stats.warOperation.kind, 'capture_spot');
    assert.equal(Parties.admitted().filter(p => p.stats.warOperation).length, 2);
    assert.equal(director.prepareAssembly(clan, director.plans.get(10), at).reason, 'roster_not_ready');
    for (const actor of reinforcements) actor.session.hotBackgroundPartyId = actor.fetchId() < 7 ? guard.partyId : capture.partyId;
    for (const actor of reinforcements.slice(3, 5)) actor.x = 64000;
    await director.maintain(capture, at);
    assert(Parties.find(capture.partyId).stats.warOperation, 'partial arrival cannot start the hunt');
    reinforcements.at(-1).x = 64000;
    await director.maintain(capture, at);
    assert.equal(Parties.find(capture.partyId).stats.warOperation, null);
    assert.equal(Parties.find(capture.partyId).spotId, valuable.id, 'the ordinary hunting AI receives the actual destination');
    await advance(5000);
    assert.equal(Territory.summaries(10).length, 2);
    assert.equal(view().spotId, spot.id, 'a contested spot is shown first');
    nearby = [];
    await advance(1000);
    assert(Resources.inspect(10, at).events.some(e => e.type === 'expelled' && e.enemyClanId === 20));
    assert(Territory.summaries(10).every(c => c.held));
    hunter.x = 53000;
    await advance(1000);
    assert.deepEqual(Territory.summaries(10).map(c => c.spotId), [valuable.id], 'a vacated camp is free immediately');
    assert.equal(director.territory.authority(10, spot.id, at), false);
    reinforcements[0].fetchHp = () => 0;
    await director.maintain(guard, at);
    assert.equal(Parties.find(guard.partyId).stats.warOperation.outcome, 'losses');
    assert.equal(view().held, true, 'retreat on another front cannot cancel a different assignment');
}

function crowd() {
    const actors = Array.from({ length: 40 }, (_, n) => body(n ? 100 + n : 1, 10, true));
    const clan = { id: 10, leaderId: 1, members: actors.map(actor => ({ id: actor.fetchId(), persona })) };
    const visitor = body(3, 0), seen = [];
    for (const actor of actors) {
        director.index({ ...state(1), characterId: actor.fetchId(), phase: 'hot' }, actor.fetchId());
        actor.session.dataSendToOthers = message => seen.push(message);
    }
    patch(Clans, 'clanOfMember', id => actors.some(actor => actor.fetchId() === id) ? clan : null);
    patch(World, 'registeredActorById', id => {
        const actor = actors.find(a => a.fetchId() === id);
        return actor && { actor, session: actor.session };
    });
    patch(invoke('GameServer/Bot/AI/BotPvpChat'), 'canSend', () => true);
    const own = actors.map(a => a.session);
    let visitNumber = 0;
    patch(World, 'fetchVisibleUsers', () => ++visitNumber % 2 ? own : own.concat(visitor.session));
    director.territory.clear();
    const start = at += 1000;
    const scan = () => director.territory.inspectClan(clan, at += 100);
    scan();
    assert.equal(view().members, 40);
    assert(view().held, 'a whole clan does not consume any external visitor slots');
    for (let i = 0; i < 10; i++) {
        scan();
        assert.equal(view().rivals, 1, 'a different local witness cannot report an eviction by omission');
    }
    assert.equal(seen.length, 1, 'one visitor gets one warning across the changing witnesses');
    const events = Resources.inspect(clan.id, at).events.filter(e => e.at >= start);
    for (const type of ['captured', 'contested', 'warning']) assert.equal(events.filter(e => e.type === type).length, 1, type);
    let checked = 0;
    const strangers = Array.from({ length: 400 }, (_, i) => {
        const actor = body(200 + i, 0);
        actor.x = 56000;
        return { get actor() { checked++; return actor; } };
    });
    patch(World, 'fetchVisibleUsers', () => strangers);
    scan();
    assert.equal(checked, 37, 'the contact scan stops at 36 external candidates plus one overflow check');
}

async function run() {
    await setup();
    await hot();
    crowd();
    console.log('Live territories, warnings, reinforcement, simultaneous capture, physical eviction, farm handoff and retreat passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await director?.stop(); changes.reverse().forEach(restore => restore());
    await DB.close(); fs.rmSync(dir, { recursive: true, force: true });
});
