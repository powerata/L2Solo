'use strict';
const Database = invoke('Database');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const Sets = require('./ClanArmorSet');

const memberId = member => Number(member.characterId || member.id);

async function withPlayers(clan) {
    const ids = clan.members.filter(member => member.isPlayer).map(memberId);
    if (!ids.length || !Database.isReady()) return clan;
    // Include ready set pieces from the bag. Currency and materials are private.
    const rows = await Database.execute([`SELECT id,characterId,selfId,amount,equipped,slot,enchant,clanOwnerId,clanLoanSlot
        FROM items WHERE characterId IN (` + ids.map(() => '?').join(',') + ') AND (equipped=1 OR amount=1)', ids]);
    const requests = await Database.execute(['SELECT characterId,itemId,slot FROM clan_gear_requests WHERE clanId=?', [clan.id]]);
    const members = clan.members.map(member => {
        if (!member.isPlayer) return member;
        const id = memberId(member);
        const inventory = LifeState.inventorySummaryFromItems(rows.filter(row => row.characterId === id
            && (row.equipped || Sets.isPart(row.selfId))));
        return { ...member, phase: 'player', inventory, adena: 0,
            gearRequest: requests.find(row => row.characterId === id),
            stats: { ...member.stats, classId: member.classId, equipment: LifeState.equipmentSummaryFromInventory(inventory) } };
    });
    return { ...clan, members };
}

function delegate(clan, selection, previousGoal) {
    const { member: recipient, plan } = selection;
    const previous = previousGoal?.target;
    const itemId = Number(plan.target?.selfId);
    const sameTarget = previous?.itemId === itemId || plan.setId && previous?.setId === plan.setId;
    const keep = sameTarget && previous.recipientId === memberId(recipient) && previous.memberId;
    const free = clan.members.filter(member => {
        const stats = member.stats || {};
        if (member.isPlayer || member.phase !== 'cold' || member.partyId || memberId(member) === memberId(recipient)
            || member.inventory?.[itemId]?.amount || stats.tradeReservation || stats.tradeMeeting
            || stats.playerPartyTakeover || member.recruitmentReserved) return false;
        if (memberId(member) !== keep && (stats.marketErrand || stats.clanPartyObjective
            || member.activity && !['hunting', 'resting'].includes(member.activity))) return false;
        if (stats.equipmentPlan?.clanGoal?.goalKey && memberId(member) !== keep) return false;
        if (plan.strategy === 'market' && LifeState.marketPurchaseBlocker(member, { selfId: itemId }, 1)) return false;
        return !plan.next?.spotId || Math.abs(member.level - (plan.next.level || recipient.level)) <= 9;
    });
    const rank = member => memberId(member) === keep ? -1 : Math.abs(member.level - recipient.level);
    const member = free.sort((a, b) => rank(a) - rank(b) || memberId(a) - memberId(b))[0];
    return member ? { ...selection, member, recipient } : null;
}

async function commission(clan, goal) {
    const target = goal.target;
    if (!Database.isReady() || !target?.itemId || !target.slot || !goal.goalKey) return { ok: true };
    // The blacksmith must still be able to consume both blades. Only the
    // finished dual sword belongs to the clan.
    const productId = target.componentRequirement?.resultId;
    const product = productId && require('../Item/ItemTemplateIndex').find(invoke('GameServer/DataCache').items, productId);
    const job = { clanId: clan.id, characterId: target.memberId, recipientId: target.recipientId || target.memberId,
        itemId: productId || target.itemId, slot: product?.etc?.slot || target.slot, goalKey: goal.goalKey };
    const result = await Database.commissionClanGear(job);
    if (!result.settle) return result;
    await require('./ClanWarehouseEquipmentService').settle(clan.id);
    return Database.commissionClanGear(job);
}

const pending = clanId => Database.isReady() ? Database.pendingClanGear(clanId) : [];

// A delivery or an expired reservation must wake the warehouse even with
// every member offline. No full clan scan or independent background timer.
async function tick(at = Date.now()) {
    if (!Database.isReady()) return;
    const warehouse = require('./ClanWarehouseEquipmentService');
    // Cold loot may still be in the simulation's bag. Materialize the targeted
    // template only, under the same revision check as other clan supplies.
    const queued = await Database.execute([`SELECT q.characterId,q.itemId,l.simulationRevision
        FROM clan_gear_commissions q JOIN bot_life_state l ON l.characterId=q.characterId
        WHERE q.receivedId IS NULL AND l.phase='cold'
        AND json_extract(l.statsJson,'$.equipmentPlan.clanGoal.goalKey')=q.goalKey
        AND json_extract(l.inventorySummary,'$."'||q.itemId||'".amount')>0
        AND NOT EXISTS (SELECT 1 FROM items i WHERE i.characterId=q.characterId AND i.selfId=q.itemId)`, []],
    'clan-gear:deliveries');
    for (const row of queued) await Database.materializeClanSupplies(row.characterId, row.simulationRevision, [row.itemId]);
    const due = await Database.execute([`SELECT clanId FROM clan_gear_commissions WHERE receivedId IS NOT NULL
        UNION SELECT clanId FROM clan_gear_offers WHERE expiresAt>0 AND expiresAt<=?`, [at]], 'clan-gear:due');
    for (const { clanId } of due) await warehouse.resolveClan(clanId);
}

