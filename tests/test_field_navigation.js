'use strict';

const assert = require('node:assert/strict');
require('../src/Global');
const Geo = invoke('GameServer/Geodata/GeodataEngine');
const { FieldNavigation, partyOf } = invoke('GameServer/Bot/AI/FieldNavigation');
const { visible, distance } = invoke('GameServer/Geodata/TownPathCorridor');
const moveTo = invoke('GameServer/Actor/Generics/MoveTo');

// One L2J region of flat blocks, with four solid complex blocks in its
// middle. Both ends are reachable around either end of the wall.
const bytes = Buffer.alloc(65536 * 3 + 4 * 126);
let offset = 0;
for (let x = 0; x < 256; x++) for (let y = 0; y < 256; y++) {
    if (x === 128 && y >= 126 && y < 130) { bytes[offset] = 1; offset += 129; }
    else offset += 3;
}
Geo.regions['20_18'] = bytes;
Geo.index_20_18 = Geo.buildOffsetIndex(bytes);
const point = (x, y) => ({ locX: x * 16 + 8, locY: y * 16 + 8, locZ: 0 });
const from = point(1003, 1027), to = point(1052, 1027);
const request = (a = from, b = to) => ({
    startX: a.locX, startY: a.locY, startZ: a.locZ,
    endX: b.locX, endY: b.locY, endZ: b.locZ, party: partyOf({ hotBackgroundPartyId: 7 })
});
const find = (r) => Geo.findPath(r.startX, r.startY, r.startZ, r.endX, r.endY, r.endZ, r.maxNodes, r);
const check = (path, a, b) => {
    assert.deepEqual(path[0], a);
    assert.deepEqual(path.at(-1), b);
    for (let i = 1; i < path.length; i++) assert(visible(path[i - 1], path[i]));
};

