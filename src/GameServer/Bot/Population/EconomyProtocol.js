// PartyGoalCalculation loads this module at its top: required once, at the
// first party envelope, and held.
let PartyGoalCalculation;

const PROTOCOL_VERSION = 1;
const MAX_BATCH = 64;
const MAX_MESSAGE_BYTES = 256 * 1024;
// A party message is bound by the party row it serves: an answer by that row's
// capacity, a paged request (one member a page) by the largest row.
const Expedition = require('../../Clan/ClanRaidExpedition');
const RAID_TARGET_LIMIT = require('./RaidSearchCounters').LIMITS.targetCandidates;
const validRaidCandidates = value => Array.isArray(value) && value.length > 0 && value.length <= RAID_TARGET_LIMIT
    && new Set(value).size === value.length && value.every(id => Number.isSafeInteger(id) && id > 0);

const MAIN_TYPES = new Set([
    'init',
    'catalog_page',
    'snapshot_page',
    'clan_social_page',
    // ColdTableChannel pages: limited by size only, so no batch field below.
    'table_page',
    'command_ack',
    'command_request',
    'party_goal_request',
    'autopilot_plan_request',
    'diagnostics_resync',
    'shutdown'
]);

const WORKER_TYPES = new Set([
    'ready',
    'command_request',
    'command_ack',
    'party_goal_result',
    'autopilot_plan_result',
    'heartbeat',
    'drained',
    'table_resync',
    'fault'
]);
// The message and page limits are UTF-8 bytes of the value's JSON. They are
// counted here without building the text: stringifying a ~19 KB bot state
// only to measure it left ~30 KB of garbage on main per sized row. The count
// equals Buffer.byteLength(JSON.stringify(value)) (Infinity where that throws
// or yields nothing), so pages split exactly as before. Plain objects (Object
// or null prototype, not an array, no toJSON) and plain arrays (Array
// prototype) are walked; anything else (a toJSON, Date, Map, typed arrays,
// class instances, very deep values) is measured by JSON.stringify itself.
// The walk assumes no enumerable property was added to Object.prototype (for
// ... in would count it): Object.keys would be exact but allocates a key list
// per object.
function stringBytes(text) {
    // Most keys and values are printable ASCII without a quote or backslash:
    // one byte a character, found by the cheaper scan first.
    const length = text.length;
    let i = 0;
    for (; i < length; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) break;
    }
    if (i === length) return length + 2;
    let bytes = i + 2;
    for (; i < length; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80) bytes += c >= 0x20 ? (c === 0x22 || c === 0x5c ? 2 : 1)
            : c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
        else if (c < 0x800) bytes += 2;
        else if (c < 0xd800 || c > 0xdfff) bytes += 3;
        else if (c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i++; }
        else bytes += 6; // a lone surrogate is written as \uXXXX
    }
    return bytes;
}

function numberBytes(n) {
    if (Number.isInteger(n) && n > -1e21 && n < 1e21) {
        const x = n < 0 ? -n : n, sign = n < 0 ? 1 : 0;
        if (x < 1e5) return sign + (x < 10 ? 1 : x < 100 ? 2 : x < 1e3 ? 3 : x < 1e4 ? 4 : 5);
        if (x < 1e10) return sign + (x < 1e6 ? 6 : x < 1e7 ? 7 : x < 1e8 ? 8 : x < 1e9 ? 9 : 10);
        if (x < 1e15) return sign + (x < 1e11 ? 11 : x < 1e12 ? 12 : x < 1e13 ? 13 : x < 1e14 ? 14 : 15);
        return sign + (x < 1e16 ? 16 : x < 1e17 ? 17 : x < 1e18 ? 18 : x < 1e19 ? 19 : x < 1e20 ? 20 : 21);
    }
    return Number.isFinite(n) ? String(n).length : 4;
}

// JSON.stringify measures the value as the member `key` of a holder, so a
// toJSON gets the key it would get on the wire; `{}` means the value is left
// out.
function stringifiedBytes(value, key) {
    const name = String(key), text = JSON.stringify({ [name]: value });
    return text.length === 2 ? -1 : Buffer.byteLength(text) - stringBytes(name) - 3;
}

