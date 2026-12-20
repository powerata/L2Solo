'use strict';

const Facts = require('../../src/GameServer/Bot/CombatAI/input/AttackFacts');
const Engine = require('../../src/GameServer/Bot/CombatAI/CombatEngine');

function decide(offense) {
    return Engine.decide({ offense, allowed: offense.actions });
}

function live(bot, target, role, options) {
    return Facts.liveResult(bot, decide(Facts.live(bot, target, role, options)));
}

function cold(profile, options) {
    return Facts.coldResult(profile, decide(Facts.cold(profile, options)));
}

module.exports = { live, cold, decide };
