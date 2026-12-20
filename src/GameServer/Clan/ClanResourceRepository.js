'use strict';
const Hall = require('../ClanHall/Policy');
const Rules = require('./ClanWarRules');
const { CONTACT } = require('./ClanResourcePolicy');

function install(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS clan_resource_memory (
        clanId INTEGER PRIMARY KEY REFERENCES clans(id) ON DELETE CASCADE,
        events TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS clan_resource_agreements (
        pair TEXT NOT NULL, spotId TEXT NOT NULL,
        clanId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
        partnerId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
        untilAt INTEGER NOT NULL, terms TEXT NOT NULL,
        PRIMARY KEY(pair,spotId), CHECK(clanId <> partnerId));`);
}

function create({ one, all, write, enqueue, inTransaction, generatedBotRow, now }) {
    function party(id, leaderId) {
        const row = one(`SELECT c.id,c.level,c.leaderId,s.stateJson,l.username,b.accountName,b.statsJson
            FROM clans c JOIN clan_simulation_clans s ON s.clanId=c.id AND s.mode='autonomous'
            JOIN characters l ON l.id=c.leaderId AND l.clanId=c.id LEFT JOIN bot_life_state b ON b.characterId=l.id
            WHERE c.id=? AND c.leaderId=? AND c.dissolvingExpiryTime=0`, [id, leaderId]);
        if (!row || !generatedBotRow(row)) return null;
        const state = JSON.parse(row.stateJson);
        return state.goal?.controlledBy === 'player' ? null : { ...row, state };
    }
    function budget(a) {
        const cash = all('SELECT * FROM clan_warehouse_items WHERE clanId=? AND selfId=57 ORDER BY id', [a.id]);
        const hall = one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='clan_halls'")
            && one('SELECT id,functionsJson FROM clan_halls WHERE ownerId=?', [a.id]);
        const maintenance = hall ? Hall.reserve(Hall.definition(hall.id), JSON.parse(hall.functionsJson || '{}')) : 0;
        return { cash, free: Hall.freeAdena(cash, a, 'autonomous', a.state.goal) - maintenance };
    }
    // Both treasury entries, both warehouse revisions and the agreement commit
    // together. No player wallet or reserved stack funds a bot negotiation.
    function transfer(a, b, cash, terms, at) {
        const amount = terms.fee, key = ['agreement', a.id, b.id, terms.kind, terms.spotId, terms.at].join(':');
        let remaining = amount;
        for (const row of cash) {
            const take = Math.min(remaining, row.amount - row.reservedAmount);
            if (take <= 0) continue;
            if (take === row.amount) write('DELETE FROM clan_warehouse_items WHERE id=?', [row.id]);
            else write('UPDATE clan_warehouse_items SET amount=amount-?,updatedAt=? WHERE id=?', [take, at, row.id]);
            remaining -= take;
            if (!remaining) break;
        }
        if (remaining) throw Error('agreement funding changed');
        const stack = one('SELECT id,amount FROM clan_warehouse_items WHERE clanId=? AND selfId=57 ORDER BY id LIMIT 1', [b.id]);
        if (stack) {
            if (!Number.isSafeInteger(stack.amount + amount)) throw Error('agreement treasury overflow');
            write('UPDATE clan_warehouse_items SET amount=amount+?,updatedAt=? WHERE id=?', [amount, at, stack.id]);
        } else write(`INSERT INTO clan_warehouse_items(clanId,selfId,name,kind,amount,createdAt,updatedAt)
            VALUES (?,57,'Adena',?,?,?,?)`, [b.id, cash[0].kind, amount, at, at]);
        for (const c of [a, b]) {
            const revision = Number(c.state.warehouseRevision || 0) + 1;
            write(`UPDATE clan_simulation_clans SET stateJson=json_set(stateJson,'$.warehouseRevision',?),updatedAt=?
                WHERE clanId=?`, [revision, at, c.id]);
            write(`INSERT INTO clan_warehouse_ledger(clanId,characterId,selfId,amount,operation,resolveKey,warehouseRevision,createdAt)
                VALUES(?,?,57,?,?,?,?,?)`, [c.id, c.leaderId, amount, c === a ? 'agreement_out' : 'agreement_in', key, revision, at]);
        }
    }
    return {
        fetchClanResources(at) {
            return enqueue(() => ({
                memories: all('SELECT clanId,events FROM clan_resource_memory').map(r => [r.clanId, JSON.parse(r.events)]),
                agreements: all('SELECT terms FROM clan_resource_agreements WHERE untilAt>?', [at]).map(r => JSON.parse(r.terms))
            }), { operation: 'clan-resources:read', read: true });
        },
        saveClanResources(rows) {
            return inTransaction(() => {
                for (const [clanId, events] of rows) write(`INSERT INTO clan_resource_memory(clanId,events)
                    SELECT id,? FROM clans WHERE id=? ON CONFLICT(clanId) DO UPDATE SET events=excluded.events`,
                [JSON.stringify(events), clanId]);
            }, 'clan-resources:memory');
        },
        // A paid pass is delivered on signature. A protection contract pays
        // once, only on the provider's recorded defence of the agreed ground.
        commitClanAgreement(terms, delivery, valid) {
            return inTransaction(() => {
                const at = now(), { clanId, partnerId, leader, partnerLeader, spotId, fee, kind } = terms;
                if (!Rules.id(clanId) || !Rules.id(partnerId) || clanId === partnerId || !valid()
                    || !Number.isSafeInteger(fee) || fee < 0 || !Number.isSafeInteger(terms.until)
                    || terms.until <= at || at < terms.at || !['farm', 'non_aggression', 'protection',
                        'paid_access', 'joint_capture', 'joint_raid'].includes(kind)
                    || (kind === 'non_aggression') !== (spotId === '')
                    || (fee > 0) !== ['paid_access', 'protection'].includes(kind)) return null;
                const pair = Rules.pairKey(clanId, partnerId);
                const previous = one('SELECT terms FROM clan_resource_agreements WHERE pair=? AND spotId=?', [pair, spotId]);
                const old = previous && JSON.parse(previous.terms);
                if (delivery) {
                    if (kind !== 'protection' || !old || old.settled || old.at !== terms.at
                        || old.clanId !== clanId || old.fee !== fee || old.enemyClanId !== terms.enemyClanId) return null;
                } else if (old?.until > at || terms.at < terms.witnessAt || at - terms.witnessAt > CONTACT) return null;
                const a = party(clanId, leader), b = party(partnerId, partnerLeader);
                if (!a || !b) return null;
                const war = one(`SELECT MAX(active) active,MAX(revision) revision FROM clan_war_declarations
                    WHERE (fromClanId=? AND toClanId=?) OR (fromClanId=? AND toClanId=?)`,
                [clanId, partnerId, partnerId, clanId]);
                if (war.active || (war.revision || 0) !== terms.warRevision) return null;
                const pay = !!delivery || kind === 'paid_access';
                if (fee) {
                    const { cash, free } = budget(a);
                    if (free < fee) return null;
                    if (pay) transfer(a, b, cash, terms, at);
                }
                const saved = { ...terms, paidBy: fee ? clanId : 0, settled: pay ? fee : 0 };
                write(`INSERT INTO clan_resource_agreements(pair,spotId,clanId,partnerId,untilAt,terms)
                    VALUES(?,?,?,?,?,?) ON CONFLICT(pair,spotId) DO UPDATE SET clanId=excluded.clanId,
                    partnerId=excluded.partnerId,untilAt=excluded.untilAt,terms=excluded.terms`,
                [pair, spotId, clanId, partnerId, saved.until, JSON.stringify(saved)]);
                return saved;
            }, 'clan-resources:agreement');
        }
    };
}
module.exports = { create, install };
