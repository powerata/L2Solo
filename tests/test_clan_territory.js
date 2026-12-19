'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('../src/Global');
const Territory = require('../src/GameServer/Clan/ClanTerritory');
const Policy = require('../src/GameServer/Clan/ClanTerritoryPolicy');
const Social = require('../src/GameServer/Clan/ClanSocialPolicy');
const WarPolicy = require('../src/GameServer/Clan/ClanWarPolicy');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const { ColdCompetitionActions } = require('../src/GameServer/Bot/Population/ColdCompetitionActions');
const DB = invoke('Database'), Life = invoke('GameServer/Bot/Population/BotLifeState');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const Memory = invoke('GameServer/Social/InteractionMemoryRuntime');
const Owner = invoke('GameServer/Bot/Population/ColdSimulationOwner');
const Clans = invoke('GameServer/Clan/ClanService'), War = invoke('GameServer/Clan/ClanWarRuntime');
const World = invoke('GameServer/World/World'), Spots = invoke('GameServer/Bot/AI/SpotService');
const Risk = invoke('GameServer/Bot/AI/BotPvpRisk'), Revenge = invoke('GameServer/Bot/AI/BotRevenge');
const spot = { id: 'camp', name: 'Camp', avgLevel: 40, density: 12, npcEntries: [{ production: 500 }] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-clan-territory-'));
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
    const prepared = Parties.prepareCommit({ partyId: 'camp-guard', leaderId: ids[0], memberIds: ids,
        spotId: spot.id, status: 'active', startedAt: at, nextResolveAt: at + 30000, stats: { warOperation: operation } });
    const assigned = selected.map(s => Life.preparePartyAssignment(s, prepared.row.partyId, 'dps', ids[0], at + 30000));
    const result = await DB.commitBackgroundPartyMembership({ party: prepared.row, members: assigned });
    assert(result.ok, result.reason);
    Life.acceptPartyAssignments(assigned, result.lifeRows);
    return Parties.acceptRow(result.partyRow);
}
async function setup() {
    invoke('GameServer/DataCache').init(); DB.init();
    await DB.execute(["INSERT INTO accounts(username,password) VALUES ('bot_guard','test')"]);
    for (const [id, clanId, x] of [[1, 10, 50000], [2, 20, 50060], [3, 0, 50100], [4, 10, 55000], [5, 10, 55000], [6, 10, 55000]]) {
        const classId = id === 4 ? 15 : 0;
        const stats = { clanId, classId, generatedCold: true, coldCombat: { version: 1, classId, cp: 0, cpAt: at,
            base: { str: 40, dex: 30, con: 43, int: 21, wit: 11, men: 25 },
            equipment: { weaponKind: 'Weapon.Sword', pAtk: id === 1 ? 5000 : 1, pAtkRnd: 0, mAtk: 0,
                atkSpd: 600, critical: 0, accur: 0, pDef: 100, mDef: 100, evasion: 0 },
            skills: [{ selfId: 1, level: 1, passive: true }] } };
        await DB.execute([`INSERT INTO characters(id,username,name,classId,race,level,hp,maxHp,mp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,'bot_guard',?,?,0,40,1000,1000,500,500,0,0,0,0,?,15000,-5000,?)`, [id, 'Guard' + id, classId, x, clanId]]);
        await DB.execute([`INSERT INTO bot_life_state(characterId,accountName,characterName,phase,activity,spotId,hp,maxHp,mp,maxMp,level,
            locX,locY,locZ,nextResolveAt,lastResolvedAt,updatedAt,statsJson)
            VALUES (?,'bot_guard',?,'cold','hunting','camp',1000,1000,500,500,40,?,15000,-5000,?,?,?,?)`,
        [id, 'Guard' + id, x, at + 30000, at - 30000, at, JSON.stringify(stats)]]);
    }
    // The white opponent must die to the opening hit, before it can flag in defense.
    await DB.execute(['UPDATE characters SET hp=1 WHERE id=2']);
    await DB.execute(['UPDATE bot_life_state SET hp=1 WHERE characterId=2']);
    await DB.execute(["INSERT INTO clans(id,name,leaderId,level) VALUES (10,'Watch',1,1),(20,'Rivals',2,1)"]);
    await DB.execute([`INSERT INTO clan_simulation_clans(clanId,version,mode,createdAt,updatedAt,stateJson)
        VALUES (10,1,'autonomous',?,?,?)`, [at, at, '{"clanId":10}']]);
    await Life.init(); await Parties.init(); await Clans.reload();
    patch(Clans.findById(10).members.find(m => m.id === 1), 'persona', persona);
    patch(Spots, 'findCurrentSpot', loc => loc.locX < 51000 ? spot : null);
    const context = { life: Life, owner: Owner, parties: Parties, memory: Memory, personaFor: () => persona, now: () => at };
    const actions = new ColdCompetitionActions({ ...context, incrementalPvp: true, pvpEnabled: () => true, conflictsEnabled: () => true,
        contestContextAllowed: (s, event) => Spots.findCurrentSpot(s.loc)?.id === event.spotId });
    director = new ClanWarDirector({ ...context, database: DB, clans: Clans, war: War, actions, form });
    await director.start(); await new Promise(resolve => setImmediate(resolve));
}

