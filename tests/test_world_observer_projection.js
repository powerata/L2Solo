const assert = require('assert');

require('../src/Global');

const Projection = invoke('WorldObserver/WorldObserverProjection');

Projection.clear();
const initial = Projection.reset([
    { id: 1, kind: 'bot', name: 'One', loc: { locX: 10, locY: 20 } },
    { id: 2, kind: 'player', name: 'Two', loc: { locX: 30, locY: 40 } }
]);
assert.strictEqual(initial.revision, 1);
assert.strictEqual(initial.actors.length, 2);

const unchanged = Projection.apply({ upserts: [{ id: 1, kind: 'bot', name: 'One', loc: { locX: 10, locY: 20 } }] });
assert.strictEqual(unchanged.revision, 1, 'identical actors must not advance the world revision');
assert.deepStrictEqual(Projection.changesSince(1), { revision: 1, reset: false, upserts: [], removals: [] });

const changed = Projection.apply({
    upserts: [{ id: 1, kind: 'bot', name: 'One', loc: { locX: 11, locY: 20 } }],
    removals: [{ id: 2, kind: 'player' }]
});
assert.strictEqual(changed.revision, 2);
assert.deepStrictEqual(Projection.changesSince(1), {
    revision: 2,
    reset: false,
    upserts: [{ id: 1, kind: 'bot', name: 'One', loc: { locX: 11, locY: 20 } }],
    removals: [{ id: 2, kind: 'player' }]
});

const reset = Projection.changesSince(0);
assert.strictEqual(reset.reset, true);
assert.deepStrictEqual(reset.actors, [{ id: 1, kind: 'bot', name: 'One', loc: { locX: 11, locY: 20 } }]);

Projection.clear();
console.log('World observer projection checks passed');

// Exercise bootstrap and deltas through the same reducer as the open pages.
(async () => {
    const Database = invoke('Database');
    const Manager = invoke('GameServer/Bot/BotManager');
    const World = invoke('GameServer/World/World');
    const Config = invoke('GameServer/Bot/Population/PopulationConfig');
    const PopulationStatus = invoke('GameServer/Bot/Population/PopulationStatus');
    const Observer = invoke('WorldObserver/WorldObserverServer');
    const State = require('../src/WorldObserver/public/worldState');
    const Pages = require('../src/WorldObserver/public/playerPages');
    const saved = { execute: Database.execute, sessions: Manager.sessions, status: Manager.getBotStatus,
        user: World.user, diagnostics: Config.developerDiagnostics, counts: PopulationStatus.counts };
    const id = 2006912, peer = 2006209;
    const actors = snapshot => snapshot.bots.map(actor => ({ ...actor, kind: 'bot' }));
    const makeSession = (characterId, name, role) => {
        const status = { id: characterId, available: true, name, mode: 'grouped', level: 56, classId: 5,
            loc: { locX: 165269, locY: 51129, locZ: -3904 }, vitals: {}, exp: 100, adena: 500,
            party: { id: 'previous_party', leader: { id, name: 'KROvnik' }, role } };
        return { status, actor: { fetchId: () => characterId, fetchExp: () => status.exp, fetchKarma: () => 0,
            backpack: { fetchItems: () => [], fetchItemFromSelfId: () => ({ fetchAmount: () => status.adena }) } } };
    };
    const first = makeSession(id, 'KROvnik', 'tank'), second = makeSession(peer, 'Vincent', 'healer');
    try {
        Database.execute = async ([sql]) => {
            assert.match(sql, /^SELECT id FROM characters WHERE karma > 0$/,
                'Observer updates must not read full bot rows from SQLite');
            return [];
        };
        World.user = { sessions: [] };
        Config.developerDiagnostics = false;
        PopulationStatus.counts = () => ({ total: 2, parties: 1 });
        Manager.sessions = [first, second, { populationStaging: true, actor: {} }];
        Manager.getBotStatus = session => {
            assert(!session.populationStaging);
            return session.status;
        };
        let snapshot = State.decodeBootstrap(await Observer.worldBootstrap());
        assert.strictEqual(snapshot.bots.length, 2);
        assert(snapshot.bots.every(actor => actor.phase === 'hot'));
        assert.strictEqual(Pages.groupParties(actors(snapshot))[0].members.length, 2);
        let revision = snapshot.revision;

        Object.assign(first.status, { level: 57, exp: 300, adena: 900, mode: 'hunting', party: null,
            loc: { locX: 92467, locY: 67813, locZ: -3664 } });
        Object.assign(second.status, { mode: 'hunting', party: null });
        const changes = await Observer.worldChanges(revision);
        assert.strictEqual(changes.reset, false);
        assert.deepStrictEqual(changes.upserts.map(actor => actor.id).sort(), [peer, id].sort(),
            'all departed members must reach the open page, once per actor');
        snapshot = State.applyChanges(snapshot, changes).snapshot;
        revision = changes.revision;
        const solo = snapshot.bots.find(actor => actor.id === id);
        assert.deepStrictEqual([solo.level, solo.exp, solo.adena, solo.mode, solo.party],
            [57, 300, 900, 'hunting', null]);
        assert.deepStrictEqual(solo.loc, first.status.loc);
        assert.deepStrictEqual(Pages.groupParties(actors(snapshot)), [],
            'a dissolved party must disappear through live deltas');
        const reloaded = State.decodeBootstrap(await Observer.worldBootstrap());
        const withoutNulls = actor => Object.fromEntries(Object.entries(actor).filter(([, value]) => value !== null));
        assert.deepStrictEqual(reloaded.bots.find(actor => actor.id === id), withoutNulls(solo),
            'reloading and the already open directory must agree');
        assert.deepStrictEqual((await Observer.worldChanges(revision)).upserts, [],
            'an unchanged poll must not retransmit actors');

        for (const session of [first, second]) {
            session.status.mode = 'grouped';
            session.status.party = { id: 'next_party', leader: { id: peer, name: 'Vincent' },
                role: session === second ? 'healer' : 'tank' };
        }
        const regrouped = await Observer.worldChanges(revision);
        snapshot = State.applyChanges(snapshot, regrouped).snapshot;
        revision = regrouped.revision;
        const groups = Pages.groupParties(actors(snapshot));
        assert.strictEqual(groups.length, 1);
        assert.strictEqual(groups[0].name, 'Vincent');
        assert.strictEqual(groups[0].members.length, 2);

        first.status.adena = 1234;
        const purchase = await Observer.worldChanges(revision);
        assert.strictEqual(purchase.upserts.find(actor => actor.id === id).adena, 1234);
        Manager.sessions = [second];
        const removed = await Observer.worldChanges(purchase.revision);
        assert.deepStrictEqual(removed.removals, [{ kind: 'bot', id }]);
        console.log('Live population observer bootstrap, parties, inventory and removals passed');
    } finally {
        Database.execute = saved.execute;
        Manager.sessions = saved.sessions;
        Manager.getBotStatus = saved.status;
        World.user = saved.user; Config.developerDiagnostics = saved.diagnostics; PopulationStatus.counts = saved.counts;
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
