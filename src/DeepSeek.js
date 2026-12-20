'use strict';

// Also packaged with the desktop launcher. One ledger per installation, independent
// of the selected world, game clock, backups and the lifetime of either process.
const path = require('node:path');
const fs = require('node:fs');
const NANO = 1e9;
const defaults = { monthlyUsd: 25, diplomacyUsd: 6, chatUsd: 4 };
const flash = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
function direct(url) {
    try { return new URL(url).hostname === 'api.deepseek.com'; } catch { return false; }
}

function prepare(body, schema) {
    const { json_schema: spec } = body.response_format || {};
    schema ||= spec?.schema;
    if (schema) {
        body.response_format = { type: 'json_object' };
        const instruction = 'Return a single JSON object satisfying this JSON Schema. Use only its listed keys and values. '
            + JSON.stringify(schema);
        const [first, ...rest] = body.messages;
        body.messages = first?.role === 'system'
            ? [{ ...first, content: first.content + '\n' + instruction }, ...rest]
            : [{ role: 'system', content: instruction }, ...body.messages];
    }
    const thinking = !!body.reasoning_effort && body.reasoning_effort !== 'none';
    body.thinking = { type: thinking ? 'enabled' : 'disabled' };
    if (!thinking) delete body.reasoning_effort;
    if (thinking) delete body.temperature;
    body.max_tokens = body.max_tokens || body.max_completion_tokens || 512;
    delete body.max_completion_tokens;
    return body;
}

// https://api-docs.deepseek.com/quick_start/pricing/ — integer nanodollars.
// Chinese public holidays are counted as ordinary weekdays (upper estimate).
function cost(usage, at) {
    const prompt = usage?.prompt_tokens, output = usage?.completion_tokens;
    if (![prompt, output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    const hit = Number.isSafeInteger(cached) && cached >= 0 && cached <= prompt ? cached : 0;
    const date = new Date(at), hour = date.getUTCHours();
    const peak = date.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
    return ((prompt - hit) * 150 + hit * 3 + output * 600) * (peak ? 2 : 1);
}

function limits(config = {}) {
    const amount = key => {
        const value = Number(config[key] ?? defaults[key]);
        return Number.isFinite(value) && value >= 0 ? Math.floor(value * NANO) : 0;
    };
    const total = amount('monthlyUsd'), diplomacy = Math.min(total, amount('diplomacyUsd'));
    const chat = Math.min(total - diplomacy, amount('chatUsd'));
    return { total, strategy: total - diplomacy - chat, diplomacy, chat };
}

function category(source) {
    if (source === 'clan_strategy' || source === 'clan_goal_brain') return 'strategy';
    return source === 'clan_diplomacy' ? 'diplomacy' : 'chat';
}

function ledger(root, write, fn) {
    const file = path.resolve(root, '.l2solo', 'deepseek.sqlite');
    if (!write && !fs.existsSync(file)) return fn(null);
    const { DatabaseSync } = require('node:sqlite');
    if (write) fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file, { readOnly: !write });
    try {
        db.exec('PRAGMA busy_timeout=100');
        if (write) db.exec(`BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS spending (
              month TEXT, category TEXT, spent INTEGER DEFAULT 0, reserved INTEGER DEFAULT 0,
              requests INTEGER DEFAULT 0, PRIMARY KEY(month, category))`);
        const result = fn(db);
        if (write) db.exec('COMMIT');
        return result;
    } finally { db.close(); }
}

function totals(db, month) {
    const rows = db?.prepare('SELECT * FROM spending WHERE month=?').all(month) || [];
    const result = { total: 0, reserved: 0, strategy: 0, diplomacy: 0, chat: 0, requests: 0 };
    for (const row of rows) {
        result[row.category] = row.spent + row.reserved;
        result.total += result[row.category];
        result.reserved += row.reserved;
        result.requests += row.requests;
    }
    return result;
}

function status(config, root = process.cwd(), at = Date.now()) {
    const month = new Date(at).toISOString().slice(0, 7);
    const dollars = values => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, k === 'requests' ? v : v / NANO]));
    try {
        const used = ledger(root, false, db => totals(db, month));
        return { month, limits: dollars(limits(config)), used: dollars(used) };
    } catch { return { month, error: 'budget_unavailable' }; }
}

// Hold peak rates before dispatch. Allow one input token per UTF-8 byte plus
// message framing. A lost response or a crash cannot silently refund the call.
function reserve(config, body, source, root = process.cwd(), at = Date.now()) {
    if (!flash.has(body.model)) return { error: 'deepseek_unpriced_model' };
    const month = new Date(at).toISOString().slice(0, 7), group = category(source), cap = limits(config);
    const bytes = Buffer.byteLength(JSON.stringify(body)) + 128 + body.messages.length * 32;
    const hold = bytes * 300 + body.max_tokens * 1200;
    if (!Number.isSafeInteger(hold) || !Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0)
        return { error: 'deepseek_invalid_limit' };
    if (hold > cap.total || group !== 'strategy' && hold > cap[group]) return { error: 'monthly_budget' };
    try {
        return ledger(root, true, db => {
            const used = totals(db, month);
            if (used.total + hold > cap.total || group !== 'strategy' && used[group] + hold > cap[group])
                return { error: 'monthly_budget' };
            db.prepare(`INSERT INTO spending (month,category,reserved,requests) VALUES (?,?,?,1)
                ON CONFLICT(month,category) DO UPDATE SET reserved=reserved+excluded.reserved, requests=requests+1`)
                .run(month, group, hold);
            let settled = false;
            return { settle(usage) {
                const charge = cost(usage, at);
                if (settled || charge === null) return null;
                settled = true;
                try {
                    ledger(root, true, conn => conn.prepare(`UPDATE spending SET reserved=reserved-?,spent=spent+?
                        WHERE month=? AND category=?`).run(hold, charge, month, group));
                    return charge / NANO;
                } catch { return null; } // The original reservation remains charged.
            } };
        });
    } catch { return { error: 'budget_unavailable' }; }
}

module.exports = { direct, prepare, reserve, status, defaults, cost };
