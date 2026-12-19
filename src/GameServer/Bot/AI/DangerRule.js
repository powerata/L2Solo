'use strict';
// A hot Npc forgets a target this far away (Npc's chase), so a run lasts until then.
const CHASE_BREAK_DISTANCE = 1500;
// One leg of a run, with no pursuer behind it.
const EMERGENCY_RETREAT_DISTANCE = 850;
// A run that opens less than this gap in this time is no escape (FleeingState).
const RETREAT_PROGRESS_MS = 8000;
const MIN_RETREAT_DISTANCE_GAIN = 64;
// Does the bot outrun this threat (hot BotEscapePolicy, every threat)?
function outruns(botSpeed, threatSpeed) {
    return botSpeed > threatSpeed;
}

// The run that shakes a chasing monster off: until the gap reaches the chase's
// end. Null when it opens too slowly to be an escape (hot FleeingState turns
// and defends then).
function chaseMs(botSpeed, threatSpeed = 0) {
    const gain = botSpeed - threatSpeed;
    if (!outruns(botSpeed, threatSpeed) || gain * RETREAT_PROGRESS_MS / 1000 < MIN_RETREAT_DISTANCE_GAIN) return null;
    return CHASE_BREAK_DISTANCE / gain * 1000;
}

// How long a chasing monster keeps a running bot in its reach.
function reachMs(reach, botSpeed, threatSpeed = 0) {
    return reach / (botSpeed - threatSpeed) * 1000;
}

module.exports = { CHASE_BREAK_DISTANCE, EMERGENCY_RETREAT_DISTANCE,
    RETREAT_PROGRESS_MS, MIN_RETREAT_DISTANCE_GAIN, outruns, chaseMs, reachMs };