function itemTitle(id, enchant = 0) {
    const item = require('../Item/ItemTemplateIndex').find(invoke('GameServer/DataCache').items, id);
    return (enchant > 0 ? '+' + enchant + ' ' : '') + (item?.template?.name || 'Item ' + id);
}

// Keep browsing cheap. Check the paperdoll only for the best fitting items
// in each slot. A request is a planning input, never a claim on stock.
function choices(actor, rows) {
    const Planner = require('../Bot/AI/GearAcquisitionPlanner');
    const Sources = require('../Items/ItemAcquisitionCatalog');
    const Policy = require('./ClanWarehouseEquipmentPolicy');
    const state = { level: actor.fetchLevel(), classId: actor.fetchClassId(), clanId: actor.fetchClanId(), isPlayer: true,
        inventory: LifeState.inventorySummaryFromItems(rows) };
    const role = Planner.roleFor(state);
    const candidates = invoke('GameServer/DataCache').items.filter(item => item.etc?.slot && !Sets.isPart(item.selfId)
        && !require('../Items/C4Unseal').options(item.selfId).length
        && Planner.equipmentCandidate(item, state, role) && Sources.hasSource(item.selfId))
        .map(item => ({ item, score: Planner.itemScore(item, role, state.classId) }))
        .sort((a, b) => b.score - a.score || a.item.selfId - b.item.selfId);
    const counts = new Map(), result = [];
    for (const { item } of candidates) {
        const slot = item.etc.slot;
        if ((counts.get(slot) || 0) >= 3) continue;
        counts.set(slot, (counts.get(slot) || 0) + 1);
        const fit = Policy.plan(state, rows, { selfId: item.selfId, amount: 1 });
        if (fit) result.push({ itemId: Number(item.selfId), slot: fit.slot });
    }
    const sets = [];
    for (const set of require('../Items/C4ArmorSets').ARMOR_SETS) {
        if (!Sets.eligible(state, set)) continue;
        const held = Sets.owned(state, rows, set);
        const missing = Sets.required(set).filter(id => !held.has(id));
        if (!missing.length || !missing.every(id => Sources.hasSource(id))) continue;
        const full = Sets.plan(state, rows, missing.map(selfId => ({ id: selfId, selfId, amount: 1 })), set);
        if (full) sets.push(full);
    }
    return [...result, ...sets.sort((a, b) => b.score - a.score).map(set => ({ itemId: set.setId, slot: set.parts[0].slot }))];
}

