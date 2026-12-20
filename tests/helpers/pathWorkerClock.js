'use strict';

// Drive the real worker across slice boundaries independently of machine
// speed. Only the worker sees this clock. A short job still fits one slice.
const { parentPort, workerData } = require('node:worker_threads');
if (workerData.cancelAfterSlice) {
    let cancelFlag;
    parentPort.on('message', ({ cancelBuffer }) => {
        cancelFlag = cancelBuffer && new Int32Array(cancelBuffer);
    });
    const schedule = setImmediate;
    global.setImmediate = (resume, ...args) => {
        if (cancelFlag) Atomics.store(cancelFlag, 0, 1);
        return schedule(resume, ...args);
    };
}
require('../../src/GameServer/Geodata/PathfindingWorker');
let now = 0;
performance.now = () => (now += 5);
