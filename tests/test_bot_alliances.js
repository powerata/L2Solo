'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('../src/Global');
invoke('GameServer/Bot/Population/PopulationConfig').speechLanguage = 'ru';
const Alliance = require('../src/GameServer/Clan/BotAlliance');
const Policy = require('../src/GameServer/Clan/BotAlliancePolicy');
const Social = require('../src/GameServer/Clan/ClanSocialPolicy');
const SocialView = require('../src/GameServer/Clan/ClanSocialView');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const Config = require('../src/GameServer/Clan/ClanWarConfig');
const Competition = require('../src/GameServer/Social/ResourceCompetitionPolicy');
const Revenge = require('../src/GameServer/Social/RevengePolicy');
const Clans = invoke('GameServer/Clan/ClanService'), War = invoke('GameServer/Clan/ClanWarRuntime');
const DB = invoke('Database'), social = invoke('GameServer/Clan/ClanSocialRuntime').view;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-bot-alliance-'));
options.default.Database.path = path.join(dir, 'world.sqlite');
const start = Date.now(), minute = 60000;
const declare = async (actorId, targetClanId, action = 'declare') => {
    const result = await DB.transitionClanWar({ actorId, targetClanId, action });
    if (result.changed) War.accept(result.row);
    return result;
};
const traits = { commitment: 1, assertiveness: 1, caution: 0, ambition: 1 };

function policyChecks() {
    const a = { id: 10, level: 5, autonomous: true, allyId: 0 }, b = { ...a, id: 20, level: 3 };
    const wars = [10, 20].map(toClanId => ({ fromClanId: 30, toClanId }));
    const decide = (clans = [a, b], s = {}) => Policy.review({ clans: [...clans, { id: 30 }], sieges: [], wars, at: start, ...s });
    assert.equal(decide().reason, 'common_threat');
    assert.equal(decide([a, { ...b, traits: { sociability: 0, caution: 1 }, outlook: 'wealth' }]), null);
    assert.equal(decide([a, { ...b, level: 2 }]), null);
    assert.equal(decide([a, { ...b, autonomous: false }]), null);
    assert.equal(decide([a, { ...b, cooldownUntil: start + 1 }]), null);
    assert.equal(decide([a, { ...b, allyId: 900 }]), null, 'existing unmanaged alliance');
    assert.equal(decide(undefined, { sieges: [{ owner: 10, registrations: { 20: 'attacker' } }] }), null);
    assert.equal(decide(undefined, { sieges: [{ owner: 30, registrations: { 10: 'attacker', 20: 'attacker' } }] }), null);
    const group = [a, b].map(c => ({ ...c, allyId: 10, termId: 10 }));
    const third = { ...b, id: 40 };
    const war3 = [...wars, { fromClanId: 30, toClanId: 40 }];
    assert.deepEqual(decide([...group, third], { wars: war3 }).changed, [third]);
    assert.equal(decide([...group, third], { wars: [...war3, { fromClanId: 40, toClanId: 10 }] }), null);
    assert.equal(decide(group, { wars: [] }).quietSince, start, 'a brief peace cannot dissolve the alliance');
    group[1].quietSince = start;
    assert.equal(decide(group).quietSince, 0, 'a new threat renews a dormant commitment');
    assert.equal(decide(group, { wars: [], at: start + Social.DAY * 2 }).reason, 'drift');
    assert.equal(decide([group[1]]).reason, 'founder_lost');
}

async function world() {
    DB.init();
    await DB.execute(["INSERT INTO accounts(username,password) VALUES ('bot_pop_ally','t'),('player','t')"]);
    for (let id = 1; id <= 45; id++) {
        await DB.execute([`INSERT INTO characters(id,username,name,classId,race,level,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ,clanId)
            VALUES (?,?,?,1,0,50,100,100,0,0,0,0,1,1,1,?)`, [id, id === 18 ? 'player' : 'bot_pop_ally', 'Bot' + id, Math.ceil(id / 15) * 10]]);
    }
    await DB.execute(["INSERT INTO clans(id,name,leaderId,level) VALUES (10,'North',1,5),(20,'River',16,4),(30,'South',31,5)"]);
    await DB.execute([`INSERT INTO clan_simulation_clans(clanId,mode,createdAt,updatedAt)
        VALUES (10,'autonomous',0,0),(20,'autonomous',0,0),(30,'autonomous',0,0)`]);
    await Clans.reload();
}