async function show(session, clan, state, action, board) {
    const UI = require('./PlayerClanWindow');
    const warehouse = require('./ClanWarehouseEquipmentService');
    const actor = session.actor, id = actor.fetchId();
    const current = () => session.actor === actor && actor.fetchIsOnline() && actor.fetchClanId() === clan.id
        && (!board || board.current());
    const view = UI.windowFor(session, clan, board);
    const changes = require('./ClanReviewEvents');
    const read = sql => Database.execute([sql, [clan.id, id]], 'clan-gear:view');
    let message = '';
    if (!current()) return;
    if (action.kind === 'gearBrowse' || action.kind === 'gearRequest') {
        const items = choices(actor, warehouse.liveRows(actor));
        if (action.kind === 'gearBrowse') {
            view.title('Request equipment');
            view.line('Choose one upgrade. The leader compares its benefit with the needs of the whole clan.');
            if (!items.length) view.line('No suitable upgrades available.');
            UI.pages(view, items, action.page, 8, 'gearBrowse', item =>
                view.link(Sets.byId(item.itemId)?.name || itemTitle(item.itemId), 'gearRequest', item));
            view.link('Equipment', 'gear');
            return view.send();
        }
        const item = items.find(row => row.itemId === action.itemId && row.slot === action.slot);
        if (!item) message = 'Your equipment has changed. Choose again.';
        else if (await Database.requestClanGear(clan.id, id, item.itemId, item.slot)) {
            changes.changed(clan.id, 'equipment_request');
            message = 'Request saved.';
            await warehouse.resolveClan(clan.id);
        }
    } else if (action.kind === 'gearClear') {
        await Database.requestClanGear(clan.id, id, 0, 0);
        changes.changed(clan.id, 'equipment_request');
        message = 'Request withdrawn.';
    } else if (action.kind === 'gearDecline') {
        if (await Database.declineClanGear(clan.id, id, action.offerId)) {
            changes.changed(clan.id, 'warehouse');
            message = 'Equipment declined.';
            await warehouse.resolveClan(clan.id);
        } else message = 'Offer expired.';
    } else if (action.kind === 'gearAccept') {
        const result = await warehouse.claim(session, clan.id, { id: action.offerId, warehouseId: action.warehouseId });
        message = result.ok ? 'Equipped ' + (Sets.byId(result.setId)?.name || itemTitle(result.received.selfId, result.received.enchant)) + '.'
            : result.code === 'live_state_changed' ? 'Finish combat or trading and check your inventory capacity.'
                : 'Offer expired or no longer an upgrade.';
        if (result.ok && result.returned.length) await warehouse.resolveClan(clan.id);
    }
    if (action.kind === 'gearHistory') {
        const issues = await Database.execute([`SELECT l.selfId, c.name FROM clan_warehouse_ledger l
            LEFT JOIN characters c ON c.id=l.characterId WHERE l.clanId=? AND
            (l.resolveKey LIKE 'gear-exchange:%' OR l.resolveKey LIKE 'gear-goal:%') ORDER BY l.id DESC LIMIT 10`, [clan.id]]);
        if (!current()) return;
        view.title('Recent equipment issues');
        for (const row of issues) view.line((row.name || 'Former member') + ' - ' + itemTitle(row.selfId));
        if (!issues.length) view.line('No equipment issued yet.');
        view.link('Equipment', 'gear');
        return view.send();
    }
    const offers = await read(`SELECT o.id,o.warehouseId,o.reason,o.expiresAt,o.setId,w.selfId AS sourceId,
        COALESCE(NULLIF(o.productId,0),w.selfId) AS selfId,w.enchant FROM clan_gear_offers o
        JOIN clan_warehouse_items w ON w.id=o.warehouseId WHERE o.clanId=? AND o.characterId=? AND o.expiresAt>0 ORDER BY o.id`);
    const [request] = await read('SELECT itemId FROM clan_gear_requests WHERE clanId=? AND characterId=?');
    const loans = await read('SELECT selfId,enchant FROM items WHERE clanOwnerId=? AND characterId=? ORDER BY clanLoanSlot');
    if (!current()) return;
    if (message) view.title(message);
    view.title(clan.name + ' - Equipment');
    view.line('Borrowed items return to the clan on replacement or departure. Your own items stay in your bag.');
    const active = offers.filter((row, i) => row.expiresAt > Date.now()
        && (!row.setId || offers.findIndex(o => o.setId === row.setId) === i));
    if (!active.length) view.line('No offers pending.');
    UI.pages(view, active, action.page, 2, 'gear', offer => {
        const parts = offer.setId ? offers.filter(o => o.setId === offer.setId) : [offer];
        if (offer.setId) {
            view.title(Sets.byId(offer.setId).name);
            view.line('Clan pieces - ' + parts.map(o => itemTitle(o.selfId, o.enchant)).join(', '));
        } else view.title(itemTitle(offer.selfId, offer.enchant));
        if (parts.some(p => p.sourceId !== p.selfId)) view.line('The clan unseals these items on issue. Enchantment is preserved.');
        view.line(offer.reason + ' - ' + Math.ceil((offer.expiresAt - Date.now()) / 60000) + ' min left');
        view.link('Accept and equip', 'gearAccept', { offerId: offer.id, warehouseId: offer.warehouseId });
        view.link('Decline', 'gearDecline', { offerId: offer.id });
    });
    if (request) {
        view.line('Requested - ' + (Sets.byId(request.itemId)?.name || itemTitle(request.itemId)));
        view.link('Withdraw request', 'gearClear');
    }
    view.link('Request equipment', 'gearBrowse');
    for (const goal of [state?.goal, state?.productionGoal]) {
        if (goal?.type !== 'equipment' || !goal.target || goal.status === 'completed') continue;
        view.line('Planned for ' + (goal.target.recipientName || goal.target.memberName) + ' - ' + goal.target.itemName);
    }
    if (loans.length) view.line('On loan - ' + loans.map(item => itemTitle(item.selfId, item.enchant)).join(', '));
    view.link('Recent issues', 'gearHistory');
    view.link('My clan', 'detail');
    view.send();
}

module.exports = { withPlayers, pending, delegate, commission, tick, show, choices };
