'use strict';
const CONTROL = 50;
const STALE_MS = 120000;
const WARNING_MS = 20000;

// Compare grounds the clan actually hunts. Production (mobs/hour) and reward
// level proxy income. Crowd matters most to a clan seeking valuable rivals.
function interest({ spot, members, rivals, occupants }, outlook) {
    const production = (spot.npcEntries || []).reduce((n, entry) => n + (Number(entry.production) || 0), 0);
    const supply = Math.log2(1 + (production || Number(spot.density) || 1));
    const level = Number(spot.avgLevel || spot.minLevel || 1);
    const yieldScore = supply + Math.log2(1 + level);
    const crowd = Math.min(6, occupants / members);
    switch (outlook) {
        case 'domination': return yieldScore + members * 2 + Math.min(3, rivals) - crowd / 2;
        case 'wealth': return yieldScore * 2 + members - crowd * 2;
        case 'progress': return supply + level / 4 + members - crowd;
        default: return yieldScore + members * 3 - crowd * 2;
    }
}

// One point per second at even odds. A large defending party builds control
// sooner. No credit for time the director could not observe.
function control(previous, at, members, rivals) {
    if (!previous || at - previous.updatedAt > STALE_MS) return members ? 1 : 0;
    const seconds = Math.max(0, at - previous.updatedAt) / 1000;
    const rate = Math.max(0.5, Math.min(2, members / Math.max(1, rivals)));
    return Math.max(0, Math.min(100, previous.control + (members
        ? Math.min(30, seconds) * rate : -seconds)));
}

function close(a, b) {
    return !!a && !!b && Math.hypot(a.locX - b.locX, a.locY - b.locY) <= 900 && Math.abs(a.locZ - b.locZ) <= 200;
}

module.exports = { interest, control, close, CONTROL, STALE_MS, WARNING_MS };
