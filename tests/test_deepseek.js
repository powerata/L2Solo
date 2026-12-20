'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('../src/Global');
const DeepSeek = require('../src/DeepSeek');
const Gateway = invoke('GameServer/Bot/AI/OpenRouterGateway');
const Budget = invoke('GameServer/Bot/AI/BotInferenceBudget');
const Strategy = invoke('GameServer/Clan/ClanStrategyService');
const Council = invoke('GameServer/Clan/ClanCouncil');
const Report = invoke('GameServer/Clan/PlayerClanReport');
const Equipment = invoke('GameServer/Clan/ClanEquipmentService');
const History = invoke('GameServer/Bot/AI/BotClanConversationStore');
const Response = invoke('GameServer/Network/Response');
const Database = invoke('Database');
const { ClanWarDirector } = require('../src/GameServer/Clan/ClanWarDirector');
const WarView = require('../src/GameServer/Clan/ClanWarView');
const Diplomacy = require('../src/GameServer/Clan/ClanDiplomacy');
const home = process.cwd();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-l2-'));
const endpoint = 'https://api.deepseek.com/chat/completions';
const at = Date.parse('2026-12-14T07:00:00Z');
const usage = { prompt_tokens: 1000, prompt_cache_hit_tokens: 500, completion_tokens: 50 };
let calls = [], answer;
function ledger() {
    const body = { model: 'deepseek-flash', messages: [], max_tokens: 100 };
    assert.equal(DeepSeek.cost(usage, at), 213000);
    assert.equal(DeepSeek.cost(usage, at + 5 * 86400000), 106500);
    const cfg = { monthlyUsd: 0.0007, diplomacyUsd: 0.00024, chatUsd: 0.00024 };
    const hold = source => DeepSeek.reserve(cfg, body, source, root, at);
    const peek = () => DeepSeek.status(cfg, root, at);
    const a = hold('clan_chat');
    assert.equal(hold('party_router').error, 'monthly_budget', 'parallel chat holds count');
    const b = hold('clan_diplomacy');
    assert.equal(hold('clan_diplomacy').error, 'monthly_budget');
    assert.equal(a.settle(usage), 0.000213);
    assert.equal(a.settle(usage), null);
    b.settle(usage);
    assert.equal(peek().used.total, 0.000426);
    const c = hold('clan_strategy');
    assert.equal(hold('clan_strategy').error, 'monthly_budget');
    assert.equal(c.settle(null), null);
    assert(peek().used.reserved > 0, 'lost response remains covered');
    assert.equal(DeepSeek.status(cfg, root, at + 30 * 86400000).used.total, 0);
    const other = { monthlyUsd: 0.001, chatUsd: 0.0005, diplomacyUsd: 0.0005 };
    assert.equal(DeepSeek.status(other, root, at).limits.strategy, 0);
    assert(!DeepSeek.reserve(other, body, 'clan_strategy', root, at).error, 'strategy can spend unclaimed money');
    assert.equal(DeepSeek.reserve(cfg, { ...body, model: 'unknown' }, 'clan_strategy', root).error, 'deepseek_unpriced_model');
    assert.equal(DeepSeek.reserve(cfg, body, 'clan_strategy', __filename).error, 'budget_unavailable');
}
async function gateway() {
    options.default.AI = { enabled: true, model: 'deepseek-flash', apiUrl: endpoint, apiKey: 'fixture', maxConcurrentRequests: 2 };
    assert.equal(Gateway.config().provider, 'deepseek');
    assert(!Gateway.isConfigured(Gateway.config({ apiKey: '' })));
    assert.equal(Gateway.config().partyRouterModel, 'deepseek-flash');
    const input = { messages: [{ role: 'system', content: 'Pick a plan.' }], source: 'clan_chat',
        responseSchema: Strategy.schema([{ id: 'recruit' }]), repairSchema: false };
    Gateway.setTransport(async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return { ok: true, json: async () => ({ usage, choices: [{ message: { content: JSON.stringify(answer) } }] }) };
    });
    answer = { choice: 'invented', reason: 'progression' };
    const invalid = await Gateway.request(input);
    assert.equal(invalid.reason, 'schema_error');
    assert.equal(invalid.usage.cachedPromptTokens, 500);
    assert(invalid.usage.cost > 0, 'invalid JSON choices still cost tokens');
    const { url, body } = calls[0];
    assert.equal(url, endpoint);
    assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.response_format.type, 'json_object');
    assert(!body.provider && !body.reasoning_effort && body.max_tokens);
    assert.match(body.messages[0].content, /JSON Schema.*recruit/);
    assert.equal(input.messages[0].content, 'Pick a plan.');
    options.default.AI.chatUsd = 0;
    for (const source of ['cold_chat', 'clan_chat', 'party_router', 'conversation_summary', 'hot_brain'])
        assert.equal((await Gateway.request({ ...input, source, interactive: true })).reason, 'monthly_budget');
    assert.equal(calls.length, 1);
    options.default.AI.strategyThinking = true;
    answer = { choice: 'recruit', reason: 'readiness' };
    const decision = await Gateway.request({ ...input, source: 'clan_strategy', config: Strategy.configured() });
    assert(decision.ok);
    assert.equal(calls.at(-1).body.thinking.type, 'enabled');
    assert.equal(calls.at(-1).body.max_tokens, 1024);
    options.default.AI.strategyThinking = false;
    assert(!JSON.stringify(Gateway.budgetStatus()).includes('fixture'));
    const chat = Budget.reserveForBotId(88, { bypass: true });
    const queued = Budget.reserveForBotId(89, { bypass: true });
    assert(queued.queued);
    const strategy = Budget.reserveForBotId(90, { event: 'clan_strategy' });
    assert(strategy.ok);
    Budget.settle(strategy.reservation);
    Budget.settle(chat.reservation);
    Budget.settle((await queued.ready).reservation);
    Budget.reset();
}

