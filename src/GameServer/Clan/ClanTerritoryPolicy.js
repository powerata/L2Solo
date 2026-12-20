'use strict';
const STALE_MS = 120000;
const WARNING_MS = 20000;

// Do not mobilize the clan for every passer-by. A stronger group fights
// locally first. Sustained resistance or a refused fight calls for help.
function assistance(camp, at) {
    if (!camp.rivals) return 0;
    if (camp.rivals > camp.members) return camp.rivals - camp.members + 1;
    return camp.outmatched || at - camp.contestedAt >= 60000 ? 1 : 0;
}

function close(a, b) {
    return !!a && !!b && Math.hypot(a.locX - b.locX, a.locY - b.locY) <= 900 && Math.abs(a.locZ - b.locZ) <= 200;
}

module.exports = { assistance, close, STALE_MS, WARNING_MS };
