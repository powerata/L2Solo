'use strict';

// Physical instance IDs are the source of truth. Existing gear has no reliable
// ownership history and stays personal. A loan keeps its slot even in the bag.
function install(db) {
    const columns = db.prepare('PRAGMA table_info(items)').all();
    for (const column of ['clanOwnerId', 'clanLoanSlot']) {
        if (!columns.some(c => c.name === column)) db.exec('ALTER TABLE items ADD COLUMN ' + column + ' INTEGER NOT NULL DEFAULT 0');
    }
    db.exec(`
        CREATE INDEX IF NOT EXISTS clan_gear_holder ON items(clanOwnerId, characterId) WHERE clanOwnerId > 0;
        CREATE TRIGGER IF NOT EXISTS clan_gear_delete BEFORE DELETE ON items WHEN OLD.clanOwnerId > 0
        BEGIN SELECT RAISE(ABORT, 'clan gear is on loan'); END;
        CREATE TRIGGER IF NOT EXISTS clan_gear_update BEFORE UPDATE ON items
        WHEN OLD.clanOwnerId > 0 AND (NEW.id != OLD.id OR NEW.characterId != OLD.characterId OR NEW.selfId != OLD.selfId
            OR NEW.amount != OLD.amount OR NEW.enchant != OLD.enchant OR NEW.petData IS NOT OLD.petData
            OR NEW.clanOwnerId NOT IN (0, OLD.clanOwnerId) OR NEW.clanLoanSlot != OLD.clanLoanSlot)
        BEGIN SELECT RAISE(ABORT, 'clan gear is on loan'); END;
        CREATE TRIGGER IF NOT EXISTS clan_gear_unsync AFTER UPDATE OF clanOwnerId ON items
        WHEN OLD.clanOwnerId != NEW.clanOwnerId
        BEGIN DELETE FROM bot_items_synced WHERE characterId IN (OLD.characterId, NEW.characterId); END;

        CREATE TABLE IF NOT EXISTS clan_gear_offers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clanId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
            characterId INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
            warehouseId INTEGER NOT NULL REFERENCES clan_warehouse_items(id) ON DELETE CASCADE,
            slot INTEGER NOT NULL, expiresAt INTEGER NOT NULL, reason TEXT NOT NULL,
            UNIQUE (warehouseId, characterId)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS clan_gear_reserved ON clan_gear_offers(warehouseId) WHERE expiresAt > 0;
        CREATE UNIQUE INDEX IF NOT EXISTS clan_gear_offered_slot ON clan_gear_offers(characterId, slot) WHERE expiresAt > 0;
        CREATE TABLE IF NOT EXISTS clan_gear_requests (
            characterId INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
            clanId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
            itemId INTEGER NOT NULL, slot INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS clan_gear_commissions (
            characterId INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
            clanId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
            recipientId INTEGER NOT NULL, goalKey TEXT NOT NULL,
            itemId INTEGER NOT NULL, slot INTEGER NOT NULL, receivedId INTEGER
        );
        CREATE INDEX IF NOT EXISTS clan_gear_commission_clan ON clan_gear_commissions(clanId);

        -- The buyer, crafter and loot resolver all materialize a new physical copy.
        -- Never tag a same-template personal item that predates the assignment.
        CREATE TRIGGER IF NOT EXISTS clan_gear_receipt AFTER INSERT ON items
        WHEN NEW.clanOwnerId = 0 AND NEW.amount = 1 AND EXISTS (
            SELECT 1 FROM clan_gear_commissions q JOIN characters c ON c.id = q.characterId AND c.clanId = q.clanId
                JOIN bot_life_state l ON l.characterId = c.id
                JOIN clan_simulation_clans s ON s.clanId = c.clanId
            WHERE q.characterId = NEW.characterId AND q.itemId = NEW.selfId AND q.receivedId IS NULL
              AND q.goalKey IN (json_extract(l.statsJson, '$.equipmentPlan.clanGoal.goalKey'),
                  json_extract(s.stateJson, '$.goal.goalKey'), json_extract(s.stateJson, '$.productionGoal.goalKey')))
        BEGIN
            UPDATE items SET (clanOwnerId, clanLoanSlot) =
                (SELECT clanId, slot FROM clan_gear_commissions WHERE characterId = NEW.characterId)
                WHERE id = NEW.id;
            UPDATE clan_gear_commissions SET receivedId = NEW.id WHERE characterId = NEW.characterId;
        END;
    `);
}