const keyBytesCache = new Map();
function keyBytes(text) {
    let bytes = keyBytesCache.get(text);
    if (bytes !== undefined) return bytes;
    bytes = stringBytes(text) + 2;
    if (keyBytesCache.size < 4096) keyBytesCache.set(text, bytes);
    return bytes;
}

// -1: a value JSON leaves out (undefined, a function, a symbol).
const WALK_DEPTH = 64;
function valueBytes(value, key, depth) {
    const type = typeof value;
    if (type === 'number') return numberBytes(value);
    if (type === 'string') return stringBytes(value);
    if (type === 'boolean') return value ? 4 : 5;
    if (type !== 'object') {
        // JSON.stringify calls a toJSON on a callable or a bigint too.
        if (type === 'bigint' || type === 'function' && value.toJSON !== undefined) return stringifiedBytes(value, key);
        return -1;
    }
    if (value === null) return 4;
    if (depth < WALK_DEPTH && value.toJSON === undefined) {
        const proto = Object.getPrototypeOf(value);
        if (!Array.isArray(value)) {
            if (proto === Object.prototype || proto === null) {
                let bytes = 1;
                for (const field in value) {
                    const v = value[field];
                    const t = typeof v;
                    if (t === 'number') bytes += keyBytes(field) + numberBytes(v);
                    else if (t === 'string') bytes += keyBytes(field) + stringBytes(v);
                    else if (t === 'boolean') bytes += keyBytes(field) + (v ? 4 : 5);
                    else if (v === null) bytes += keyBytes(field) + 4;
                    else if (t === 'undefined') continue;
                    else {
                        const size = valueBytes(v, field, depth + 1);
                        if (size >= 0) bytes += keyBytes(field) + size;
                    }
                }
                return bytes === 1 ? 2 : bytes;
            }
        } else if (proto === Array.prototype) {
            const length = value.length;
            let bytes = length > 1 ? length + 1 : 2;
            for (let i = 0; i < length; i++) {
                const v = value[i];
                const t = typeof v;
                if (t === 'number') bytes += numberBytes(v);
                else if (t === 'string') bytes += stringBytes(v);
                else if (t === 'boolean') bytes += v ? 4 : 5;
                else if (v === null) bytes += 4;
                else {
                    const size = valueBytes(v, i, depth + 1);
                    bytes += size < 0 ? 4 : size;
                }
            }
            return bytes;
        }
    }
    return stringifiedBytes(value, key);
}

function byteLength(value) {
    try {
        const size = valueBytes(value, '', 0);
        return size < 0 ? Infinity : size;
    } catch (_) {
        return Infinity;
    }
}

