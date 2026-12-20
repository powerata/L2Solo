'use strict';
const { isDeepStrictEqual } = require('node:util');
const CharacterStateSources = require('../../World/CharacterStateSources');
const { SpotOccupancyIndex } = require('./SpotOccupancyIndex');
const SparseNumericStorage = require('./SparseNumericStorage');
const ColdEconomyDecision = require('./ColdEconomyDecision');
const Protocol = require('./EconomyProtocol');
const Situations = require('../Situations');
const ORDER_REVIEW_MS = 60000;

function meetingFacts(state) {
    // nearEvents has already applied the events in the transport envelope to stats.
    const { updatedAt, nearSeq, raise, ...facts } = state;
    if (!facts.stats) return facts;
    const { lastReason, playedHours, ...stats } = facts.stats;
    if (stats.coldCombat) {
        const { capturedAt, cpAt, ...combat } = stats.coldCombat;
        stats.coldCombat = combat;
    }
    facts.stats = stats;
    return facts;
}

// A hot post refreshes the play clock and combat stamps even when the bot is idle.
// Compare actual CP and physical stock, including changes at the same revision.
function sameMeetingState(before, after) {
    return before === after || Boolean(before && after && isDeepStrictEqual(meetingFacts(before), meetingFacts(after)));
}

// The worker holds read models only. A fact posted by a live actor may
// invalidate a recommendation, but cannot create a second game clock.
class EconomyState {
    constructor({ stateSources, shotIndex, emit }) {
        this.now = Date.now;
        this.emit = emit;
        this.sources = CharacterStateSources.attachKernel(stateSources);
        this.states = new Map();
        this.states.set = (id, entry) => {
            const previous = this.states.get(id);
            shotIndex.update(entry.state);
            this.sources.publish(id, entry);
            const record = this.sources.get(id);
            const held = previous?.wishAdvisory;
            const incoming = !previous && ColdEconomyDecision.restoreAdvisory(record.state, Date.now());
            const next = incoming && ColdEconomyDecision.advisoryPublicationHolds(record.state, incoming, held)
                ? incoming : ColdEconomyDecision.advisoryPublicationHolds(record.state, held, null) ? held : null;
            record.wishAdvisory = next;
            // StateSources creates a new record for every snapshot. Pricing
            // deadlines belong to the character, including a pending reprice.
            if (previous?.orderReview) record.orderReview = previous.orderReview;
            if (held && !next) ColdEconomyDecision.noteDropped(record.state, held);
            if (!previous || next?.eventProof !== held?.eventProof) this.states.cardChanged?.(record);
            SparseNumericStorage.compactState(record.state);
            return Map.prototype.set.call(this.states, id, record);
        };
        this.interactionMemory = new (require('../../Social/InteractionMemory'))();
        this.interactionMemory.playingHours = id => this.states.get(id)?.state?.stats?.playedHours;
        this.interactionMemory.clanSocial = new (require('../../Clan/ClanSocialView'))();
        this.interactionMemory.clanWars = new (require('../../Clan/ClanWarView'))();
        this.occupancy = new SpotOccupancyIndex({ locationIndex: this.sources.index });
        this.parties = new Map();
        this.commandStartedAt = new Map();
        this.stopping = false;
    }

    upsertMany(rows) {
        for (const row of rows) {
            const state = row.state || row;
            const id = Number(state.characterId);
            if (!id || state.phase !== 'hot') continue;
            const previous = this.states.get(id);
            const prior = previous?.state;
            if (prior && (Number(state.nearSeq || 0) < Number(prior.nearSeq || 0)
                || Number(state.simulation?.revision || 0) < Number(prior.simulation?.revision || 0))) continue;
            this.states.set(id, { ...previous, state, version: (previous?.version || 0) + 1 });
            this.occupancy.update(state);
        }
    }

    // Price standing orders at most once a minute per character. The planner
    // can work on a copy or rebase a job while a newer snapshot is in flight.
    // Only publication of a current decision can consume the pending review.
    orderReviewDue(id, changed, timestamp) {
        id = Number(id);
        const owner = this.states.get(id);
        if (!owner) return false;
        const review = owner.orderReview ||= {
            due: timestamp + (id * 7919) % ORDER_REVIEW_MS, pending: false
        };
        if (changed) review.pending = true;
        return review.pending && timestamp >= review.due;
    }

    completeOrderReview(id, timestamp) {
        const review = this.states.get(Number(id))?.orderReview;
        if (!review) return;
        review.due = timestamp + ORDER_REVIEW_MS;
        review.pending = false;
    }

    situationWake(id, name, payload = null) {
        id = Number(id);
        const record = this.states.get(id), state = record?.state;
        if (!state) return false;
        const stats = Situations.raise({ ...state.stats }, name, payload, Situations.bodyPlace(state), id);
        if (stats.situationSeq === state.stats?.situationSeq) return false;
        this.states.set(id, { ...record, state: { ...state, stats } }, 'situation');
        return true;
    }

