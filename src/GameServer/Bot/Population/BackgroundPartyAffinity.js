const HISTORY_LIMIT = 16;
const STRONG_HISTORY_LIMIT = Math.ceil(HISTORY_LIMIT / 2);

function historyFor(state) {
    return state?.stats?.partyHistory && typeof state.stats.partyHistory === 'object'
        ? state.stats.partyHistory
        : {};
}

function affinity(state, peers = []) {
    const history = historyFor(state);
    return peers.reduce((score, peer) => score + Number(history[Number(peer?.characterId)]?.runs || 0), 0);
}

function recordRun(state, members, timestamp = Date.now()) {
    const next = { ...historyFor(state) };
    (members || []).forEach((peer) => {
        const peerId = Number(peer?.characterId || 0);
        if (!peerId || peerId === Number(state?.characterId || 0)) return;
        const previous = next[peerId] || {};
        next[peerId] = { runs: Number(previous.runs || 0) + 1, lastGroupedAt: timestamp };
    });

    const entries = Object.entries(next);
    const strong = entries
        .slice()
        .sort(([, a], [, b]) => Number(b.runs || 0) - Number(a.runs || 0) || Number(b.lastGroupedAt || 0) - Number(a.lastGroupedAt || 0))
        .slice(0, STRONG_HISTORY_LIMIT);
    const selected = new Set(strong.map(([peerId]) => peerId));
    const recent = entries
        .filter(([peerId]) => !selected.has(peerId))
        .sort(([, a], [, b]) => Number(b.lastGroupedAt || 0) - Number(a.lastGroupedAt || 0) || Number(b.runs || 0) - Number(a.runs || 0))
        .slice(0, HISTORY_LIMIT - strong.length);

    return Object.fromEntries([...strong, ...recent]);
}

// Count one shared hunt per pair and party. A nominal roster, players who
// never reached the spot, and subsequent kills in the same run earn no extra bond.
function sharedHunt(rewards, timestamp = Date.now()) {
    if (!Array.isArray(rewards) || rewards.length < 2) return;
    for (const { session } of rewards) {
        const partyId = session?.hotBackgroundPartyId;
        if (!partyId || !session.actor) continue;
        const id = session.actor.fetchId();
        const history = session.partyHistory || historyFor(session.coldLifeState);
        const peers = [];
        for (const { session: other } of rewards) {
            if (other?.hotBackgroundPartyId !== partyId || !other.actor || other === session) continue;
            const characterId = other.actor.fetchId();
            if (characterId !== id && history[characterId]?.partyId !== partyId) peers.push({ characterId });
        }
        if (!peers.length) continue;
        const next = recordRun({ characterId: id, stats: { partyHistory: history } }, peers, timestamp);
        for (const peer of peers) if (next[peer.characterId]) next[peer.characterId].partyId = partyId;
        session.partyHistory = next;
    }
}

module.exports = { HISTORY_LIMIT, STRONG_HISTORY_LIMIT, affinity, recordRun, sharedHunt };