async function strategy() {
    assert.equal(Council.proposal('КЛ, давай наберём хила!'), 'recruit');
    assert.equal(Council.proposal('Давайте не копить адену'), null);
    assert.equal(Council.line('https://bad.invalid спам'), '');
    const members = [1, 2, 3].map(id => ({ id, characterId: id, level: 30, classId: 4, name: 'Member' + id,
        isPlayer: id === 3, phase: 'cold', inventory: {}, stats: {},
        persona: { primaryDrive: 'progression', traits: { ambition: 1, assertiveness: 1 } } }));
    const clan = { id: 8, leaderId: 1, level: 1, members, state: { mode: 'autonomous' } };
    const inputs = { warehouse: [], halls: [], plans: new Map() };
    Equipment.activeRaidPartyForClan = () => null;
    Equipment.raidAssemblyCommitted = () => false;
    Database.fetchClanEquipmentAchievements = async () => ({ upgrades: 0 });
    Database.updateAutonomousClanStrategy = async ({ strategy }) => ({ ok: true, state: { ...clan.state, strategy } });
    History.recent = async () => [{ role: 'player', playerId: 3, text: 'Предлагаю набрать хила. SECRET' },
        { role: 'player', playerId: 99, text: 'Пора копить адену' }];
    answer = { choice: 'recruit', reason: 'readiness', announcement: 'Нужен хил, открываю набор.' };
    assert((await Strategy.review(clan, { inputs, now: at })).pending);
    await Strategy.waitFor(clan.id);
    await Strategy.review(clan, { inputs, now: at + 1 });
    const plan = clan.state.strategy;
    assert.equal(plan.source, 'llm');
    assert.equal(plan.announcement, answer.announcement);
    const prompt = calls.at(-1).body.messages[1].content;
    assert(!prompt.includes('SECRET'));
    assert.deepEqual(JSON.parse(prompt).council.playerSuggestions, [{ choice: 'recruit', reputation: 'neutral' }]);
    const lines = [];
    Response.speak = (actor, message) => ({ id: actor.fetchId(), ...message });
    const session = { actor: {}, dataSendToMe: message => lines.push(message) };
    Report.notify(session, clan, {});
    Report.notify(session, clan, clan.state);
    Report.notify(session, clan, clan.state);
    assert.deepEqual(lines[0], { id: 1, kind: 4, text: answer.announcement });
    assert.equal(lines.length, 2);
    assert.equal(lines[1].id, 2, 'one dissenting member, no repeats on the next pulse');
    Budget.reset();
}

