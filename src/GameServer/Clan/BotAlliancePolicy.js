'use strict';
const Social = require('./ClanSocialPolicy');
const Wars = require('./ClanWarRules');

const FOUNDER_LEVEL = 5, MAX_CLANS = 3;
const eligible = c => c.autonomous && !c.dissolvingExpiryTime && c.level >= Wars.MIN_LEVEL;
const feeling = (social, from, to, at) => Social.relation(social?.indexes?.get(from)?.get(`clan:${to}`), at);

// Attackers compete for ownership (including against each other's flags).
// Different defenders can stay on the same side.
function siegeConflict(state, clanId, side, isAlly) {
    if (side === 'attacker' && state.owner && isAlly(state.owner)) return true;
    if ((state.battle?.formerOwners || []).some(isAlly)) return true;
    return Object.entries(state.registrations || {}).some(([id, other]) => Number(id) !== clanId && isAlly(Number(id))
        && (side === 'attacker' || other === 'attacker'));
}
function opposesAlly(state, clan, side, clans) {
    return clan?.allyId > 0 && siegeConflict(state, clan.id, side,
        id => id !== clan.id && clans.findById(id)?.allyId === clan.allyId);
}

function bond(a, b, social, threats, at) {
    const ab = feeling(social, a.id, b.id, at), ba = feeling(social, b.id, a.id, at);
    const trust = Math.min(ab?.trust || 0, ba?.trust || 0);
    const hostility = Math.max(ab?.hostility || 0, ba?.hostility || 0);
    const common = [...threats.get(a.id)].some(enemy => threats.get(b.id).has(enemy));
    return { common, trust, hostile: hostility >= 12 || trust <= -8,
        wary: hostility >= 6 || trust <= -4 };
}

// The same incident that makes an ambitious leader seek a military partner
// may leave a cautious, reclusive leader unwilling to commit without trust.
function threshold(clan, common) {
    const { traits = {}, outlook } = clan;
    const reluctance = (traits.caution ?? 0.5) - (traits.sociability ?? 0.5);
    const drive = outlook === 'community' || (common && outlook === 'domination') ? -0.5
        : outlook === 'wealth' || (!common && outlook === 'domination') ? 0.5 : 0;
    return 2 + drive + reluctance;
}

// One change per review. Consider only partners with an actual relationship
// or an identified common aggressor, never pair up strangers by population.
function review({ clans, wars, sieges, social, at, deferred, resourceThreats }) {
    const byId = new Map(clans.map(c => [c.id, c]));
    const groups = new Map(), threats = new Map(), victims = new Map(), fighting = new Set();
    const candidates = new Map();
    for (const c of clans) {
        if (c.allyId) {
            if (!groups.has(c.allyId)) groups.set(c.allyId, []);
            groups.get(c.allyId).push(c);
        }
        threats.set(c.id, new Set());
        candidates.set(c.id, new Set());
        if (!eligible(c)) continue;
        for (const id of resourceThreats?.get(c.id) || []) {
            const rival = byId.get(id);
            if (rival && (!c.allyId || c.allyId !== rival.allyId)) threats.get(c.id).add(id);
        }
        for (const row of social?.clans?.get(c.id)?.relations || []) {
            if (row.kind !== 'clan' || !byId.has(row.targetId)) continue;
            if (row.trust > 0) candidates.get(c.id).add(row.targetId);
            if (Social.relation(row, at).hostility >= 12) threats.get(c.id).add(row.targetId);
        }
    }
    for (const war of wars) {
        if (!byId.has(war.fromClanId) || !byId.has(war.toClanId)) continue;
        fighting.add(Wars.pairKey(war.fromClanId, war.toClanId));
        threats.get(war.toClanId)?.add(war.fromClanId);
    }
    for (const [id, enemies] of threats) for (const enemy of enemies) {
        if (!victims.has(enemy)) victims.set(enemy, []);
        victims.get(enemy).push(id);
    }

    // Native alliances without our terms are never recruited into or edited.
    let updateTimer = null;
    for (const [allyId, group] of groups) {
        const managed = group.filter(c => c.termId === allyId);
        if (!managed.length) continue;
        const host = managed.find(c => c.id === allyId);
        const leave = (clan, reason) => ({ kind: 'leave', reason, allyId, group,
            changed: !clan || managed.length <= 2 ? managed : [clan] });
        if (!host || !eligible(host) || host.level < FOUNDER_LEVEL || managed.length < 2) return leave(null, 'founder_lost');
        for (const c of managed) {
            if (c === host) continue;
            if (!eligible(c)) return leave(c, 'ineligible');
            let useful = false;
            for (const partner of managed) {
                if (partner === c) continue;
                const link = bond(c, partner, social, threats, at);
                if (link.hostile || fighting.has(Wars.pairKey(c.id, partner.id))) return leave(c, 'hostility');
                if (link.common || link.trust >= 0.5) useful = true;
            }
            if (!useful && c.quietSince && at - c.quietSince >= Social.DAY * (1 + (c.traits?.commitment ?? 0.5))) {
                return leave(c, 'drift');
            }
            const quietSince = useful ? 0 : c.quietSince || at;
            if (quietSince !== (c.quietSince || 0)) updateTimer ??= { kind: 'quiet', clanId: c.id, quietSince };
        }
    }

    if (updateTimer) return updateTimer;
    let best = null;
    for (const guest of clans) {
        if (guest.allyId || guest.cooldownUntil > at || !eligible(guest)) continue;
        const partners = candidates.get(guest.id);
        for (const enemy of threats.get(guest.id)) for (const id of victims.get(enemy)) partners.add(id);
        for (const id of partners) {
            const partner = byId.get(id);
            if (!partner || partner === guest || !eligible(partner) || partner.cooldownUntil > at) continue;
            const group = partner.allyId ? groups.get(partner.allyId) : [partner];
            const host = partner.allyId ? byId.get(partner.allyId) : partner;
            if (!host || host.level < FOUNDER_LEVEL || group.length >= MAX_CLANS || (!partner.allyId && groups.has(host.id))
                || group.some(c => !eligible(c) || c.allyId && c.termId !== c.allyId)) continue;
            const link = bond(guest, partner, social, threats, at);
            if (deferred?.(host, guest, group, link.common)) continue;
            const score = link.trust + (link.common ? 2.5 : 0) - Math.max(threshold(guest, link.common), threshold(partner, link.common));
            if (score < 0 || best && score <= best.score) continue;
            if (group.some(c => fighting.has(Wars.pairKey(guest.id, c.id)) || threats.get(c.id).has(guest.id)
                || threats.get(guest.id).has(c.id) || bond(guest, c, social, threats, at).wary)) continue;
            if (sieges.some(s => {
                const side = guest.id === s.owner ? 'defender' : s.battle?.formerOwners?.includes(guest.id)
                    ? 'attacker' : s.registrations?.[guest.id];
                return side && siegeConflict(s, guest.id, side, other => group.some(c => c.id === other));
            })) continue;
            best = { kind: 'join', score, reason: link.common ? 'common_threat' : 'trust', allyId: host.id,
                group: [...group, guest], changed: partner.allyId ? [guest] : [host, guest] };
        }
    }
    return best;
}
module.exports = { review, opposesAlly, feeling };