    heartbeatSnapshot() {
        for (const [id, request] of this.commandStartedAt) {
            if (this.now() - request.startedAt > 30000) this.cancelCommand(id, request);
        }
        return { states: this.states.size, parties: this.parties.size, meetings: this.commandStartedAt.size };
    }

    shutdown() {
        this.stopping = true;
        this.commandStartedAt.clear();
        return this.heartbeatSnapshot();
    }

    cancelCommand(id, attempt) {
        return this.commandStartedAt.get(id) === attempt && this.commandStartedAt.delete(id);
    }

    receiveMeetingPage(request) {
        const identity = Protocol.meetingIdentity(request), id = identity?.characterId;
        if (!identity || !request.frame || this.stopping) return false;
        let attempt = this.commandStartedAt.get(id);
        if (attempt && (attempt.kind !== 'meeting' || attempt.commandId !== identity.commandId)) return false;
        if (!attempt) {
            const current = this.states.get(id);
            // Bilateral consent reads a separate, bounded owner slot. A full
            // combat/commit window must not make every other merchant busy.
            // The same owner's active writer remains fenced out.
            if (!current
                || [...this.commandStartedAt.values()].filter(value => value.kind === 'meeting').length >= 16) return false;
            attempt = { kind: 'meeting', commandId: identity.commandId, state: current.state,
                version: current.version, frames: [], frameHashes: [], sent: false, startedAt: this.now() };
            this.commandStartedAt.set(id, attempt);
        }
        try {
            const fingerprint = JSON.stringify(request.frame);
            const oldHash = attempt.frameHashes[request.frame[2]];
            const hash = require('../Fnv1a').fnv1a32(fingerprint);
            if (oldHash !== undefined && oldHash !== hash) throw Error('trade_meeting_consent_changed');
            attempt.frameHashes[request.frame[2]] = hash;
            const old = attempt.frames[request.frame[2]];
            if (old && JSON.stringify(old) !== JSON.stringify(request.frame)) throw Error('trade_meeting_consent_changed');
            if (attempt.sent) {
                // A duplicate original packet resends the held result pages.
                for (const frame of attempt.output || []) this.emit('command_request', { requests: [
                    { ...identity, frame }] }, `meeting-result:${id}:${identity.commandId}:${frame[2]}`);
                return true;
            }
            attempt.frames[request.frame[2]] = request.frame;
            if (attempt.preparing || attempt.frames.filter(Boolean).length !== request.frame[3]) return true;
            const input = require('../../AfkTrade/TradeMeetingCodec').fromPages(attempt.frames);
            attempt.frames = []; attempt.preparing = true;
            Promise.resolve(this.prepareMeeting?.(id, input, attempt)).then(result => {
                if (this.commandStartedAt.get(id) !== attempt) return;
                if (!result || !sameMeetingState(attempt.state, this.states.get(id)?.state)) throw Error('trade_meeting_stale_worker');
                const frames = this.meetingResultPages(result, id, identity.commandId);
                attempt.output = frames; attempt.acked = new Set(); attempt.sent = true;
                for (const frame of frames) if (this.emit('command_request', { requests: [{ ...identity, frame }] },
                    `meeting-result:${id}:${identity.commandId}:${frame[2]}`) === false)
                    throw Error('trade_meeting_send_failed');
            }).catch(error => {
                if (!this.cancelCommand(id, attempt)) return;
                const result = { ...identity, pageIndex: -1, ok: false, reason: String(error.message || error) };
                if (error.priceEvidence || error.priceFallback) result.priceEvidence = error.priceEvidence || error.priceFallback;
                if (error.saleFingerprint) result.saleFingerprint = error.saleFingerprint;
                // The sender checks the full envelope and can use the smaller
                // evidence or omit it without losing the refusal itself.
                this.emit('command_ack', { results: [result] }, null, null, error.priceFallback);
            });
            return true;
        } catch (error) {
            this.cancelCommand(id, attempt);
            this.emit('command_ack', { results: [{ ...identity, pageIndex: -1, ok: false, reason: error.message }] });
            return true;
        }
    }

    completeMeetingPage(payload) {
        const identity = Protocol.meetingIdentity(payload);
        if (!identity) return false;
        const attempt = this.commandStartedAt.get(identity.characterId);
        if (attempt?.kind !== 'meeting' || attempt.commandId !== identity.commandId) return false;
        if (payload.ok === false) return this.cancelCommand(identity.characterId, attempt);
        if (!attempt.sent || !attempt.output?.some(frame => frame[2] === payload.pageIndex)) return false;
        attempt.acked.add(payload.pageIndex);
        // Prefix acknowledgements never release the sole preparation owner.
        if (attempt.acked.size === attempt.output.length) this.cancelCommand(identity.characterId, attempt);
        return true;
    }

}

module.exports = { EconomyState, sameMeetingState };
