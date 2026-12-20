'use strict';

const Council = require('./ClanCouncil');
const Social = require('./ClanSocialPolicy');
const Config = require('./ClanSimulationConfig');

function configured() {
    if (!Config.strategicManagementEnabled || !Config.llmGoalManagementEnabled) return false;
    const gateway = require('../Bot/AI/OpenRouterGateway');
    const config = gateway.config();
    return config.provider === 'deepseek' && gateway.isConfigured(config);
}

function memory(view, from, to, at) {
    const row = view.indexes?.get(from)?.get('clan:' + to);
    const relation = Social.relation(row, at);
    return { trust: Math.round(relation?.trust || 0), hostility: Math.round(relation?.hostility || 0),
        recent: (row?.reasons || []).slice(0, 3).map(r => r.type) };
}

function profile(clan, traits) {
    const { ambition, commitment, caution, sociability, assertiveness } = traits || {};
    return { id: clan.id, level: clan.level, leader: clan.leaderId, outlook: clan.outlook || require('./ClanOutlook').of(clan),
        traits: { ambition, commitment, caution, sociability, assertiveness } };
}

async function generate(input) {
    const Gateway = require('../Bot/AI/OpenRouterGateway');
    const Budget = require('../Bot/AI/BotInferenceBudget');
    const leader = input.clan.leader;
    const database = invoke('Database');
    if (database.isReady()) {
        const parties = [input.clan, input.partner].filter(Boolean);
        const rows = await database.fetchClanSimulationClans(parties.map(p => p.id));
        for (const party of parties) {
            const state = rows.find(row => row.clanId === party.id && row.mode === 'autonomous')?.state;
            const plan = state?.strategy;
            if (plan?.status === 'active' && state.goal?.controlledBy !== 'player') {
                party.strategy = { objective: plan.objective, percent: plan.percent, reason: plan.reason };
            }
        }
    }
    const vote = { type: 'string', enum: [input.action, 'defer'] };
    const joint = input.action === 'join' || input.action === 'agree';
    const responseSchema = { name: 'clan_diplomacy', schema: { type: 'object', additionalProperties: false,
        properties: { choice: vote, ...(joint ? { partnerChoice: vote } : {}),
            reason: { type: 'string', enum: ['trust', 'danger', 'strength', 'peace', 'loyalty', 'revenge', 'caution'] },
            explanation: { type: 'string', description: 'Russian clan chat, up to 128 characters' } },
        required: joint ? ['choice', 'partnerChoice', 'reason'] : ['choice', 'reason'] } };
    const messages = [{ role: 'system', content: 'Decide a Lineage 2 clan proposal. Only the proposed action or defer for one hour is possible. '
        + 'Respect current clan development priorities, leader personality, recent help or aggression, available fighters and losses. Traits range from 0 to 1. '
        + (joint ? 'Negotiate as both leaders. Give independent votes for clan and partner. Both must accept the exact proposed terms. ' : '')
        + 'Include a short Russian explanation for clanmates. No IDs, invented facts or claims that an action succeeded.' },
    { role: 'user', content: JSON.stringify(input) }];
    const maxTokens = 160;
    const admission = Budget.reserveForBotId(leader, { event: 'clan_diplomacy', priority: 'background',
        estimatedPromptTokens: Math.ceil(JSON.stringify({ messages, responseSchema }).length / 4), maxCompletionTokens: maxTokens });
    if (!admission.ok) return null;
    let result;
    try {
        Budget.markStarted(admission.reservation);
        result = await Gateway.request({ config: Gateway.config({ maxTokens, timeoutMs: 12000, reasoningEffort: 'off' }),
            source: 'clan_diplomacy', botId: leader, circuitKey: 'clan-diplomacy', sessionId: 'diplomacy:' + input.clan.id,
            messages, responseSchema, maxPromptTokens: 1800, maxCompletionTokens: maxTokens, repairSchema: false });
        if (!result.ok) return null;
        const { choice, partnerChoice, reason, explanation } = result.data;
        return { allowed: choice === input.action && (!joint || partnerChoice === input.action),
            reason, explanation: Council.line(explanation) };
    } finally { Budget.settle(admission.reservation, result?.usage); }
}

// Nothing here mutates the world. The director or alliance writer must propose
// the same legal action again before a vote can be used. No network await in a
// simulation pulse or a SQLite transaction.
class Consultations {
    constructor() { this.entries = new Map(); }
    lookup(key, at) {
        const entry = this.entries.get(key);
        return entry && entry.until > at ? entry : null;
    }
    start(key, input, at) {
        for (const [k, old] of this.entries) if (old.until <= at) this.entries.delete(k);
        const entry = { pending: true, until: at + 2 * 60000 };
        this.entries.set(key, entry);
        entry.done = generate(input).catch(() => null).then(result => {
            entry.pending = false;
            entry.vote = result;
            entry.until = at + (result?.allowed === false ? Social.HOUR : Math.max(5 * 60000, require('./ClanWarConfig').reviewMs * 2));
        });
        return entry;
    }
}

function announce(clan, text) {
    const leader = clan.members.find(m => m.id === clan.leaderId);
    if (!leader || !text) return;
    const packet = invoke('GameServer/Network/Response').speak({ fetchId: () => leader.id,
        fetchName: () => leader.name }, { kind: 4, text: text.slice(0, 190) });
    for (const session of require('./ClanService').onlineSessions(clan)) session.dataSendToMe(packet);
}

module.exports = { configured, memory, profile, Consultations, announce };
