'use strict';

const Roles = require('../AI/BotRoles');
const Professions = require('./profiles/Professions');

function forActor(actor, options) {
    const id = Roles.classIdOf(actor) ?? actor?.template?.classId;
    return Professions.actions(id == null || id === '' ? null : Number(id), options);
}

function allows(actor, action, options) {
    return forActor(actor, options).includes(action);
}

module.exports = { forActor, allows };