const OFFER_TIME = 24 * 60 * 60 * 1000;

function installSets(db) {
    const columns = db.prepare('PRAGMA table_info(clan_gear_offers)').all();
    for (const column of ['setId', 'productId']) {
        if (!columns.some(c => c.name === column)) db.exec('ALTER TABLE clan_gear_offers ADD COLUMN ' + column + ' INTEGER NOT NULL DEFAULT 0');
    }
}

function create({ all, one, write, enqueue, inTransaction, now, coldSimulationRow, jsonObject, bagRevisionSet, InventorySummary }) {
    function revision(clanId, at) {
        const sim = one('SELECT stateJson FROM clan_simulation_clans WHERE clanId=?', [clanId]);
        const state = jsonObject(sim?.stateJson);
        const value = Math.max(Number(state.warehouseRevision || 0), Number(one(
            'SELECT MAX(warehouseRevision) AS n FROM clan_warehouse_ledger WHERE clanId=?', [clanId]).n || 0)) + 1;
        if (sim) {
            state.warehouseRevision = value;
            state.updatedAt = Math.max(at, Number(state.updatedAt || 0) + 1);
            write('UPDATE clan_simulation_clans SET stateJson=?, updatedAt=? WHERE clanId=?',
                [JSON.stringify(state), state.updatedAt, clanId]);
        }
        return value;
    }

    function ledger(clanId, id, row, op, rev, at, key) {
        write(`INSERT INTO clan_warehouse_ledger(clanId, characterId, selfId, amount, operation, resolveKey, warehouseRevision, createdAt)
            VALUES (?, ?, ?, 1, ?, ?, ?, ?)`, [clanId, id, row.selfId, op, key, rev, at]);
    }

    function returnItems(clanId, id, rows, rev, at) {
        for (const row of rows) {
            if (row.clanOwnerId !== clanId || row.amount !== 1) throw Error('invalid clan loan');
            const item = require('./ClanWarehouseEquipmentPolicy').materialize(row);
            const put = write(`INSERT INTO clan_warehouse_items(clanId,selfId,name,kind,amount,enchant,petData,createdAt,updatedAt)
                VALUES (?,?,?,?,1,?,?,?,?)`, [clanId, row.selfId, row.name, item?.fetchKind() || '', row.enchant, row.petData, at, at]);
            const unlocked = write('UPDATE items SET clanOwnerId=0 WHERE id=? AND characterId=? AND clanOwnerId=?',
                [row.id, id, clanId]);
            if (unlocked.affectedRows !== 1) throw Error('loan ownership changed');
            write('DELETE FROM items WHERE id=? AND characterId=?', [row.id, id]);
            ledger(clanId, id, row, 'deposit', rev, at, 'gear-return:' + row.id + ':' + put.insertId);
        }
    }

    // Only replace the affected inventory entries. A background member can have
    // unmaterialized loot or a pending town visit unrelated to this exchange.
    function sync(id, changed, event, at) {
        const life = coldSimulationRow(id);
        if (!life) return null;
        const Life = invoke('GameServer/Bot/Population/BotLifeState');
        const inventory = InventorySummary.read(life.inventorySummary);
        const physical = Life.inventorySummaryFromItems(all('SELECT * FROM items WHERE characterId=? AND amount>0', [id]));
        for (const item of changed) {
            if (physical[item.selfId]) inventory[item.selfId] = physical[item.selfId];
            else delete inventory[item.selfId];
        }
        const summary = InventorySummary.saved(inventory);
        const stats = jsonObject(life.statsJson);
        if (event.operation === 'gear_commission' && event.goalKey && stats.equipmentPlan?.clanGoal?.goalKey === event.goalKey) {
            delete stats.equipmentPlan;
        }
        stats.equipment = Life.equipmentSummaryFromInventory(inventory);
        stats.clanGearExchangeRevision = Number(life.simulationRevision || 0) + 1;
        stats.lastClanWarehouseTransfer = event;
        write(`UPDATE bot_life_state SET inventorySummary=?, ` + bagRevisionSet('?') + `, statsJson=?,
            simulationRevision=simulationRevision+1, updatedAt=? WHERE characterId=?`,
        [summary, summary, JSON.stringify(stats), at, id]);
        return coldSimulationRow(id);
    }

    function release(offer) {
        if (offer.expiresAt <= 0) return;
        write('UPDATE clan_warehouse_items SET reservedAmount=reservedAmount-1 WHERE id=? AND reservedAmount>0', [offer.warehouseId]);
        write('UPDATE clan_gear_offers SET expiresAt=0 WHERE id=?', [offer.id]);
    }
    function group(offer) {
        return offer.setId ? all(`SELECT * FROM clan_gear_offers WHERE characterId=? AND clanId=?
            AND setId=? AND expiresAt=? ORDER BY id`, [offer.characterId, offer.clanId, offer.setId, offer.expiresAt]) : [offer];
    }
    // Keep the original in the warehouse until this transaction commits.
    // An ambiguous pair of sealed gloves is resolved by the selected set.
    function product(row, productId) {
        if (!productId || productId === row.selfId) return row;
        if (row.petData || !require('../Items/C4Unseal').resolve(row.selfId, productId)) return null;
        const item = require('../Item/ItemTemplateIndex').findFinite(invoke('GameServer/DataCache').items, productId);
        return item && { ...row, selfId: productId, name: item.template.name, kind: item.template.kind };
    }
    function single(member, rows, stock, offer, productId) {
        const item = product(stock, offer ? offer.productId : productId);
        if (!item) return null;
        const fit = require('./ClanWarehouseEquipmentPolicy').plan(member, rows,
            offer ? { ...item, reservedAmount: item.reservedAmount - 1 } : item);
        return fit && { ...fit, available: [item] };
    }
    // Called inside the exchange transaction. Prefer failing a stale offer
    // to replacing a different piece or borrowing a second copy from stock.
    function bundle(member, rows, stock, setId, offers, warehouseIds) {
        const Sets = require('./ClanArmorSet');
        const ids = offers.length ? offers.map(row => row.warehouseId) : warehouseIds;
        if (!ids?.includes(stock.id) || ids.length > Sets.required(setId).length) return null;
        const available = [];
        for (const id of ids) {
            const row = id === stock.id ? stock : one(`SELECT * FROM clan_warehouse_items w WHERE w.id=? AND w.clanId=?
                AND NOT EXISTS(SELECT 1 FROM clan_orders WHERE clanId=w.clanId AND itemId=w.selfId
                    AND status IN ('active','paused','blocked'))`, [id, member.clanId]);
            if (!row || offers.length && row.reservedAmount < 1) return null;
            available.push(offers.length ? { ...row, reservedAmount: row.reservedAmount - 1 } : row);
        }
        const fit = Sets.plan(member, rows, available, setId, { allowUnseal: true });
        if (!fit || fit.parts.filter(p => p.warehouseId).length !== ids.length) return null;
        if (offers.some(o => !fit.parts.some(p => p.warehouseId === o.warehouseId && p.slot === o.slot && p.selfId === o.productId))) return null;
        const anchor = fit.parts.find(part => part.warehouseId === stock.id);
        const ready = available.map(row => product(row, fit.parts.find(p => p.warehouseId === row.id)?.selfId));
        return anchor && ready.every(Boolean) ? { ...fit, slot: anchor.slot, available: ready } : null;
    }

    function issue(member, plan, stock, rev, at, orderKey) {
        const { clanId, id } = member;
        const parts = plan.parts || [{ slot: plan.slot, warehouseId: stock.id }];
        const received = [];
        for (const { itemId, warehouseId, slot } of parts) {
            if (itemId) {
                write('UPDATE items SET equipped=1,slot=? WHERE id=? AND characterId=?', [slot, itemId, id]);
                received.push({ ...one('SELECT * FROM items WHERE id=?', [itemId]), equipped: true, retained: true });
                continue;
            }
            const row = plan.available.find(w => w.id === warehouseId);
            if (row.amount === 1) write('DELETE FROM clan_warehouse_items WHERE id=?', [row.id]);
            else write('UPDATE clan_warehouse_items SET amount=amount-1,updatedAt=? WHERE id=?', [at, row.id]);
            const objectId = Number(write(`INSERT INTO items
                (characterId,selfId,name,amount,enchant,petData,equipped,slot,clanOwnerId,clanLoanSlot)
                VALUES (?,?,?,1,?,?,1,?,?,?)`, [id, row.selfId, row.name, row.enchant, row.petData, slot, clanId, slot]).insertId);
            const ordered = row.id === stock.id && orderKey;
            ledger(clanId, id, ordered ? stock : row, 'withdraw', rev, at, ordered || 'gear-exchange:' + row.id + ':' + id + ':' + rev);
            write('DELETE FROM clan_gear_requests WHERE characterId=? AND itemId IN (?,?)', [id, row.selfId, plan.setId || 0]);
            received.push({ ...row, id: objectId, characterId: id, amount: 1, slot, equipped: true, clanOwnerId: clanId, clanLoanSlot: slot });
        }
        return received;
    }
    function expire(clanId, at) {
        const expired = all('SELECT * FROM clan_gear_offers WHERE clanId=? AND expiresAt>0 AND expiresAt<=?', [clanId, at]);
        for (const offer of expired) release(offer);
        return expired.length;
    }

    // Called inside every membership removal transaction, including expulsion.
    function leave(clanId, id) {
        if (!clanId) return [];
        const at = now();
        for (const o of all('SELECT * FROM clan_gear_offers WHERE characterId=? AND clanId=?', [id, clanId])) release(o);
        write('DELETE FROM clan_gear_offers WHERE characterId=?', [id]);
        write('DELETE FROM clan_gear_requests WHERE characterId=?', [id]);
        write('DELETE FROM clan_gear_commissions WHERE characterId=?', [id]);
        const rows = all('SELECT * FROM items WHERE characterId=? AND clanOwnerId=?', [id, clanId]);
        if (!rows.length) return [];
        returnItems(clanId, id, rows, revision(clanId, at), at);
        const state = sync(id, rows, { operation: 'gear_return', clanId, at }, at);
        return [{ clanId, characterId: id, returned: rows, state }];
    }

    const read = (fn, operation) => enqueue(fn, { read: true, operation });
    const api = {
        // A commissioned purchase can complete hours after the plan was made.
        // A courier brings it to stock. The end recipient keeps the issued copy
        // and surrenders only prior loans for the conflicting equipment slots.
        finishClanGearCommission(id, receivedId, ready) {
            return inTransaction(() => {
                const job = one('SELECT * FROM clan_gear_commissions WHERE characterId=? AND receivedId=?', [id, receivedId]);
                if (!job) return null;
                const { clanId, recipientId, slot } = job;
                const item = one('SELECT * FROM items WHERE id=? AND characterId=? AND clanOwnerId=?', [receivedId, id, clanId]);
                if (!item) {
                    write('DELETE FROM clan_gear_commissions WHERE characterId=?', [id]);
                    return null;
                }
                const life = coldSimulationRow(id);
                if (!life || !ready(life.phase, item)) return null;
                const at = now();
                // A purchase may arrive in the buyer's bag before the next
                // simulation step. Equip a usable purchase in place, keeping
                // its instance id. A courier's copy goes to the warehouse.
                const policy = require('./ClanWarehouseEquipmentPolicy');
                const own = recipientId === id && !require('./ClanArmorSet').isPart(item.selfId)
                    && !require('../Items/C4Unseal').options(item.selfId).length;
                let fit;
                if (own && !item.equipped && life.phase === 'cold') {
                    const member = one('SELECT id,clanId,classId,level FROM characters WHERE id=?', [id]);
                    const rows = all('SELECT * FROM items WHERE characterId=? AND id<>? AND amount>0', [id, receivedId]);
                    fit = policy.plan(member, rows, item);
                }
                const issued = own && (item.equipped || fit);
                const conflicts = policy.conflicts(item.slot || slot);
                const returned = fit ? fit.returned : issued
                    ? all('SELECT * FROM items WHERE characterId=? AND clanOwnerId=? AND id<>?', [id, clanId, receivedId])
                        .filter(row => conflicts.has(row.equipped ? row.slot : row.clanLoanSlot)) : [item];
                const rev = revision(clanId, at);
                returnItems(clanId, id, returned, rev, at);
                if (fit) {
                    for (const old of fit.unequipped) write('UPDATE items SET equipped=0,slot=0 WHERE id=?', [old.id]);
                    write('UPDATE items SET equipped=1,slot=? WHERE id=?', [fit.slot, item.id]);
                }
                if (issued) ledger(clanId, id, item, 'issue', rev, at, 'gear-goal:' + item.id);
                write('DELETE FROM clan_gear_commissions WHERE characterId=?', [id]);
                const changed = [item, ...returned, ...(fit?.unequipped || [])];
                const state = sync(id, changed, { operation: 'gear_commission', clanId, selfId: item.selfId, goalKey: job.goalKey, at }, at);
                return { characterId: id, clanId, returned, state, issued: issued ? item : null };
            }, 'clan-gear:arrival');
        },
        expireClanGearOffers: (clanId, at = now()) => inTransaction(() => expire(clanId, at), 'clan-gear:expire'),
        offerClanGear({ clanId, characterId, warehouseId, slot, reason, parts, setId = 0 }) {
            return inTransaction(() => {
                const at = now();
                if (!one(`SELECT c.id FROM characters c JOIN clan_simulation_clans s ON s.clanId=c.clanId
                    WHERE c.id=? AND c.clanId=? AND s.mode='autonomous'
                    AND NOT EXISTS(SELECT 1 FROM bot_life_state l WHERE l.characterId=c.id)`, [characterId, clanId])) return false;
                const bundle = parts?.filter(part => part.warehouseId) || [{ warehouseId, slot }];
                if (!bundle.length || setId && one(`SELECT 1 FROM clan_gear_offers WHERE characterId=? AND setId>0 AND expiresAt>0`,
                    [characterId])) return false;
                // Validate the entire reservation before changing a single row.
                for (const part of bundle) {
                    if (!one(`SELECT 1 FROM clan_warehouse_items w WHERE w.id=? AND w.clanId=? AND w.amount>w.reservedAmount
                        AND NOT EXISTS(SELECT 1 FROM clan_orders WHERE clanId=w.clanId AND itemId=w.selfId
                            AND status IN ('active','paused','blocked'))
                        AND NOT EXISTS(SELECT 1 FROM clan_gear_offers WHERE (warehouseId=w.id AND (characterId=? OR expiresAt>0))
                            OR (characterId=? AND slot=? AND expiresAt>0))`,
                    [part.warehouseId, clanId, characterId, characterId, part.slot])) return false;
                }
                for (const part of bundle) {
                    write(`INSERT INTO clan_gear_offers(clanId,characterId,warehouseId,slot,expiresAt,reason,setId,productId)
                        VALUES(?,?,?,?,?,?,?,?)`,
                    [clanId, characterId, part.warehouseId, part.slot, at + OFFER_TIME, reason || 'Equipment upgrade', setId, part.selfId || 0]);
                    write('UPDATE clan_warehouse_items SET reservedAmount=reservedAmount+1 WHERE id=?', [part.warehouseId]);
                }
                return true;
            }, 'clan-gear:offer');
        },
        declineClanGear(clanId, id, offerId) {
            return inTransaction(() => {
                const offer = one('SELECT * FROM clan_gear_offers WHERE id=? AND clanId=? AND characterId=? AND expiresAt>0',
                    [offerId, clanId, id]);
                if (!offer) return false;
                for (const part of group(offer)) {
                    release(part);
                    write(`DELETE FROM clan_gear_requests WHERE characterId=? AND (itemId IN (?,?) OR itemId=(
                        SELECT selfId FROM clan_warehouse_items WHERE id=?))`, [id, offer.setId, part.productId, part.warehouseId]);
                }
                return true;
            }, 'clan-gear:decline');
        },
        requestClanGear(clanId, id, itemId, slot) {
            return inTransaction(() => {
                if (!one('SELECT id FROM characters WHERE id=? AND clanId=?', [id, clanId])) return false;
                if (!itemId) write('DELETE FROM clan_gear_requests WHERE characterId=?', [id]);
                else {
                    write('INSERT OR REPLACE INTO clan_gear_requests(characterId,clanId,itemId,slot) VALUES(?,?,?,?)', [id, clanId, itemId, slot]);
                    write(`DELETE FROM clan_gear_offers WHERE characterId=? AND expiresAt=0 AND (setId=? OR productId=? OR warehouseId IN
                        (SELECT id FROM clan_warehouse_items WHERE clanId=? AND selfId=?))`, [id, itemId, itemId, clanId, itemId]);
                }
                return true;
            }, 'clan-gear:request');
        },
        commissionClanGear({ clanId, characterId, recipientId, itemId, slot, goalKey }) {
            return inTransaction(() => {
                if (!one(`SELECT c.id FROM characters c JOIN characters r ON r.clanId=c.clanId
                    WHERE c.id=? AND c.clanId=? AND r.id=?`, [characterId, clanId, recipientId])) return { ok: false, code: 'not_member' };
                const previous = one('SELECT * FROM clan_gear_commissions WHERE characterId=?', [characterId]);
                if (previous?.receivedId) return { ok: false, code: 'clan_planning_deferred',
                    settle: previous.recipientId === characterId && previous.itemId !== itemId };
                if (previous?.goalKey === goalKey && previous.recipientId === recipientId) return { ok: true };
                write(`INSERT OR REPLACE INTO clan_gear_commissions(characterId,clanId,recipientId,itemId,slot,goalKey)
                    VALUES(?,?,?,?,?,?)`, [characterId, clanId, recipientId, itemId, slot, goalKey]);
                return { ok: true };
            }, 'clan-gear:commission');
        },
        pendingClanGear: clanId => read(() => all(`SELECT recipientId AS memberId,itemId FROM clan_gear_commissions
            WHERE clanId=? AND receivedId IS NOT NULL UNION SELECT o.characterId,w.selfId FROM clan_gear_offers o
            JOIN clan_warehouse_items w ON w.id=o.warehouseId WHERE o.clanId=? AND o.expiresAt>?
            UNION SELECT characterId,productId FROM clan_gear_offers WHERE clanId=? AND expiresAt>? AND productId>0`,
        [clanId, clanId, now(), clanId, now()]), 'clan-gear:pending')
    };
    return { api, leave, sync, returnItems, revision, ledger, release, group, bundle, single, issue };
}

module.exports = { install, installSets, create };