function remember(from, to, type, at, n) {
    let snapshot = social.clans.get(from);
    for (let i = 0; i < n; i++) {
        const key = `${type}:${from}:${i}`;
        snapshot = Social.apply(snapshot, { key, kind: 'character', at, type,
            sourceId: from === 10 ? 1 : 16, targetId: (to === 10 ? 1 : 16) + i,
            clan: { episode: key, sourceClanId: from, targetClanId: to, significant: true,
                responsibility: type === 'killed' ? 'aggression' : 'cooperation' }
        }, at, { targetLeaderId: to === 10 ? 1 : 16 });
    }
    social.accept(snapshot);
}

async function defense(at) {
    const clan = Clans.findById(10);
    const director = new ClanWarDirector({ clans: Clans, war: War, social, database: DB, personaFor: () => ({ traits }),
        parties: { active: () => [] }, now: () => at });
    director.active = true;
    director.autonomous = new Set([10, 20, 30]);
    const loc = { locX: 50000, locY: 15000, locZ: -5000 };
    for (const id of [1, 2, 3, 16, 31]) director.index({ characterId: id, level: 50, classId: id === 2 ? 16 : 1,
        phase: 'hot', activity: 'hunting', accountName: 'bot_pop_ally', spotId: id <= 15 ? 'home' : 'battle', loc,
        stats: { clanId: Math.ceil(id / 15) * 10 }, vitals: { hp: 100, maxHp: 100, mp: 100, maxMp: 100 } }, id);
    assert((await declare(31, 20)).ok);
    const request = (plan = {}, time = at) => Alliance.aidRequest(director, clan, plan, time, traits, [1, 2, 3], new Map());
    assert.equal(request(), null, 'a declaration alone cannot summon another war');
    await DB.execute([`INSERT INTO clan_war_combat(eventKey,fromClanId,toClanId,attackerId,victimId,at,killed)
        VALUES ('ally-rescue',30,20,31,18,?,1)`, [at]]);
    const world = invoke('GameServer/World/World'), spots = invoke('GameServer/Bot/AI/SpotService');
    const registered = world.registeredActorById, visible = world.fetchVisibleUsers, findSpot = spots.findCurrentSpot;
    const body = id => ({ fetchId: () => id, fetchLocX: () => loc.locX, fetchLocY: () => loc.locY, fetchLocZ: () => loc.locZ });
    const scout = { actor: body(16) }, rival = { actor: body(31) };
    try {
        world.registeredActorById = id => id === 16 ? { session: scout, actor: scout.actor } : null;
        world.fetchVisibleUsers = session => session === scout ? [rival] : [];
        spots.findCurrentSpot = () => ({ id: 'battle' });
        await director.review(Clans.findById(20), at);
    } finally { world.registeredActorById = registered; world.fetchVisibleUsers = visible; spots.findCurrentSpot = findSpot; }
    const sighting = director.plans.get(20).intel[0];
    assert.equal(sighting.observerId, 16);
    assert.equal(sighting.spotId, 'battle');
    assert.equal(request({ ceasefires: { 30: { until: at + minute } } }), null);
    assert.equal(request({}, at + Config.lossWindowMs), null);
    const queued = request();
    assert(queued.valid());
    assert((await declare(31, 20, 'withdraw')).ok);
    assert(!queued.valid(), 'assistance follows live war status');
    assert((await declare(31, 20)).ok);
    assert(!queued.valid(), 'a different war cannot inherit an old request');
    const messages = [], original = Clans.onlineSessions;
    Clans.onlineSessions = c => c.id === 20 ? [{ actor: { fetchId: () => 18, fetchName: () => 'Player' },
        dataSendToMe: data => messages.push(data) }] : [];
    try { await director.review(clan, at); } finally { Clans.onlineSessions = original; }
    assert.equal(messages.length, 1);
    assert(messages[0].includes(Buffer.from('Клан River запросил помощь у альянса', 'utf16le')));
    const plan = director.plans.get(10);
    assert.equal(plan.lastDecision.reason, 'alliance_defense');
    assert.equal(plan.lastDecision.requesterId, 20);
    assert.equal(War.view.between(10, 30).status, 'outgoing');
    assert.equal(director.prepareAssembly(clan, plan, at, []).reason, 'no_fresh_intel');
    assert((await declare(31, 10)).ok);
    let ready;
    try {
        world.registeredActorById = id => {
            const actor = { ...body(id), fetchClanId: () => 10, isDead: () => false, fetchIsOnline: () => true };
            return { actor, session: { actor } };
        };
        ready = director.prepareAssembly(clan, plan, at, []);
    } finally { world.registeredActorById = registered; }
    assert.deepEqual(ready.intel, { ...sighting, priority: 70 });
    assert.equal(ready.selected.length, 3);
    assert.equal(plan.intel.length, 0, 'our own scouts have no report');
    assert.deepEqual(Alliance.aidSightings(director, clan, at + Config.intelTtlMs), []);
    return director;
}

