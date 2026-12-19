'use strict';

// A successful chase may resume asynchronously. Only the same session,
// actor and target can consume the pending swing, and only once.
const pending = new WeakMap();
const automated = session => !!(session?.botSession || session?.playerAutopilot) && !session.actor?.fetchKind;
function request(session, actor, targetId) {
    pending.set(session, { actor, targetId });
}
function matchesId(session, id) {
    const command = pending.get(session);
    return !!command && command.actor === session.actor && command.targetId === id;
}
function matches(session, target) {
    return matchesId(session, target?.fetchId?.());
}
function cancel(session) { pending.delete(session); }
module.exports = { automated, request, matches, matchesId, cancel };
