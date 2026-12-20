const Config = require('./PopulationConfig');

// The physical roster can include a player character while the simulated
// roster and its persistent activity continue to belong to the bots.
const guests = new Map();

function acceptsGuests(party, clanId = 0, staying = false) {
    if (!Config.enabled || !Config.backgroundPartyEnabled || !['active', 'hot'].includes(party?.status)) return false;
    const stats = party.stats || {}, objective = stats.objective || {};
    if (party.memberIds.length < Config.partyMinSize || (!staying && (stats.travel || stats.pvpEncounter)) || stats.raidEncounter ||
        stats.raidAdmission || stats.playerPartyTakeover || objective.fullRoster || objective.opportunisticRaid ||
        objective.kind === 'raid' || objective.sourceKind === 'raid' || objective.raidBoss || objective.raidBossTemplateId ||
        objective.helpDeal) return false;
    const operation = stats.warOperation;
    if (operation) {
        if (!clanId || operation.clanId !== clanId || operation.status === 'returning' ||
            operation.expiresAt <= Date.now() || !require('../../Clan/ClanWarConfig').enabled) return false;
        return require('../../Clan/ClanWarPolicy').guard(operation) ||
            require('../../Clan/ClanWarRuntime').view.between(clanId, operation.enemyClanId).mutual;
    }
    if (stats.clanOperation || objective.clanGoalKey || objective.clanOperation) {
        return !!clanId && Number(objective.clanId || stats.clanOperation?.clanId) === clanId;
    }
    return !objective.materialParty;
}

function permitted(party, session, staying = false) {
    const guest = session.playerClanParty;
    if (!acceptsGuests(party, guest?.clanId, staying && !!guest)) return false;
    if (!guest) return session.playerAutopilot && session.autopilotPermissions?.joinParty;
    return guest.actor === session.actor && guest.partyId === party.partyId &&
        guest.leaderId === party.leaderId && (!guest.clanId || guest.clanId === Number(session.actor?.fetchClanId()));
}

function members(party) {
    const roster = guests.get(party?.partyId);
    if (!roster || party.status !== 'hot') return [];
    return [...roster].filter(session => permitted(party, session, true) &&
        session.hotBackgroundPartyId === party.partyId && !session.characterLeaving && session.actor?.fetchIsOnline());
}

function attach(party, session) {
    if (party?.status !== 'hot' || !permitted(party, session) ||
        session.characterLeaving || session.hotBackgroundPartyId || !session.actor?.fetchIsOnline()) return false;
    const roster = guests.get(party.partyId) || new Set();
    if (party.memberIds.length + roster.size >= capacity(party)) return false;
    roster.add(session);
    guests.set(party.partyId, roster);
    session.hotBackgroundPartyId = party.partyId;
    return true;
}

function detach(session) {
    if (!(session?.playerAutopilot || session?.playerClanParty)) return false;
    const partyId = session.playerClanParty?.partyId || session.hotBackgroundPartyId, roster = guests.get(partyId);
    if (!roster?.delete(session)) return false;
    if (!roster.size) guests.delete(partyId);
    if (session.hotBackgroundPartyId === partyId) session.hotBackgroundPartyId = null;
    session.backgroundPartyReturn = null;
    return true;
}

function capacity(party) {
    return Math.min(9, Config.partyMaxSize, Number(party.stats?.objective?.maxPartySize) || 9);
}

module.exports = { acceptsGuests, members, attach, detach, capacity };