async function run() {
    policyChecks();
    await world();
    const first = Alliance.tick(start);
    assert.equal(Alliance.tick(start), first, 'one review in flight');
    assert.equal(await first, null, 'no arbitrary alliance');
    remember(10, 20, 'hunted_together', start, 8);
    remember(20, 10, 'helped_in_combat', start, 3);
    assert.equal(Alliance.tick(start + 1), null);
    assert((await declare(16, 10)).ok);
    assert.equal(await Alliance.tick(start + minute), null, 'war forbids joining even with trust');
    assert((await declare(16, 10, 'withdraw')).ok);
    await DB.execute(['UPDATE clans SET leaderId=18 WHERE id=20']);
    assert.equal(await DB.reviewBotAlliances(start + minute + 1, social, () => ({}), () => assert.fail()), null,
        'the live leader must still be a generated bot');
    await DB.execute(['UPDATE clans SET leaderId=16 WHERE id=20']);
    let proposal;
    const paused = await DB.reviewBotAlliances(start + minute + 2, social, () => ({}), () => assert.fail(), {
        approve(host, guest, group, reason) {
            proposal = [host.id, guest.id, group.length, reason];
            return false;
        }
    });
    assert.equal(paused, null);
    assert.deepEqual(proposal, [10, 20, 1, 'trust']);
    assert.equal((await DB.execute(['SELECT allyId FROM clans WHERE id=10']))[0].allyId, 0,
        'no alliance is written while the leaders are considering it');
    const revision = Clans.membershipRevision();
    const change = await Alliance.tick(start + minute * 2);
    assert.equal(change.reason, 'trust');
    assert(Clans.membershipRevision() > revision);
    assert(Alliance.allied(10, 20));
    assert(!Alliance.allied(10, 0) && !Alliance.allied(10, 30));
    const player = { fetchClanId: () => 20 };
    assert.equal(invoke('GameServer/Network/Response/PledgeHelpers').allyId(player), 10);
    const info = invoke('GameServer/Network/Response').pledgeShowInfoUpdate(Clans.findById(20));
    assert(info.includes(Buffer.from(change.name, 'utf16le')));
    assert.equal((await declare(1, 20)).code, 'same_alliance');
    assert(Policy.opposesAlly({ owner: 20 }, Clans.findById(10), 'attacker', Clans));
    assert(!Policy.opposesAlly({ owner: 20 }, Clans.findById(10), 'defender', Clans));
    assert(invoke('GameServer/Bot/AI/BotPvpRisk').sameClan({ fetchClanId: () => 10 }, player));
    const relation = { ready: true, personal: { trust: -20, hostility: 55, affinity: -10 },
        clanSocial: social.assess({ id: 1 }, { id: 18 }, null, start + minute * 2) };
    assert.equal(relation.clanSocial.sameAlliance, true);
    assert.equal(Revenge.evaluate(relation, { traits }).chance, 0);
    assert.equal(Competition.escalationChance({ traits }, relation), 0);
    assert.equal(Competition.decide({ actor: { partyId: 1 }, peer: { partyId: 2 }, towardPeer: relation,
        towardActor: relation, pressure: 3, willing: [true, true], rng: () => 0 }).action, 'coexist');
    await DB.close();
    DB.init();
    await Clans.reload();
    assert(Alliance.allied(10, 20));
    assert.equal(Clans.findById(20).allyName, change.name);
    const director = await defense(start + minute * 3);
    remember(10, 20, 'killed', start + minute * 4, 4);
    assert.equal((await Alliance.tick(start + minute * 4)).reason, 'hostility');
    assert(!Alliance.allied(10, 20));
    assert.deepEqual(Alliance.aidSightings(director, Clans.findById(10), start + minute * 4), []);
    assert.equal(social.assess({ id: 1 }, { id: 18 }, null, start + minute * 4).sameAlliance, false);
    assert.equal(await DB.reviewBotAlliances(start + minute * 5, new SocialView(), () => ({}), () => assert.fail()), null);
    const later = start + Social.DAY * 2;
    const join = await DB.reviewBotAlliances(later, new SocialView(), () => ({}), c => Clans.publishAlliance(c));
    assert.equal(join.reason, 'common_threat');
    await DB.execute(['DELETE FROM clans WHERE id=10']);
    await Clans.reload();
    assert.equal((await Alliance.tick(later + minute)).reason, 'founder_lost');
    assert.equal(Clans.findById(20).allyId, 0);
    assert.deepEqual(await DB.execute(['SELECT clanId FROM bot_alliance_terms']), [{ clanId: 20 }]);
    console.log('Bot alliances: social formation, war and siege safety, shared intelligence, cooldown and dissolution passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await DB.close(); fs.rmSync(dir, { recursive: true, force: true });
});
