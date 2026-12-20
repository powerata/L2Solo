const assert = require('node:assert/strict');

require('../src/Global');

const Hot = invoke('GameServer/Bot/AI/HotBackgroundParty');
const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
const World = invoke('GameServer/World/World');
const Awareness = invoke('GameServer/Bot/AI/PartyAwareness');
const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const RaidSafety = invoke('GameServer/Bot/AI/BotRaidSafety');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const PvpTactics = invoke('GameServer/Bot/AI/BotPvpTactics');
const Live = invoke('GameServer/Bot/CombatAI/LiveCombat');
const Effects = invoke('GameServer/Effects/EffectStore');
const Skill = invoke('GameServer/Model/Skill');
const restores = [];
function patch(object, key, value) {
    const previous = object[key];
    restores.push(() => { object[key] = previous; });
    object[key] = value;
}

const skill = selfId => new Skill({ selfId, level: 1, passive: false, mp: 10, distance: 600 });

function actor(id, role, kind = null) {
    const value = {
        role,
        casting: false,
        selected: null,
        fetchId: () => id,
        fetchSelfId: () => id,
        fetchLevel: () => 50,
        fetchMostHated: () => null,
        fetchClassId: () => kind ? undefined : value.classId ?? ( value.role === 'healer' ? 30 :
            value.role === 'mage' ? 12 : value.role === 'tank' ? 5 : id === 4 ? 34 : 2),
        fetchKind: () => kind,
        fetchLocX: () => 0,
        fetchLocY: () => 0,
        fetchLocZ: () => 0,
        fetchHp: () => 100,
        fetchMaxHp: () => 100,
        fetchMp: () => 100,
        fetchMaxMp: () => 100,
        fetchIsOnline: () => true,
        fetchDestId() { return this.destId; },
        isDead: () => false,
        select({ id: selectedId }) { this.selected = selectedId; },
        unselect() { this.selected = null; },
        state: {
            fetchCasts: () => value.casting,
            setCasts: (casting) => { value.casting = casting; },
            fetchHits: () => !!value.hitting,
            fetchTowards: () => false,
            fetchSeated: () => !!value.seated,
            setSeated(next) { value.seated = next; },
            fetchAnimated: () => !!value.animated,
            setAnimated(next) { value.animated = next; },
            fetchDead: () => false
        },
        automation: { abortAll() {}, replenishVitals() {} },
        attack: {
            abortCast(_session, member) {
                member.casting = false;
                member.castAborted = true;
                return true;
            },
            clearTimers() {},
            resetQueuedEvent() {}
        },
        skillset: { skills: [], fetchSkill(id) { return this.skills.find(skill => skill.fetchSelfId() === id); } }
    };
    return value;
}

