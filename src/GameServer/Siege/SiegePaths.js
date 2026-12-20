'use strict';

const Geo = require('../Geodata/GeodataEngine');
const Pool = require('../Geodata/PathfindingWorkerPool');
const Barriers = require('./Barriers');
const { CASTLES } = require('./Rules');

const MAX_LEGS = 512;
const transient = new Set(['QUEUE_FULL', 'PATH_PREEMPTED', 'PATH_TIMEOUT', 'POOL_SHUTDOWN', 'STALE_PATH']);

function revision() {
    return [Geo.navigationRevision, ...CASTLES.map(castle => Barriers.closedMask(castle.id))].join(':');
}

// Siege AI polls on its next turn. Undefined means pending, null means the
// search finished without a route. A worker callback never moves an actor.
// The exact start, goal and current gates are checked again by each caller.
class SiegePaths {
    constructor(pool) {
        this.pool = pool;
        this.legs = new Map();
    }

    probe(from, to, maxNodes) {
        const coords = [from.locX, from.locY, from.locZ, to.locX, to.locY, to.locZ];
        if (Geo.canWalkStraight(...coords, true)) return [from, to];
        // Standalone route planning without a running server, as in BotDefense.
        if (!this.pool.started) return Geo.findPath(...coords, maxNodes);
        const version = revision();
        if (this.version !== version) {
            this.legs.clear();
            this.version = version;
        }
        const key = [...coords, maxNodes].join(':');
        const held = this.legs.get(key);
        if (held && held.until > Date.now()) return held.path;
        if (held) this.legs.delete(key);
        if (this.legs.size >= MAX_LEGS) this.legs.delete(this.legs.keys().next().value);
        const leg = { until: Infinity };
        this.legs.set(key, leg);
        this.pool.request({
            startX: from.locX, startY: from.locY, startZ: from.locZ,
            endX: to.locX, endY: to.locY, endZ: to.locZ, maxNodes
        }, { priority: 25, timeoutMs: 12000 }).then(path => {
            if (this.legs.get(key) !== leg) return;
            if (version !== revision()) {
                this.legs.delete(key);
                return;
            }
            leg.path = path || null;
            leg.until = Date.now() + (path ? 5000 : 1000);
        }).catch(error => {
            if (this.legs.get(key) === leg) this.legs.delete(key);
            if (!transient.has(error.code)) invoke('FailureLog').note('siege.path', error);
        });
        return undefined;
    }
}

module.exports = new SiegePaths(Pool);
module.exports.SiegePaths = SiegePaths;
