'use strict';
// Read a saved world through a read-only connection; the economy worker
// builds an actor decision, then main freshly builds exactly that input.
// Usage: L2NODE_CONFIG_FILE=config/default.ini node scripts/decision-parity.js <world-copy.sqlite> [300]
const path = require('node:path'), fs = require('node:fs'), assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
require('../src/Global');
const SavedStats = require('../src/GameServer/Bot/SavedStats');
const InventorySummary = require('../src/GameServer/Bot/Population/InventorySummary');
const { profiles: spots } = require('./generate-spot-table').buildCatalogue();
const Economy = invoke('GameServer/Bot/Economy/EconomyContext');
const Decision = require('../src/GameServer/Bot/Population/ColdEconomyDecision');
const Protocol = require('../src/GameServer/Bot/Population/EconomyProtocol');
const { npcPlanningCatalogRows } = require('../src/GameServer/Bot/Population/EconomyCoordinator');
const root = path.resolve(__dirname, '..'), workerPath = root + '/src/GameServer/Bot/Population/EconomyWorker.js';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const rows = db.prepare("SELECT * FROM bot_life_state WHERE phase='hot' ORDER BY characterId LIMIT ?").all(Number(process.argv[3] || 300));
assert(rows.length >= 300, 'parity requires at least 300 live actor states');
const states = rows.map(row => ({ characterId: row.characterId, name: row.characterName, level: row.level, exp: row.exp,
    sp: row.sp, adena: row.adena, phase: row.phase, activity: row.activity, currentRegion: row.currentRegion,
    spotId: row.spotId, updatedAt: row.updatedAt, loc: { locX: row.locX, locY: row.locY, locZ: row.locZ },
    vitals: { hp: row.hp, maxHp: row.maxHp, mp: row.mp, maxMp: row.maxMp },
    timing: { lastResolvedAt: row.lastResolvedAt },
    simulation: { revision: row.simulationRevision || 0 },
    party: row.partyId ? { partyId: row.partyId } : null, stats: SavedStats.merge(row.statsJson, row.mindJson), inventory: InventorySummary.read(row.inventorySummary) }));