async function diplomacy() {
    const clan = { id: 10, level: 3, leaderId: 11, members: Array(15).fill({ id: 11 }) };
    const target = { ...clan, id: 20, leaderId: 25 };
    const view = new WarView();
    view.accept({ fromClanId: 20, toClanId: 10, active: 1, revision: 1, declaredAt: at });
    const actions = [];
    const director = new ClanWarDirector({ database: {
        saveClanWarPlan: async (_id, revision) => ({ ok: true, row: { revision: revision + 1 } })
    }, clans: { findById: () => target }, social: { clans: new Map() }, now: () => at,
    war: { view, combatAt: () => 0, transition: async (_, id, action) => { actions.push([id, action]); return { ok: true }; } },
    personaFor: () => ({ traits: { commitment: 1, assertiveness: 1, ambition: 1 } }) });
    director.active = true; director.autonomous.add(10); director.ownMembers = () => clan.members;
    answer = { choice: 'defer', reason: 'caution' };
    const count = calls.length;
    await director.review(clan, at);
    await Array.from(director.consultations.entries.values())[0].done;
    await director.review(clan, at + 60001);
    await director.review(clan, at + 120002);
    assert.equal(calls.length, count + 1);
    assert.deepEqual(actions, []);
    assert(director.plans.get(10).diplomacy.deferUntil > at);
    answer = { choice: 'declare', reason: 'loyalty' };
    await director.review(clan, at + 3600001);
    await Array.from(director.consultations.entries.values())[0].done;
    assert.deepEqual(actions, []);
    await director.review(clan, at + 3660002);
    assert.deepEqual(actions, [[20, 'declare']]);
    view.accept({ fromClanId: 10, toClanId: 20, active: 1, revision: 2, declaredAt: at });
    director.database.fetchClanWarPressure = async () => [{ enemyClanId: 20, losses: 20, victims: 14, kills: 0, combatAt: at + 3700000 }];
    await director.review(clan, at + 3720003);
    assert.deepEqual(actions.at(-1), [20, 'withdraw']);
    assert.equal(calls.length, count + 2, 'emergency withdrawal skips the model');
    const cache = new Diplomacy.Consultations();
    answer = { choice: 'join', partnerChoice: 'defer', reason: 'caution' };
    const entry = cache.start('ally', { clan: { id: 10, leader: 16 }, action: 'join' }, at);
    await entry.done;
    assert.equal(entry.vote.allowed, false);
    assert(Gateway.budgetStatus().used.diplomacy > 0);
    assert.equal(Budget.globalStatus().inFlight, 0);
    options.default.AI.monthlyUsd = 0;
    const baseline = calls.length;
    const denied = await Gateway.request({ source: 'clan_strategy', messages: [] });
    assert.equal(denied.reason, 'monthly_budget');
    assert.equal(denied.telemetry.attempts, 0);
    assert.equal(calls.length, baseline);
}
(async () => {
    try {
        ledger();
        process.chdir(root);
        await gateway();
        await strategy();
        await diplomacy();
        console.log('DeepSeek Flash protocol, ledger, limits, council and diplomacy passed');
    } finally {
        process.chdir(home);
        Gateway.resetTransport();
        Budget.reset();
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
