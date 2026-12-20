'use strict';

class DueHeap {
    constructor() {
        this.values = [];
        this.positions = new WeakMap();
        this.playerHeads = [];
        this.meetingHeads = [];
        this.leadHeads = [];
    }

    // Places an entry without refreshing the heads: a sift moves entries
    // along one root path and refreshes that path once, from its deepest
    // changed node (refreshHeads), instead of once per level.
    place(index, entry) {
        this.values[index] = entry;
        this.positions.set(entry, index);
    }

    // A derived minimum on the SAME heap nodes; normal heads never hide a
    // bot that matters to a player (forPlayer), a meeting's travel or a round that starts its lead early
    // (`lead`) behind an entry held to its due. A node's heads read only its
    // own entry and its two children's heads, so refreshing from the deepest
    // changed node to the root rebuilds every head a sift changed.
    refreshHeads(index) {
        const values = this.values, length = values.length;
        while (index >= 0) {
            const own = values[index];
            let player = own?.forPlayer ? own : null;
            let meeting = own?.meetingTravel ? own : null;
            let lead = own?.lead ? own : null;
            for (let child = index * 2 + 1; child <= index * 2 + 2 && child < length; child++) {
                const waiting = this.playerHeads[child];
                if (waiting && (!player || this.compare(waiting, player) < 0)) player = waiting;
                const transit = this.meetingHeads[child];
                if (transit && (!meeting || this.compare(transit, meeting) < 0)) meeting = transit;
                const early = this.leadHeads[child];
                if (early && (!lead || this.compare(early, lead) < 0)) lead = early;
            }
            this.playerHeads[index] = player;
            this.meetingHeads[index] = meeting;
            this.leadHeads[index] = lead;
            if (!index) break;
            index = (index - 1) >> 1;
        }
    }

    peekPlayer() { return this.playerHeads[0] || null; }
    peekMeeting() { return this.meetingHeads[0] || null; }
    peekLead() { return this.leadHeads[0] || null; }

    up(index) {
        const entry = this.values[index], start = index;
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (this.compare(this.values[parent], entry) <= 0) break;
            this.place(index, this.values[parent]);
            index = parent;
        }
        this.place(index, entry);
        this.refreshHeads(start);
    }

    down(index) {
        const entry = this.values[index];
        while (true) {
            const left = index * 2 + 1;
            const right = left + 1;
            if (left >= this.values.length) break;
            let next = left;
            if (right < this.values.length && this.compare(this.values[right], this.values[left]) < 0) next = right;
            if (this.compare(entry, this.values[next]) <= 0) break;
            this.place(index, this.values[next]);
            index = next;
        }
        this.place(index, entry);
        this.refreshHeads(index);
    }

    push(entry) {
        this.values.push(entry);
        this.up(this.values.length - 1);
    }

    pop() {
        if (!this.values.length) return null;
        const first = this.values[0];
        this.remove(first);
        return first;
    }

    remove(entry) {
        const index = this.positions.get(entry);
        if (index === undefined) return false;
        const last = this.values.pop();
        this.positions.delete(entry);
        this.refreshHeads(this.values.length);
        this.playerHeads.length = this.values.length;
        this.meetingHeads.length = this.values.length;
        this.leadHeads.length = this.values.length;
        if (index < this.values.length) {
            this.place(index, last);
            const parent = Math.floor((index - 1) / 2);
            if (index > 0 && this.compare(last, this.values[parent]) < 0) this.up(index);
            else this.down(index);
        }
        return true;
    }

    peek() {
        return this.values[0] || null;
    }

    compare(a, b) {
        return Number(a.dueAt || 0) - Number(b.dueAt || 0)
            || Number(a.characterId || 0) - Number(b.characterId || 0);
    }

    get size() {
        return this.values.length;
    }
}

module.exports = { DueHeap };
