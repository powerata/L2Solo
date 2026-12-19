const Policy = require('./ClanSocialPolicy');
// One shared projection per clan, on main and on the worker. No SQL on reads.
class ClanSocialView {
    constructor() {
        this.clans = new Map();
        this.indexes = new Map();
        this.memberships = new Map();
        this.alliances = new Map();
        this.membershipVersion = 0;
    }
    accept(snapshot) {
        if (!snapshot || snapshot.version !== 1 || !Number.isSafeInteger(snapshot.clanId)
            || !Array.isArray(snapshot.relations) || snapshot.relations.length > 160) throw Error('invalid clan social snapshot');
        if ((this.clans.get(snapshot.clanId)?.revision ?? -1) >= snapshot.revision) return false;
        this.clans.set(snapshot.clanId, JSON.parse(JSON.stringify({ ...snapshot, recent: [] })));
        this.indexes.set(snapshot.clanId, new Map(this.clans.get(snapshot.clanId).relations.map(r => [`${r.kind}:${r.targetId}`, r])));
        return true;
    }
    acceptMemberships(rows, version, activeClanIds = null) {
        if (version <= this.membershipVersion) return;
        this.membershipVersion = version;
        this.memberships = new Map(rows.map(r => [r.id, r.clanId]));
        this.alliances = new Map(rows.filter(r => r.allianceId > 0).map(r => [r.clanId, Number(r.allianceId)]));
        if (activeClanIds) {
            const active = new Set(activeClanIds);
            for (const id of this.clans.keys()) if (!active.has(id)) { this.clans.delete(id); this.indexes.delete(id); }
        }
    }
    identity(input) { return { ...input, clanId: this.membershipVersion > 0 ? (this.memberships.get(input.id) || 0) : (input.clanId || 0) }; }
    assess(source, target, personal, at, impression) {
        const clanId = this.identity(source).clanId, other = this.identity(target);
        const sourceAllianceId = this.alliances.get(clanId) || 0, targetAllianceId = this.alliances.get(other.clanId) || 0;
        return { ...Policy.assess(this.clans.get(clanId), other, personal, at, impression, this.indexes.get(clanId)),
            sourceAllianceId, targetAllianceId, sameAlliance: sourceAllianceId > 0 && sourceAllianceId === targetAllianceId,
            selfDiscipline: Policy.relation(this.indexes.get(clanId)?.get(`character:${source.id}`), at)?.discipline || null };
    }
}
module.exports = ClanSocialView;
