'use strict';

// One rolling profile per character. The warehouse already has an ordered,
// durable ledger of deliveries by players and bots. Start at its current tip
// and advance the reader only in the same commit as the credited profiles.
function install(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS clan_member_performance (
        characterId INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
        clanId INTEGER NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
        profileJson TEXT NOT NULL, updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS clan_performance_cursor (
        id INTEGER PRIMARY KEY CHECK(id=1), ledgerId INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO clan_performance_cursor(id,ledgerId)
        SELECT 1,COALESCE(MAX(id),0) FROM clan_warehouse_ledger;`);
}

function create({ one, all, write, enqueue, inTransaction }) {
    return {
        loadClanMemberPerformance() {
            return enqueue(() => ({
                cursor: one('SELECT ledgerId FROM clan_performance_cursor WHERE id=1').ledgerId,
                profiles: all(`SELECT p.characterId,p.clanId,p.profileJson FROM clan_member_performance p
                    JOIN characters c ON c.id=p.characterId AND c.clanId=p.clanId`)
            }), { operation: 'clan-performance:load', read: true });
        },
        clanPerformanceDeliveries(cursor) {
            // Neither withdrawals nor treasury transfers count as production.
            // A manual item deposit must actually match an order at that time.
            return enqueue(() => all(`SELECT l.id,l.clanId,l.characterId,l.createdAt,l.operation,l.selfId,l.amount,
                CASE WHEN l.operation='deposit' AND l.selfId<>57 THEN
                    l.resolveKey GLOB '*:hot-supplies:*' OR l.resolveKey GLOB '*:warehouse:*'
                    OR l.resolveKey GLOB '*:gear-offer:*' OR EXISTS (
                        SELECT 1 FROM clan_orders o WHERE o.clanId=l.clanId AND o.itemId=l.selfId
                        AND o.createdAt<=l.createdAt AND (o.resolvedAt IS NULL OR o.resolvedAt>=l.createdAt)
                        AND o.status IN ('active','completed')
                    ) ELSE 0 END AS supplied
                FROM clan_warehouse_ledger l WHERE l.id>? ORDER BY l.id LIMIT 128`, [cursor]),
            { operation: 'clan-performance:deliveries', read: true });
        },
        saveClanMemberPerformance(profiles, cursor) {
            return inTransaction(() => {
                for (const p of profiles) {
                    write(`INSERT INTO clan_member_performance(characterId, clanId, profileJson, updatedAt)
                        SELECT id,clanId,?,? FROM characters WHERE id=? AND clanId=?
                        ON CONFLICT(characterId) DO UPDATE SET clanId=excluded.clanId,
                            profileJson=excluded.profileJson,updatedAt=excluded.updatedAt`,
                    [p.profileJson, p.updatedAt, p.characterId, p.clanId]);
                }
                write('UPDATE clan_performance_cursor SET ledgerId=? WHERE id=1 AND ledgerId<?', [cursor, cursor]);
            }, 'clan-performance:flush');
        }
    };
}

module.exports = { install, create };