function body(id, clan, bot = false) {
    const actor = { x: 50000, effects: {}, state: { fetchDead: () => false }, fetchId: () => id,
        fetchClanId: () => clan, fetchName: () => 'Guard' + id, fetchIsOnline: () => true,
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
    patch(World, 'registeredActorById', id => {
        const actor = [hunter, visitor, rival].find(a => a.fetchId() === id);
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
    await advance(30000);
    assert.equal(speech.length, 0, 'a brief visit establishes no control');
    await advance(20000);
    assert.match(speech[0], /Guard3/);
    assert.equal(session.pvpRevenge, undefined);
    assert(director.territory.request(10, at));
    const assembly = director.prepareAssembly(Clans.findById(10), {}, at);
    assert.equal(assembly.intel?.enemyClanId, 0, assembly.reason);
    assert.deepEqual(assembly.selected.map(s => s.characterId).sort(), [4, 5, 6]);
    patch(invoke('GameServer/Geodata/GeodataEngine'), 'getHeight', (_x, _y, z) => z);
    const party = await director.assemble(Clans.findById(10), {}, at, assembly);
    assert(WarPolicy.guard(party?.stats.warOperation), 'the native party writer accepted the guard movement order');
    assert.equal(War.view.between(10, 20).mutual, false);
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
    const sameParty = body(7, 0);
    session.coldLifeState = sameParty.session.coldLifeState = { party: { partyId: 'mixed' } };
    nearby = [sameParty.session, rival.session]; canWin = false;
    const camps = director.territory;
    camps.owners.set(spot.id, 20);
    camps.claims.set(20, { spotId: spot.id, control: 85, members: 1, updatedAt: at });
    await advance(31000);
    assert.equal(session.pvpRevenge, undefined);
    canWin = true;
    await advance(5000);
    assert(Revenge.allows(session, rival, at));
    assert.equal(view().held, false, 'a rival holding the spot may be attacked without already owning it');
    camps.release(20);
    assert(!Revenge.allows(session, sameParty, at), 'a protected first contact does not block the next eligible visitor');
    assert(session.nextPvpChatAt > at, 'the opener suppresses false self-defense chat');
    assert.equal(speech.length, 2, 'a rival clan gets no warning');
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
    assert.equal(director.territory.request(10, at), null);
    Clans.findById(20).allyId = 0;
    hunter.x = 53000;
    await advance(15000);
    assert.equal(view().status, 'fading');
    assert(view().control > 0 && view().control < 100);
    await advance(100000);
    assert.equal(view(), null);
}

async function cold() {
    for (const id of [1, 3]) director.index(state(id), id);
    await visit(); await advance(30000); await advance(20000);
    const warnings = director.territory.claims.get(10).warnings;
    assert(warnings.has(3), 'a cold visitor too gets a warning');
    assert.equal(state(3).vitals.hp, 1000);
    const territory = { spotId: spot.id, clanId: 10, targetId: 3, targetClanId: 0 };
    const engage = () => director.engage(state(1), state(3), at, 'territory', { territory });
    assert(!(await engage()).ok, 'a direct command cannot skip the grace period');
    director.index(null, 3);
    director.index(state(2), 2);
    const order = { ...territory, targetId: 2, targetClanId: 20 };
    Clans.findById(20).allyId = 7;
    const strike = () => director.engage(state(1), state(2), at, 'territory', { territory: order, key: 'territory-neutral-3' });
    assert(!(await strike()).ok, 'an allied party cannot be targeted');
    Clans.findById(20).allyId = 0;
    const result = await strike();
    assert(result.ok && result.pvp, JSON.stringify(result));
    assert.equal(result.combat.fighters.flatMap(f => f.kills)[0]?.outcome, 'pk', 'no war privileges on neutral ground');
    assert(state(1).stats.karma > 0);
    assert.equal(state(2).vitals.hp, 0);
    assert.equal(War.view.between(10, 20).mutual, false);
    const memories = new Map((await DB.execute(['SELECT clanId, snapshotJson FROM clan_social_memory']))
        .map(row => [row.clanId, JSON.parse(row.snapshotJson)]));
    assert(!memories.get(10)?.relations.some(r => r.discipline?.score > 0), 'the cold commit carries the order');
    assert(memories.get(20).relations.some(r => r.kind === 'character' && r.targetId === 1 && r.hostility > 0));
}

async function fairTurns() {
    const roster = Array.from({ length: 16 }, (_, i) => i + 1);
    const tracker = new Territory.Territories({ autonomous: new Set(roster), active: true,
        canWork: () => true, clans: { findById: id => ({ id }) } });
    const attempts = new Map();
    tracker.inspect = ({ id }) => ({ hunter: {}, id, lastAttemptAt: attempts.get(id) ?? -1 });
    tracker.act = async ({ id }, when) => { attempts.set(id, when); return { ok: false }; };
    for (let i = 0; i < roster.length; i++) await tracker.tick(i);
    assert.equal(attempts.size, roster.length, 'a refusal cannot starve the next clan in the same page');
}
async function run() {
    await fairTurns();
    const crowded = { spot, members: 2, rivals: 2, occupants: 2 }, quiet = { ...crowded, rivals: 0, occupants: 0 };
    assert(Policy.interest(crowded, 'domination') > Policy.interest(quiet, 'domination'));
    assert(Policy.interest(crowded, 'wealth') < Policy.interest(quiet, 'wealth'));
    const op = { kind: 'guard_spot', targetSpotId: spot.id, targetLoc: { locX: 50000, locY: 15000, locZ: -5000 },
        clanId: 10, enemyClanId: 0, expiresAt: at + 60000 };
    const roster = [1, 2, 3].map(() => ({ stats: { clanId: 10 }, vitals: { hp: 1000 } }));
    assert.equal(WarPolicy.operationOutcome(op, roster, {}, at), null);
    assert.equal(WarPolicy.operationOutcome({ ...op, enemyClanId: 20 }, roster, {}, at), 'war_ended');
    roster[0].vitals.hp = 0;
    assert.equal(WarPolicy.operationOutcome(op, roster, {}, at), 'losses');
    await setup(); await hot(); await cold();
    const party = Parties.find('camp-guard');
    patch(director, 'life', { cachedState(id) {
        return id === 4 ? { ...state(id), vitals: { ...state(id).vitals, hp: 0 } } : state(id);
    } });
    await director.maintain(party, at);
    const returning = Parties.find('camp-guard').stats.warOperation;
    assert.equal(returning.status, 'returning');
    assert.equal(returning.outcome, 'losses');
    assert.equal(view(), null);
    await advance(30000);
    assert.equal(view(), null, 'losses force a cooldown');
    console.log('Clan territory: physical presence, claim, reinforcements, warnings, hot permissions, alliance, cold PK and withdrawal passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    director?.stop(); changes.reverse().forEach(restore => restore());
    await DB.close(); fs.rmSync(dir, { recursive: true, force: true });
});
