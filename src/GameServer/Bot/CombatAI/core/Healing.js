'use strict';

const HEAL_BELOW = 0.7;
const RAID_TANK_HEAL_BELOW = 0.85;
const RAID_TANK_RESCUE_AT = 0.5;

const EMERGENCY_MISSING = 0.65;

function emergency(missingHp, maxHp) {
    return missingHp / Math.max(1, maxHp) >= EMERGENCY_MISSING;
}

// Compare useful healing, not nominal spell power. Periodic healing is
// valuable upkeep, but cannot substitute for a fast rescue at critical HP.
function score({ missingHp, maxHp, power, cost, castMs, periodic = false, ticks = 1, recipients = 1 }) {
    const urgent = emergency(missingHp, maxHp);
    const useful = Math.min(missingHp, Math.max(0, power) * (periodic && !urgent ? ticks : 1));
    if (urgent) return useful / Math.max(250, castMs) * (periodic ? 0.1 : 1);
    return useful * Math.max(1, recipients) / Math.max(1, cost) / (1 + Math.max(0, castMs) / 10000);
}

module.exports = { HEAL_BELOW, RAID_TANK_HEAL_BELOW, RAID_TANK_RESCUE_AT, emergency, score };
