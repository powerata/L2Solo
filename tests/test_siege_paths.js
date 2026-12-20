'use strict';

const assert = require('node:assert/strict');
require('../src/Global');
const Geo = invoke('GameServer/Geodata/GeodataEngine');
const { SiegePaths } = require('../src/GameServer/Siege/SiegePaths');
const Barriers = require('../src/GameServer/Siege/Barriers');
const { GLUDIO } = require('../src/GameServer/Siege/Rules');

async function checkMarch(paths, jobs, drain) {
    const service = require('../src/GameServer/Siege/SiegePaths');
    const travel = require('../src/GameServer/Siege/BotSiegeTravel');
    const profile = require('../src/GameServer/Siege/BotSiegeProfiles').profileFor(GLUDIO.id);
    const start = { locX: 81608, locY: 56424, locZ: -1544 };
    const session = {};
    let order;
    const walker = {
        fetchLocX: () => start.locX, fetchLocY: () => start.locY, fetchLocZ: () => start.locZ,
        state: { fetchCombats: () => false, fetchTowards: () => false, fetchSeated: () => false },
        backpack: { fetchItemFromSelfId: id => id === 57 ? { fetchAmount: () => 100000 } : null },
        moveTo: command => { order = command; }
    };
    const tick = () => travel.returnToCamp(session, walker, profile.camp, {}, profile);
    const original = service.pool;
    try {
        service.pool = paths.pool;
        const before = jobs.length;
        assert(tick() && tick());
        assert.equal(jobs.length, before + 1);
        assert.equal(order, undefined);
        const job = jobs.at(-1);
        const { endX, endY, endZ } = job.request;
        const end = { locX: endX, locY: endY, locZ: endZ };
        job.resolve([start, end]);
        await drain();
        assert.equal(order, undefined, 'a completed probe cannot start movement on its own');
        assert(tick());
        assert.deepEqual(order.to, end);
        assert.equal(order.exactRouteLeg, true);
    } finally { service.pool = original; }
}

async function run() {
    const jobs = [];
    const paths = new SiegePaths({
        started: true,
        request(request, options) {
            return new Promise((resolve, reject) => jobs.push({ request, options, resolve, reject }));
        }
    });
    const a = { locX: 8, locY: 72, locZ: 0 };
    const b = { locX: 120, locY: 152, locZ: 8 };
    const route = [a, { ...a, locX: b.locX }, b];
    const poll = () => paths.probe(a, b, 18000);
    const drain = () => new Promise(resolve => setImmediate(resolve));
    const { canWalkStraight, findPath } = Geo;
    try {
        Geo.findPath = () => assert.fail('heavy siege probe ran on the main thread');
        Geo.canWalkStraight = () => true;
        assert.deepEqual(poll(), [a, b]);
        assert.equal(jobs.length, 0);
        Geo.canWalkStraight = () => false;
        assert.equal(poll(), undefined);
        assert.equal(poll(), undefined);
        assert.equal(jobs.length, 1, 'same unresolved leg shares a worker request');
        assert.equal(jobs[0].request.maxNodes, 18000);
        assert(jobs[0].options.priority < 100);
        Barriers.setClosed(GLUDIO.id, new Set([GLUDIO.doors[0].id]));
        jobs[0].resolve(route);
        await drain();
        assert.equal(poll(), undefined, 'gate closure invalidates an in-flight answer');
        jobs[1].reject(Object.assign(new Error('busy'), { code: 'QUEUE_FULL' }));
        await drain();
        assert.equal(poll(), undefined, 'backpressure does not rule out a route');
        jobs[2].resolve(route);
        await drain();
        assert.deepEqual(poll(), route);
        assert.equal(paths.probe({ ...a, locZ: 48 }, b, 18000), undefined);
        assert.equal(paths.probe(a, b, 100000), undefined);
        assert.equal(jobs.length, 5, 'floor and budget are part of the key');
        jobs[3].resolve(null);
        jobs[4].resolve(null);
        await drain();
        assert.equal(paths.probe(a, b, 100000), null);
        Barriers.setClosed(GLUDIO.id, new Set());
        assert.equal(poll(), undefined, 'a newly opened gate invalidates old paths');
        jobs[5].resolve(route);
        await drain();
        await checkMarch(paths, jobs, drain);
    } finally {
        Barriers.setClosed(GLUDIO.id, new Set());
        Object.assign(Geo, { canWalkStraight, findPath });
    }
}

run().then(() => console.log('Siege path checks passed')).catch(error => { console.error(error); process.exitCode = 1; });