async function run() {
    assert(!visible(from, to));
    const clear = point(1003, 1200);
    const direct = Geo.findPathSteps(from.locX, from.locY, 0, clear.locX, clear.locY, 0);
    direct.next();
    // A* would yield again at its 128th expansion on this 173-cell walk.
    assert.deepEqual(direct.next(), { done: true, value: [from, clear] });
    const radius = find({ ...request(from, clear), goalRadius: 64 });
    assert.equal(distance(radius.at(-1), clear), 64, 'a radius search must still stop short');
    const turns = find({ ...request(from, point(1010, 1040)), preserveTurns: true });
    assert(turns.length >= 3, 'a siege retry must preserve its axis turns');

    // Pause after the first 128 expansions. The second search must not
    // overwrite the heap or parents of a suspended generator.
    const expected = find(request());
    const pause = () => {
        const it = Geo.findPathSteps(from.locX, from.locY, 0, to.locX, to.locY, 0);
        assert(!it.next().done && !it.next().done);
        return it;
    };
    const paused = pause();
    const cancelled = pause();
    cancelled.return();
    check(find(request(to, from)), to, from);
    let result;
    do { result = paused.next(); } while (!result.done);
    assert.deepEqual(result.value, expected);
    const { cellKey } = invoke('GameServer/Geodata/PathSearch');
    const cells = [[0, 0, 0], [0, 0, 48], [-1, 0, 0], [0, -1, 0], [32767, 32767, 32767],
        [-32768, -32768, -32768], [32768, 0, 0], [-32768, 1, 0], [0, 0, 0.5]];
    assert.equal(new Set(cells.map(cell => cellKey(...cell))).size, cells.length);

    // Two floors closer than the normal step tolerance. Walking in from
    // below lands under the platform, never on the requested upper layer.
    const getCell = Geo.getCellData;
    const upper = { ...point(1007, 1027), locZ: 48 };
    try {
        Geo.getCellData = (x, y, z) => x === upper.locX && y === upper.locY
            ? { nswe: 15, z: z > 24 ? 48 : 0 } : getCell.call(Geo, x, y, z);
        assert(visible(from, upper));
        assert.equal(find({ ...request(from, upper), maxNodes: 16 }), null);
    } finally { Geo.getCellData = getCell; }

    const original = Geo.findPath;
    let searches = 0;
    Geo.findPath = function (...args) { searches++; return original.apply(this, args); };
    const nav = new FieldNavigation();
    const first = nav.find(request());
    check(first, from, to);
    const member = point(994, 1027), slot = point(1049, 1027);
    const shared = nav.find(request(member, slot));
    check(shared, member, slot);
    assert.equal(searches, 1, 'formation offsets across tiles use the same path');
    first[1].locX = -1;
    check(nav.find(request()), from, to);
    assert.equal(searches, 1, 'a caller cannot mutate the cached waypoints');

    const opposite = point(1003, 1012);
    check(nav.find(request(opposite)), opposite, to);
    assert.equal(searches, 2, 'a member nearer the opposite opening takes its own shorter path');
    const solo = { ...request(), party: null };
    check(nav.find(solo), from, to);
    check(nav.find({ ...solo, startX: from.locX + 16 }), point(1004, 1027), to);
    assert.equal(searches, 3, 'nearby independent bots reuse field routes too');
    Geo.navigationRevision = 1;
    nav.find(solo);
    assert.equal(searches, 4, 'a new geometry revision invalidates a field route');
    const blocked = { ...solo, maxNodes: 1 };
    assert.equal(nav.find(blocked), null);
    assert.equal(nav.find(blocked), null);
    assert.equal(searches, 6, 'a budget miss is not a negative cache entry');

    const workers = new FieldNavigation({ request: r => Promise.resolve(find(r)), cancel() {} });
    const pending = workers.request(request(), { key: 'bot:1' }).catch(error => error.code);
    const second = workers.request(request(member, slot), { key: 'bot:2' });
    workers.cancel('bot:1');
    assert.equal(await pending, 'STALE_PATH');
    check(await second, member, slot);
    assert.equal(searches, 7, 'a cancelled party member must not cancel the others');
    await workers.request({ ...request(), startZ: 128 }, { key: 'bot:3' });
    assert.equal(searches, 8, 'an actor on another floor needs its own request');
    const range = { ...request(), goalRadius: 48 };
    const stop = await workers.request(range, { key: 'bot:4' });
    const another = await workers.request({ ...range, startX: from.locX + 16 }, { key: 'bot:5' });
    assert.deepEqual(another.at(-1), stop.at(-1));
    assert(distance(another.at(-1), to) > 0 && distance(another.at(-1), to) <= 48);
    assert.deepEqual(nav.find(range).at(-1), stop.at(-1), 'both search modes respect the stopping radius');

    // At most eight deliveries run in one turn. Movement of the first bot
    // can modify its waypoints before the ninth bot receives the result.
    const batch = new FieldNavigation({ request: r => Promise.resolve(find(r)), cancel() {} });
    const members = Array.from({ length: 9 }, (_, i) => batch.request(request(), { key: `party:${i}` }));
    const leaderRoute = await members[0];
    const waypoint = { ...leaderRoute[1] };
    leaderRoute[1].locX = -1;
    for (const route of (await Promise.all(members)).slice(1)) assert.deepEqual(route[1], waypoint);

    // Simulate a newly closed gate in the middle of the cached walk.
    const barriers = invoke('GameServer/Siege/Barriers');
    const originalBlocks = barriers.blocks;
    try {
        const before = searches;
        const gateX = 1028 * 16;
        barriers.blocks = (x, y, z, tx) => (x < gateX) !== (tx < gateX);
        assert(visible(stop[0], stop[1]) && visible(stop.at(-2), stop.at(-1)), 'the gate only blocks an interior leg');
        assert.equal(await workers.request(range, { key: 'bot:6' }), null);
        assert.equal(searches, before + 1, 'stale segments require a fresh exact search');
        invoke('GameServer/World/World').user = { sessions: [] };
        const session = { accountId: 'bot_preview', plan: 'pk_hunting' };
        const preview = moveTo(session, {}, { from, to, previewOnly: true });
        assert.equal(preview.routeUsable, false);
        assert.equal(searches, before + 2, 'the unchanged fallback target must not repeat A*');
    } finally {
        barriers.blocks = originalBlocks;
        Geo.findPath = original;
    }
}

run().then(() => console.log('Field navigation checks passed')).catch(error => { console.error(error); process.exitCode = 1; });
