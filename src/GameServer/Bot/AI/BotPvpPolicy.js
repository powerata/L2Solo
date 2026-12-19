// C4 PvP preferences. Shared with the population worker, so keep actor
// movement, world lookups and live effect storage out of this module.
const Roles = require('./BotRoles');
const { isCasterSupport } = require('../CombatAI/profiles/ProfessionRules');

function supportOnly(actor) {
    return isCasterSupport(Roles.classIdOf(actor));
}

module.exports = { supportOnly };
