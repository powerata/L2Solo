const { createHash } = require('crypto');
function attach(event, source, target, episode, responsibility = 'unknown', significant = false, guardOrder = null) {
    const clanId = s => Number(s?.fetchClanId?.() ?? s?.clanId ?? s?.stats?.clanId ?? 0);
    const sourceClanId = clanId(source), targetClanId = clanId(target);
    if (!sourceClanId && !targetClanId) return event;
    const war = sourceClanId && targetClanId && sourceClanId !== targetClanId && typeof invoke === 'function'
        ? invoke('GameServer/Clan/ClanWarRuntime').view.between(sourceClanId, targetClanId) : null;
    // The victim remembers an aggression even when the aggressor acted on
    // orders. Only the issuing clan can excuse its own guard.
    const ordered = guardOrder && guardOrder.clanId === targetClanId && guardOrder.targetId === event.sourceId
        && guardOrder.targetClanId === sourceClanId && responsibility === 'aggression'
        && ['attacked', 'killed'].includes(event.type);
    return { ...event, clan: { episode: createHash('sha256').update(String(episode)).digest('hex'),
        ...(ordered ? { guardClanId: targetClanId } : {}),
        sourceClanId, targetClanId, responsibility, significant, ...(war?.mutual ? { warRevision: war.revision } : {}) } };
}
module.exports = { attach };