db.close();
// Both planners see the same hunters. A saved world is never joined to the current process's live registry.
const { SpotOccupancyIndex } = require('../src/GameServer/Bot/Population/SpotOccupancyIndex');
const occupancy = new SpotOccupancyIndex();
for (const state of states) occupancy.update(state);
invoke('GameServer/Bot/Population/SpotProfiles').useOccupancy(() => occupancy);
const catalog = npcPlanningCatalogRows();
const board = new (invoke('GameServer/AfkTrade/BoardIndex').BoardIndex)({ exchange: invoke('GameServer/Bot/Population/PopulationConfig').globalMarket });
invoke('GameServer/Bot/Economy/MarketCounters').useSpots(() => spots);
invoke('GameServer/Bot/Economy/BotMarketPricing').useNpcOfferSnapshot(catalog);
Economy.configure({ planning: true, board: () => board, spots: () => spots, memory: () => null });
const epoch = 'decision-parity';
const observer = String.raw`
module.exports.decisionOracle = async ids => {
    const Economy = invoke('GameServer/Bot/Economy/EconomyContext');
    const result = [];
    for (const id of ids) {
        const state = projection.states.get(id).state, timestamp = Number(state.updatedAt || 1e12) + 1;
        const seen = structuredClone(state), begin = performance.now();
        const routeRows = await occupationFor(state, timestamp, {}, 'wish');
        // Initial publication can warm this actor's plan. Both readers must
        // rebuild from the input, without carrying forward a prior decision.
        Economy.forget(id);
        const built = Economy.forState(state, { timestamp, routeRows, board: boardIndex, spots: planningSpots, memory: null, sourceReady: true, decide: true, caller: 'parity' });
        const start = performance.now();
        const decision = ColdEconomyDecision.capture(built, state);
        const command = id === workerData.contractId ? DecisionEvents.nearFields(built, state) : null;
        result.push({ id, seen, timestamp, routeRows, decision, fullKeys: Object.keys(built.statsPacket),
            commandKeys: command ? Object.keys(command.statsPacket) : null,
            captureMs: performance.now() - start, buildMs: start - begin });
    }
    return result;
};`;
const wrapper = String.raw`
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const loaded = new Module(workerData.workerPath, module);
loaded.filename = workerData.workerPath; loaded.paths = Module._nodeModulePaths(path.dirname(workerData.workerPath));
loaded._compile(fs.readFileSync(workerData.workerPath, 'utf8') + workerData.observer, workerData.workerPath);
parentPort.on('message', message => {
    if (!message.decisionOracle) return;
    loaded.exports.decisionOracle(message.decisionOracle).then(value => parentPort.postMessage({ oracleId: message.msgId, value }))
        .catch(error => parentPort.postMessage({ oracleId: message.msgId, error: error.stack }));
});`;
(async () => {
    const worker = new Worker(wrapper, { eval: true, workerData: { workerPath, observer, workerEpoch: epoch, contractId: states[0].characterId } });
    const messages = []; let fault;
    worker.on('message', message => messages.push(message)); worker.on('error', error => { fault = error; });
    const wait = async predicate => { const deadline = Date.now() + 60000;
        while (!messages.some(predicate)) { if (fault) throw fault; const rejected = messages.find(message => message.type === 'fault'); if (rejected) throw Error(JSON.stringify(rejected)); if (Date.now() > deadline) throw Error('native parity worker timeout');
            await new Promise(resolve => setTimeout(resolve, 10)); } return messages.find(predicate); };
    const send = (type, payload, msgId) => worker.postMessage(Protocol.envelope(type, epoch, payload, msgId));
    let leafEqual = 0, watchEqual = 0, usefulEqual = 0, captureMs = [], buildMs = [], crafters = 0;
    const mismatches = []; let commandContracts = 0;
    try {
        await wait(message => message.type === 'ready' && message.payload.phase === 'loaded');
        for (let at = 0; at < catalog.length; at += Protocol.MAX_BATCH) send('catalog_page', { catalog: 'npc_offers',
            rows: catalog.slice(at, at + Protocol.MAX_BATCH), done: at + Protocol.MAX_BATCH >= catalog.length });
        for (let at = 0; at < spots.length; at += Protocol.MAX_BATCH) send('catalog_page', { catalog: 'spots', rows: spots.slice(at, at + Protocol.MAX_BATCH) });
        send('init', { config: {} }, 'init');
        await wait(message => message.type === 'ready' && message.payload.phase === 'running');
        send('table_page', { tables: ['board', 'market'].map(name =>
            ({ name, from: null, to: 0, full: true, rows: [], removed: [], last: true })) }, 'mirrors');
        for (let at = 0; at < states.length; at += 4) send('snapshot_page', { rows: states.slice(at, at + 4)
            .map(state => ({ state })), ack: true }, 'state-' + at);
        await wait(message => message.type === 'ready' && message.msgId === 'state-' + (Math.floor((states.length - 1) / 4) * 4));
        console.log('native states loaded', states.length);
        for (let at = 0; at < states.length; at += 20) {
            const msgId = 'oracle-' + at;
            const ids = states.slice(at, at + 20).map(state => state.characterId);
            worker.postMessage({ ...Protocol.envelope('diagnostics_resync', epoch, {}, msgId), decisionOracle: ids });
            const response = await wait(message => message.oracleId === msgId); if (response.error) throw Error(response.error);
            for (const row of response.value) {
                if (row.commandKeys) { assert.deepEqual(row.commandKeys.sort(), row.fullKeys.sort()); commandContracts++; }
                const workerDecision = Decision.compact(row.decision), fresh = Economy.forState(row.seen, { timestamp: row.timestamp,
                    board, routeRows: row.routeRows, spots, memory: null, sourceReady: true, decide: true, caller: 'parity' });
                const mainDecision = Decision.capture(fresh, row.seen);
                const leaf = value => [value?.activity ?? null, value?.spotId ?? null, value?.npcId ?? null];
                const checks = [JSON.stringify(leaf(workerDecision.activity)) === JSON.stringify(leaf(mainDecision.activity)),
                    JSON.stringify(workerDecision.watch) === JSON.stringify(mainDecision.watch),
                    JSON.stringify([...workerDecision.usefulness]) === JSON.stringify([...mainDecision.usefulness])];
                leafEqual += +checks[0]; watchEqual += +checks[1]; usefulEqual += +checks[2];
                if (row.seen.stats?.workshop?.entries?.length) crafters++;
                captureMs.push(row.captureMs); buildMs.push(row.buildMs);
                if (!checks.every(Boolean)) mismatches.push({ id: row.id, checks, worker: leaf(workerDecision.activity), main: leaf(mainDecision.activity),
                    workerWatch: workerDecision.watch, mainWatch: mainDecision.watch });
            }
        }
        const p95 = rows => rows.sort((a, b) => a - b)[Math.floor(rows.length * .95)];
        console.log(JSON.stringify({ bots: states.length, nativeCrafters: crafters, leafEqual, watchEqual, usefulEqual,
            commandContracts, captureP95Ms: p95(captureMs), buildP95Ms: p95(buildMs), mismatches: mismatches.slice(0, 10),
            inputs: 'native saved states, native NPC/spot catalogs, same empty board and counter mirrors' }, null, 2));
        assert.equal(commandContracts, 1); assert.equal(leafEqual, states.length); assert.equal(watchEqual, states.length); assert.equal(usefulEqual, states.length);
    } finally { await worker.terminate(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
