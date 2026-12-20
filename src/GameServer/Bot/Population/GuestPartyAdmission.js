'use strict';

const Economy = require('../Economy/EconomyContext');
const Composition = require('./BackgroundPartyComposition');
const Goals = require('./PartyGoalCalculation');
const Guests = require('./HotPartyGuests');

function liveState(session) {
    const actor = session.actor;
    const { physicalInventory, ...state } = Economy.stateForActor(actor, session);
    return { ...state, phase: 'hot', vitals: { hp: actor.fetchHp(), maxHp: actor.fetchMaxHp(),
        mp: actor.fetchMp(), maxMp: actor.fetchMaxMp() } };
}

function admit(party, state, members, now, manual = false) {
    if (members.length < party.memberIds.length || members.some(member => !member || member.vitals?.hp <= 0)) return false;
    const maxSize = Guests.capacity(party);
    if (!Composition.selectRecruits(members, [state], { maxSize }).length) return false;
    // The guest contributes to the forecast for every bot. A manual player makes
    // their own decision about income and inventory by accepting the invitation.
    const spotId = party.stats?.objective?.spotId || party.spotId;
    const voters = manual && spotId ? members.map(member => member.spotId ? member : { ...member, spotId }) : members;
    return !!Goals.recruitCheck(party, [...voters, state], { timestamp: now,
        manualGuestId: manual ? state.characterId : null });
}

module.exports = { liveState, admit };
