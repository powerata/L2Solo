'use strict';

// Revalidate the same session and the affected stack inside the SQLite transaction.
// A transfer must not consume an item equipped or sold while a write was queued.
function participant(characterId, clanId) {
    const session = invoke('GameServer/Bot/BotManager').findSessionById(characterId);
    const actor = session?.actor;
    const available = () => actor?.backpack && session.actor === actor && actor.fetchIsOnline()
        && !session.characterLeaving && !session.populationStaging && !actor.isDead()
        && Number(actor.fetchClanId()) === Number(clanId) && !actor.fetchPrivateStoreType()
        && !session.activeTrade && !session.trade && !session.activeNegotiation && !session.botTradeReservations?.size
        && !actor.state.fetchHits() && !actor.state.fetchCasts();
    if (!available()) return null;

    function stack(item) {
        return actor.backpack.fetchItems().find(entry => entry.fetchId() === Number(item.id)
            && entry.fetchSelfId() === Number(item.selfId));
    }

    return {
        session, actor, available,
        canGive(item, amount) {
            if (!available()) return false;
            const held = stack(item);
            return !!held && !held.fetchEquipped() && !held.fetchClanOwnerId?.() && held.fetchAmount() >= amount
                && Number(held.fetchEnchantLevel?.() || 0) === Number(item.enchant || 0);
        },
        publish(result) {
            if (session.actor !== actor) return;
            const bag = actor.backpack;
            const touched = new Set([Number(result.selfId)]);
            if (result.reward) touched.add(57);
            const rows = new Map(result.items.map(row => [Number(row.id), row]));
            bag.items = bag.items.filter(item => {
                if (!touched.has(item.fetchSelfId())) return true;
                const row = rows.get(item.fetchId());
                if (!row) return false;
                item.setAmount(row.amount);
                rows.delete(item.fetchId());
                return true;
            });
            for (const row of rows.values()) bag.insertItem(row.id, row.selfId, row);
            session.coldLifeState = result.state;
            session.dataSendToMe?.(invoke('GameServer/Network/Response').itemsList(bag.fetchItems()));
        }
    };
}

module.exports = { participant };