function validRaidAssessment(joint, sources) {
    const a = joint.raidAssessment;
    if (joint.objective?.opportunisticRaid !== true || joint.objective.sourceKind !== 'raid'
        || !a || typeof a !== 'object' || Array.isArray(a) || typeof a.ready !== 'boolean'
        || typeof a.reason !== 'string' || !/^[a-z_]{1,80}$/.test(a.reason)
        || Object.keys(a).some(key => !['ready', 'reason', 'seconds', 'grossDps', 'regen', 'healing', 'shotPlans', 'kits', 'supplies',
            'reasons', 'unchecked', 'defense', 'healingRequired', 'workMs', 'targetSelection'].includes(key))) return false;
    if (['seconds', 'grossDps', 'regen', 'healing', 'healingRequired', 'workMs'].some(key => a[key] !== undefined
        && (typeof a[key] !== 'number' || !Number.isFinite(a[key]) || a[key] < 0))) return false;
    const ids = new Set(sources.map(s => Number(s.characterId)));
    if (a.targetSelection !== undefined) {
        const t = a.targetSelection, candidates = joint.objective.raidCandidateIds;
        if (!t || typeof t !== 'object' || Array.isArray(t) || !validRaidCandidates(candidates)
            || Object.keys(t).some(k => !['bossId','considered','rejected','unknown','fullForecast','seconds','netDps'].includes(k))
            || !Number.isSafeInteger(t.bossId) || typeof t.fullForecast !== 'boolean'
            || (t.fullForecast ? !candidates.includes(t.bossId) : t.bossId !== 0 || a.ready)
            || ['considered','unknown'].some(k => !Number.isSafeInteger(t[k]) || t[k] < 0 || t[k] > candidates.length)
            || !t.rejected || typeof t.rejected !== 'object' || Array.isArray(t.rejected)
            || Object.keys(t.rejected).some(k => !['raid_level','raid_damage_below_regeneration','raid_fight_too_long'].includes(k))
            || Object.values(t.rejected).some(n => !Number.isSafeInteger(n) || n < 0)
            || Object.values(t.rejected).reduce((n,v) => n + v, 0) + t.unknown > t.considered
            || ['seconds','netDps'].some(k => t[k] !== undefined && (typeof t[k] !== 'number' || !Number.isFinite(t[k]) || t[k] < 0))) return false;
    }
    for (const key of ['reasons', 'unchecked']) {
        const list = a[key];
        if (list !== undefined && (!Array.isArray(list) || list.length > 16
            || new Set(list).size !== list.length || list.some(r => typeof r !== 'string' || !/^[a-z_]{1,80}$/.test(r)))) return false;
    }
    if (a.reasons !== undefined && (a.ready ? a.reasons.length !== 0
        : a.reasons[0] !== a.reason)) return false;
    if (a.ready && a.unchecked?.length) return false;
    if (a.defense !== undefined) {
        const d = a.defense, keys = ['tankId', 'pDef', 'maxHp', 'requiredHp', 'bossDps', 'guardDps'];
        if (!d || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).length !== keys.length
            || Object.keys(d).some(k => !keys.includes(k)) || !ids.has(d.tankId)
            || keys.slice(1).some(k => typeof d[k] !== 'number' || !Number.isFinite(d[k]) || d[k] < 0)) return false;
    }
    if (a.shotPlans !== undefined && (!Array.isArray(a.shotPlans) || a.shotPlans.length > 9
        || a.shotPlans.some(p => !p || !ids.has(p.id) || !Number.isSafeInteger(p.selfId) || p.selfId <= 0
            || ['stock', 'required', 'perAction'].some(key => !Number.isSafeInteger(p[key]) || p[key] < 0)))) return false;
    if (a.supplies !== undefined && (!Array.isArray(a.supplies) || a.supplies.length > 9
        || new Set(a.supplies.map(p => p?.id)).size !== a.supplies.length
        || a.supplies.some(p => !p || !ids.has(p.id) || !Number.isSafeInteger(p.selfId) || p.selfId <= 0
            || ['target', 'missing'].some(key => !Number.isSafeInteger(p[key]) || p[key] < 0)
            || p.available !== undefined && (!Number.isSafeInteger(p.available) || p.available < 0)
            || ['price', 'cost', 'cash'].some(key => typeof p[key] !== 'number' || !Number.isFinite(p[key]) || p[key] < 0)
            || p.reserveCost !== undefined && (typeof p.reserveCost !== 'number' || !Number.isFinite(p.reserveCost) || p.reserveCost < 0)
            || Object.keys(p).some(key => !['id', 'selfId', 'target', 'missing', 'available', 'price', 'cost', 'reserveCost', 'cash'].includes(key))))) return false;
    if (a.kits !== undefined && (!Array.isArray(a.kits) || a.kits.length !== sources.length
        || new Set(a.kits.map(row => row?.[0])).size !== sources.length
        || a.kits.some(row => !Array.isArray(row) || row.length !== 2 || !ids.has(row[0])
            || typeof row[1] !== 'string' || row[1].length > 256))) return false;
    return !a.ready || a.seconds > 0 && a.grossDps > a.regen && a.shotPlans?.length >= 6 && !!a.kits
        && !a.supplies?.some(p => p.available !== undefined && p.available < p.missing || (p.reserveCost ?? p.cost) > p.cash);
}

// A forming verdict (PartyGoalPolicy.formingVerdict): distinct accepted ids of the roster's
// sources; no goals.
function validFormingVerdict(joint, sources) {
    const ids = sources.map(source => source?.characterId), accepted = joint.formingAccepted;
    return Object.keys(joint).every(key => key === 'formingAccepted')
        && accepted.length <= ids.length && new Set(accepted).size === accepted.length
        && accepted.every(id => Number.isSafeInteger(id) && ids.includes(id));
}