try {
    const tank = actor(1, 'tank');
    const offTank = actor(5, 'tank');
    const damage = actor(2, 'dps');
    const controller = actor(3, 'mage');
    const debuffer = actor(4, 'dps');
    const sessions = [tank, offTank, damage, controller, debuffer].map((member) => ({
        actor: member, botSession: true,
        accountId: `bot_hot_raid_${member.fetchId()}`,
        fetchAccountId() { return this.accountId; },
        hotBackgroundPartyId: 'raid-party',
        dataSendToOthers() {},
        dataSendToMeAndOthers() {}
    }));
    const owner = sessions[0];
    const party = {
        partyId: 'raid-party',
        leaderId: tank.fetchId(),
        memberIds: sessions.map((session) => session.actor.fetchId()),
        status: 'hot',
        stats: { objective: { sourceKind: 'raid', raidBossTemplateId: 9000, npcId: 9000 } }
    };
    // Real raid bosses use kind `Boss`, not `Monster`.  Keeping the production
    // kind here prevents the hot party from silently falling back to field
    // farming when it reaches its objective.
    const boss = actor(900, null, 'Boss');
    boss.destId = damage.fetchId();
    const fieldMob = actor(899, null, 'Monster');
    const focusMinion = actor(901, null, 'Monster');
    const controlledMinion = actor(902, null, 'Monster');
    tank.skillset.skills = [skill(28)];
    offTank.skillset.skills = [skill(28)];
    controller.skillset.skills = [skill(1069)];
    debuffer.skillset.skills = [skill(1160)];
    const plan = {
        boss,
        minions: [focusMinion, controlledMinion],
        focusMinion,
        controlTargets: [controlledMinion]
    };

    patch(Parties, 'find', () => party);
    patch(World, 'user', { sessions: [], revision: 0 });
    sessions.forEach(session => World.insertUser(session));
    patch(World, 'fetchNpcsInRadius', () => [boss]);
    let incoming = boss;
    patch(Awareness, 'npcThreateningActor', () => incoming);
    patch(Restrictions, 'canUseBasicAction', () => true);
    let canCast = true;
    patch(Restrictions, 'canCast', () => canCast);
    patch(RaidSafety, 'isProtectedRaidEntity', (target) => target !== fieldMob);
    patch(RaidSafety, 'canEngageBotClanRaid', (_session, target) => (
        [boss, focusMinion, controlledMinion].includes(target)
    ));
    patch(invoke('GameServer/Bot/AI/BotHuntingVisibility'), 'canSee', () => true);
    patch(RaidSafety, 'botClanRaidCombatPlan', () => plan);
    patch(Roles, 'inferRole', (member) => member.role);
    patch(PvpTactics, 'stop', () => {});
    patch(Effects, 'impairments', member => member.impairments || {});
    // Observe actual planner decisions at the executor boundary. Other tests
    // drive native melee, spell impact, consumption and experience in SQLite.
    const attacks = [];
    patch(Live, 'submit', (session, _, turn) => {
        if (turn.command?.action === 'basic_attack') attacks.push([session.actor.fetchId(), turn.command.targetId]);
        return true;
    });
    const tick = (session, now) => {
        Hot.tick(session, session.actor, {}, {}, now);
        return session.lastDecision;
    };

    const choose = i => tick(sessions[i], 10000);
    function expect(i, action, target, skillId) {
        const c = choose(i);
        assert.deepEqual([c.action, c.targetId, c.skillId], [action, target.fetchId(), skillId], c.reason);
    }
    incoming = fieldMob;
    expect(2, 'basic_attack', fieldMob);
    incoming = boss;
    const minions = plan.minions;
    plan.minions = [];
    delete boss.destId;
    for (const i of [1, 2]) assert.equal(choose(i).reason, 'wait_for_opener');
    expect(0, 'cast', boss, 28);
    boss.destId = damage.fetchId();
    for (const i of [1, 2]) assert.equal(choose(i).reason, 'wait_for_tank');
    expect(0, 'cast', boss, 28);
    tank.skillReuseUntil = new Map([[28, 30000]]);
    expect(0, 'basic_attack', boss);

    boss.destId = tank.fetchId();
    debuffer.classId = 36;
    debuffer.skillset.skills = [skill(122)];
    expect(4, 'cast', boss, 122);
    debuffer.skillReuseUntil = new Map([[122, 20000]]);
    expect(4, 'basic_attack', boss);
    canCast = false;
    debuffer.casting = true;
    expect(4, 'basic_attack', boss);
    assert(debuffer.castAborted, 'a stale cast cannot immobilize a silenced fighter');
    canCast = true;

    plan.minions = minions;
    focusMinion.destId = controlledMinion.destId = tank.fetchId();
    expect(0, 'basic_attack', boss);
    for (const i of [1, 2]) expect(i, 'basic_attack', focusMinion);
    expect(3, 'cast', controlledMinion, 1069);
    focusMinion.destId = damage.fetchId();
    expect(1, 'cast', focusMinion, 28);
    offTank.hitting = true;
    assert.equal(choose(1).reason, 'committed', 'never repeat a pending native weapon cycle');
    offTank.hitting = false;
    offTank.skillReuseUntil = new Map([[28, 30000]]);
    expect(1, 'basic_attack', focusMinion);
    offTank.skillReuseUntil.clear();
    damage.role = 'healer';
    damage.fetchMp = () => 1;
    damage.skillset.skills = [skill(1011)];
    assert.equal(choose(2).action, 'retreat', 'an endangered healer should disengage');
    controlledMinion.destId = debuffer.fetchId();
    expect(1, 'cast', focusMinion, 28);
    Effects.apply(focusMinion, { key: 'sleep', id: 1069, type: 'debuff' });
    expect(1, 'cast', controlledMinion, 28);
    expect(4, 'basic_attack', controlledMinion);
    Effects.remove(focusMinion, 'sleep');
    focusMinion.destId = controlledMinion.destId = tank.fetchId();
    assert.equal(choose(2).action, 'sit');
    damage.seated = true;
    assert.equal(choose(2).reason, 'resting');
    focusMinion.destId = damage.fetchId();
    assert.equal(choose(2).action, 'stand', 'a resting healer stands under attack');
    damage.seated = false;

    controller.role = 'healer';
    controller.skillset.skills = [skill(1013), skill(1011)];
    expect(3, 'cast', damage, 1013);
    tank.fetchHp = () => 84;
    tank.fetchLocX = () => 650;
    expect(3, 'reposition', tank, 1011);
    tank.fetchLocX = () => 550;
    expect(3, 'cast', tank, 1011);
    tank.fetchLocX = () => 0;
    tank.fetchHp = () => 40;
    tank.skillset.skills = [skill(110)];
    expect(0, 'cast', tank, 110);
    tank.fetchHp = () => 100;
    damage.fetchMp = () => 100;
    damage.role = 'dps';
    focusMinion.destId = tank.fetchId();
    debuffer.skillset.skills = [skill(264)];
    debuffer.classId = 21;
    expect(4, 'cast', debuffer, 264);
    expect(2, 'basic_attack', focusMinion);

    for (const session of sessions) session.actor.skillset.skills = [];
    attacks.length = 0;
    sessions[2].hotRaidCasualtyAt = 10006;
    tick(sessions[2], 10006);
    assert.equal(sessions[2].lastDecision.action, 'raid_casualty_out',
        'a tolerated damage casualty must stay out after its town respawn instead of dragging the raid formation');
    assert.equal(attacks.length, 0);

    incoming = null;
    owner.backgroundHuntTarget = boss;
    owner.raidPreparationComplete = false;
    owner.raidPreparationReadyAt = 0;
    tick(sessions[0], 11000);
    assert.equal(owner.raidPreparationReadyAt, 12500,
        'a raid pull must wait through a stable party-wide preparation window');
    assert.equal(owner.backgroundHuntTarget, null,
        'the preparation barrier must clear a prematurely selected raid target');
    assert.equal(attacks.length, 0);
    owner.backgroundHuntTarget = boss;
    owner.nextBackgroundTargetScanAt = 13000;
    tick(sessions[0], 12501);
    assert.equal(owner.raidPreparationComplete, true,
        'the raid may open only after the support plan stays empty for the settle window');

    // A raid admitted with tank/healer/shot forecasts must not be refused by
    // the ordinary no-healing pull estimate when selecting its native target.
    const Matchup = invoke('GameServer/Bot/AI/BotTargetMatchup');
    const Spots = invoke('GameServer/Bot/AI/SpotService');
    const Visibility = invoke('GameServer/Bot/AI/BotHuntingVisibility');
    patch(Matchup, 'actorProfiles', () => []);
    patch(Matchup, 'targetView', () => ({}));
    let ordinaryChecks = 0;
    patch(Matchup, 'pullVerdict', () => { ordinaryChecks++; return { eligible: false }; });
    patch(Spots, 'livePull', () => 1);
    patch(Visibility, 'select', (_owner, _key, _actor, candidates) => ({ candidate: candidates[0], pending: false }));
    patch(Visibility, 'canSee', () => true);
    owner.backgroundHuntTarget = null;
    owner.nextBackgroundTargetScanAt = 0;
    attacks.length = 0;
    tick(owner, 13000);
    assert.deepEqual(attacks.pop(), [tank.fetchId(), boss.fetchId()],
        'an admitted raid must select its boss even when a no-healing hunt estimate refuses it');
    assert.equal(ordinaryChecks, 0);

    const raidObjective = party.stats.objective;
    party.stats.objective = null;
    owner.backgroundHuntTarget = null;
    owner.nextBackgroundTargetScanAt = 0;
    patch(World, 'fetchNpcsInRadius', () => [fieldMob]);
    tick(owner, 15000);
    assert.equal(attacks.length, 0, 'ordinary hunting must retain its survival gate');
    assert(ordinaryChecks > 0);

    party.stats.objective = raidObjective;
    owner.nextBackgroundTargetScanAt = 0;
    const foreignBoss = actor(999, null, 'Boss');
    patch(World, 'fetchNpcsInRadius', () => [foreignBoss]);
    tick(owner, 17000);
    assert.equal(attacks.length, 0, 'the raid estimate cannot authorize another boss');
    for (let count = 0; count < 8; count++) restores.pop()();
    owner.backgroundHuntTarget = boss;

    // Orfen can start at any field point and return there after a lair heal.
    // A raid gathered at the catalogue's first point must find the live boss.
    const beforePursuit = restores.length;
    const Index = invoke('GameServer/World/RaidEntityIndex');
    const moves = [];
    let bossX = 5000;
    patch(Index, 'bossByTemplateId', (_world, id) => id === 12169 ? boss : null);
    patch(boss, 'fetchLocX', () => bossX);
    patch(tank, 'moveTo', data => moves.push(data.to));
    patch(Restrictions, 'canMove', () => true);
    party.stats.objective = { sourceKind: 'raid', raidBossTemplateId: 12169 };
    owner.raidPreparationComplete = true;
    try {
        for (const [lair, x] of [[false, 5000], [true, 11000], [false, 7000]]) {
            boss.grandBossLair = lair;
            bossX = x;
            owner.backgroundHuntTarget = null;
            tick(owner, 20000);
            assert.equal(moves.pop()?.locX, x, 'pursue the authoritative Orfen position at initial spawn, retreat and return');
            assert.equal(owner.lastDecision.action, 'raid_follow_orfen');
        }
    } finally {
        while (restores.length > beforePursuit) restores.pop()();
        party.stats.objective = raidObjective;
        delete boss.grandBossLair;
    }

    // The servitor has its own native attack loop, even while its owner casts.
    const SummonControl = invoke('GameServer/Npc/SummonControl');
    const servitor = {
        controlMode: 'attack', attackTargetId: controlledMinion.fetchId(),
        fetchOwnerId: () => damage.fetchId(), isDead: () => false,
        automation: { scheduleAction() {} }
    };
    patch(SummonControl, 'stop', (_session, pet) => { pet.attackTargetId = null; });
    patch(SummonControl, 'startFollowOwner', (_session, _owner, pet) => { pet.controlMode = 'follow'; });
    damage.summon = servitor;
    damage.casting = true;
    delete sessions[2].hotRaidCasualtyAt;
    controlledMinion.impairments = { disabled: true };
    tick(sessions[2], 12502);
    assert.equal(servitor.controlMode, 'follow',
        'a casting owner must still stop its servitor from breaking control on a non-final add');
    assert.equal(servitor.attackTargetId, null);
    assert.equal(damage.casting, true, 'servitor cleanup must preserve the owner native cast');

    console.log('Hot bot-clan raid tank, focus, control and debuff tactics passed');
} finally {
    restores.reverse().forEach((restore) => restore());
}