function envelope(type, workerEpoch, payload = {}, msgId = null) {
    return {
        version: PROTOCOL_VERSION,
        type,
        msgId: msgId || `${workerEpoch || 'economy'}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
        workerEpoch: String(workerEpoch || ''),
        sentAt: Date.now(),
        payload
    };
}

// The JSON size of an envelope whose payload size is already known: the
// envelope with an empty payload ("{}", 2 bytes) plus the payload's size.
function envelopeBytes(message, payloadBytes) {
    return byteLength({ ...message, payload: {} }) - 2 + payloadBytes;
}

function validateEnvelope(message, direction, options = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return { ok: false, reason: 'invalid_envelope' };
    }
    if (Number(message.version) !== PROTOCOL_VERSION) return { ok: false, reason: 'protocol_version' };
    const allowed = direction === 'main' ? MAIN_TYPES : WORKER_TYPES;
    if (!allowed.has(String(message.type || ''))) return { ok: false, reason: 'message_type' };
    if (!message.msgId || typeof message.msgId !== 'string' || message.msgId.length > 160) {
        return { ok: false, reason: 'message_id' };
    }
    if (!message.workerEpoch || typeof message.workerEpoch !== 'string' || message.workerEpoch.length > 160) {
        return { ok: false, reason: 'worker_epoch' };
    }
    if (options.workerEpoch && message.workerEpoch !== options.workerEpoch) {
        return { ok: false, reason: 'stale_epoch' };
    }
    if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
        return { ok: false, reason: 'invalid_payload' };
    }
    if (message.type === 'autopilot_plan_request') {
        const { state, permissions } = message.payload;
        if (!Number.isSafeInteger(state?.characterId) || state.characterId <= 0 || !Number.isInteger(state.level)
            || !state.stats || !state.inventory || typeof permissions?.changeEquipment !== 'boolean' || typeof permissions?.marketTrade !== 'boolean')
            return { ok: false, reason: 'invalid_autopilot_request' };
    }
    if (message.type === 'party_goal_request') {
        const payload = message.payload;
        const paged = payload.pageIndex !== undefined || payload.pageCount !== undefined;
        const party = paged && payload.pageIndex > 0
            ? { partyId: payload.partyId, memberIds: payload.members?.map(state => state?.characterId),
                leaderId: payload.members?.[0]?.characterId } : payload.party;
        if (!(PartyGoalCalculation ||= require('./PartyGoalCalculation')).validMembers(party, payload.members, paged)
            || party?.stats?.objective?.raidCandidateIds !== undefined
                && (!validRaidCandidates(party.stats.objective.raidCandidateIds)
                    || party.stats.objective.opportunisticRaid !== true || party.stats.objective.sourceKind !== 'raid')
            || paged && (!Number.isSafeInteger(payload.pageIndex) || !Number.isSafeInteger(payload.pageCount)
                || payload.pageCount < 1 || payload.pageCount > Expedition.MAX_MEMBERS || payload.pageIndex < 0
                || payload.pageIndex >= payload.pageCount || payload.members.length !== 1
                || payload.pageIndex === 0 && payload.pageCount !== payload.party.memberIds.length
                || payload.pageIndex > 0 && payload.party !== undefined)
            || !Array.isArray(payload.escrows) || payload.escrows.length !== payload.members.length
            || payload.escrows.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0)
            || !Number.isSafeInteger(payload.timestamp) || payload.timestamp <= 0
            || !Number.isSafeInteger(payload.replyBy) || payload.replyBy < payload.timestamp)
            return { ok: false, reason: 'invalid_party_goal_request' };
    }
    if (message.type === 'party_goal_result') {
        const payload = message.payload;
        if (typeof payload.ok !== 'boolean' || (payload.ok
            ? !Array.isArray(payload.sources) || payload.sources.length < 1
                || payload.sources.length > Expedition.capacity(payload.joint?.objective)
                || !payload.joint || typeof payload.joint !== 'object' || Array.isArray(payload.joint)
                || (Array.isArray(payload.joint.formingAccepted) ? !validFormingVerdict(payload.joint, payload.sources)
                    : !Array.isArray(payload.joint.memberGoals) || payload.joint.memberGoals.length !== payload.sources.length
                    || Object.keys(payload.joint).some(key => !['objective', 'memberGoals', 'wishFocus', 'dormantWishes',
                        'raidAssessment'].includes(key))
                    || payload.joint.raidAssessment !== undefined && !validRaidAssessment(payload.joint, payload.sources))
            : typeof payload.reason !== 'string')) return { ok: false, reason: 'invalid_party_goal_result' };
    }
    const meeting = ['command_request', 'command_ack'].includes(message.type)
        && (message.payload.requests || message.payload.results || []).some(row => row?.kind === 'meeting');
    if (meeting && (byteLength(message) > 768
        || !(message.payload.requests || message.payload.results).every(row => meetingIdentity(row)))) {
        return { ok: false, reason: 'invalid_meeting_command' };
    }
    // Serialising a page only to measure it costs as much as building it.
    // A sender that sized the page while building it passes that size, and
    // stamps the measured size on the message so the receiver can skip it.
    const bytes = Number.isFinite(options.bytes) && options.bytes >= 0 ? options.bytes : byteLength(message);
    if (!Number.isFinite(bytes) || bytes > Number(options.maxBytes || MAX_MESSAGE_BYTES)) {
        return { ok: false, reason: 'message_too_large', bytes };
    }
    const batchFields = {
        snapshot_page: 'rows',
        clan_social_page: 'rows',
        catalog_page: 'rows',
        command_request: 'requests',
        command_ack: 'results'
    };
    const batchField = batchFields[message.type];
    const batch = batchField ? message.payload[batchField] : null;
    if (batchField && (!Array.isArray(batch) || batch.length > Number(options.maxBatch || MAX_BATCH))) {
        return { ok: false, reason: 'batch_size' };
    }
    return { ok: true, bytes };
}

function meetingIdentity(value) {
    if (!value || value.kind !== 'meeting' || !Number.isSafeInteger(value.characterId) || value.characterId <= 0
        || typeof value.commandId !== 'string' || !value.commandId || value.commandId.length > 80) return null;
    if (value.frame !== undefined) {
        const frame = value.frame;
        if (!Array.isArray(frame) || frame.length !== 5 || ![1, 2].includes(frame[0]) || frame[1] !== value.commandId
            || !Number.isSafeInteger(frame[2]) || !Number.isSafeInteger(frame[3]) || frame[3] < 1 || frame[3] > 4
            || frame[2] < 0 || frame[2] >= frame[3] || typeof frame[4] !== 'string') return null;
    } else if (typeof value.ok !== 'boolean' || !Number.isSafeInteger(value.pageIndex)
        || value.pageIndex < -1 || value.pageIndex > 3) return null;
    return { characterId: value.characterId, commandId: value.commandId, kind: 'meeting' };
}

// Evidence on a refusal is advisory. Size the complete wire envelope, whose
// epoch and message ID can be much longer than the result row itself, and
// keep the refusal even when neither evidence form fits the meeting limit.
function fitMeetingAck(message, fallback) {
    const results = message?.type === 'command_ack' && message.payload?.results;
    if (!Array.isArray(results) || results.length !== 1 || !meetingIdentity(results[0])
        || results[0].ok !== false || !(results[0].priceEvidence || results[0].saleFingerprint || results[0].ownerChange)
        || byteLength(message) <= 768) return message;
    const { priceEvidence, saleFingerprint, ownerChange, ...result } = results[0];
    if (fallback) {
        const candidate = { ...message, payload: { ...message.payload, results: [{ ...result, priceEvidence: fallback }] } };
        if (byteLength(candidate) <= 768) return candidate;
    }
    return { ...message, payload: { ...message.payload, results: [result] } };
}
module.exports = {
    PROTOCOL_VERSION, MAX_BATCH, MAX_MESSAGE_BYTES, envelope, envelopeBytes, validateEnvelope,
    meetingIdentity, fitMeetingAck, byteLength
};
