const refreshPartyMemberships = require('../World/PartyMembershipPublication');
const Database = invoke('Database');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const Policy = invoke('GameServer/Clan/ClanWarehouseEquipmentPolicy');
const Sets = require('./ClanArmorSet');
const Unseal = require('../Items/C4Unseal');
const Identity = invoke('GameServer/Bot/AI/BotServiceIdentity');

const running = new Map();
const itemCursors = new Map();
const Value = require('./ClanEquipmentValue');
const Changes = require('./ClanReviewEvents');

function liveRows(actor) {
    return actor.backpack.fetchItems().map(item => ({
        id: item.fetchId(), selfId: item.fetchSelfId(), amount: item.fetchAmount(),
        enchant: item.fetchEnchantLevel(), equipped: item.fetchEquipped(), slot: item.fetchSlot(),
        clanOwnerId: item.fetchClanOwnerId?.() || 0, clanLoanSlot: item.model?.clanLoanSlot || 0
    }));
}

function available(session, clanId) {
    const actor = session?.actor;
    return !!actor?.backpack && Number(actor.fetchClanId()) === Number(clanId)
        && !actor.isDead() && !actor.state?.fetchHits?.() && !actor.state?.fetchCasts?.()
        && !session.activeTrade && !session.trade && !session.activeNegotiation && !session.botTradeReservations?.size
        && !actor.fetchPrivateStoreType?.() && !Identity.isStaticService(session);
}

function publish(session, result) {
    const actor = session.actor;
    const backpack = actor.backpack;
    const removed = new Set(result.returned.map(row => Number(row.id)));
    const displaced = new Set((result.unequipped || []).map(row => Number(row.id)));
    for (const item of backpack.fetchItems()) {
        const id = Number(item.fetchId());
        if (result.issued?.id === id) item.model.clanOwnerId = result.clanId;
        if (!removed.has(id) && !displaced.has(id)) continue;
        if (item.fetchEquipped()) backpack.unequipPaperdoll(Number(item.fetchSlot()));
        item.setEquipped(false);
    }
    backpack.items = backpack.fetchItems().filter(item => !removed.has(Number(item.fetchId())));
    for (const row of result.receivedItems || (result.received ? [result.received] : [])) {
        const received = row.retained ? backpack.fetchItems().find(item => item.fetchId() === row.id) : Policy.materialize(row);
        if (!row.retained) backpack.items.push(received);
        received.setEquipped(true);
        received.setSlot(row.slot);
        backpack.equipPaperdoll(row.slot, received.fetchId(), received.fetchSelfId());
    }
    if (session.coldLifeState && result.state) {
        session.coldLifeState = result.state;
        refreshPartyMemberships([session], invoke);
    }
    invoke(path.actor).calculateStats(session, actor);
    invoke('GameServer/Skills/ToggleSkills').syncEquipment(session, actor);
    const response = invoke('GameServer/Network/Response');
    session.dataSendToMe?.(response.itemsList(backpack.fetchItems()));
    session.dataSendToOthers?.(response.charInfo(actor), actor);
    if (result.received && !result.player) invoke('GameServer/Clan/ClanConsumableSupply').afterWeaponChange(actor, [result.slot], 'ClanGear');
}

function sessionFor(id) {
    return invoke('GameServer/World/World').registeredActorById(id)?.session
        || invoke('GameServer/Bot/BotManager').findSessionById(id);
}

function publishReturn(result) {
    const session = sessionFor(result.characterId);
    if (!session?.actor?.backpack || session.actor.fetchId() !== result.characterId) return;
    publish(session, result);
}

function liveCheck(session, actor, clanId, member, persisted, plan) {
    return session?.actor === actor && available(session, clanId)
        && Number(actor.fetchId()) === member.id
        && Number(actor.fetchLevel()) === Number(member.level)
        && Number(actor.fetchClassId()) === Number(member.classId)
        && Policy.equipmentSignature(liveRows(actor)) === Policy.equipmentSignature(persisted)
        && (!plan?.parts || plan.parts.every(part => !part.itemId || actor.backpack.fetchItems().some(item =>
            item.fetchId() === part.itemId && item.fetchSelfId() === part.selfId && item.fetchEnchantLevel() === part.enchant)));
}

function fitsBag(actor, plan, stock) {
    const returning = new Set(plan.returned.map(item => item.id));
    const incoming = [];
    for (const item of plan.available || [stock]) {
        const capacity = require('../Inventory/PickupCapacity').check(actor, item.selfId, 1, Policy.materialize(item), returning, incoming);
        if (capacity.reason) return false;
        incoming.push(capacity);
    }
    return true;
}

async function claim(session, clanId, offer) {
    const actor = session.actor;
    const result = await Database.exchangeClanWarehouseEquipment({
        clanId, characterId: actor.fetchId(), warehouseId: offer.warehouseId, offerId: offer.id, expectedPhase: 'player',
        validateLive(member, persisted, plan, stock) {
            return liveCheck(session, actor, clanId, member, persisted, plan) && actor.fetchIsOnline?.() !== false
                && fitsBag(actor, plan, stock);
        }
    });
    if (result.ok) {
        if (session.actor === actor) publish(session, { ...result, player: true });
        Changes.changed(clanId, 'warehouse');
    }
    return result;
}

function coldAvailable(characterId) {
    const population = invoke('GameServer/Bot/Population/PopulationService');
    const coordinator = invoke('GameServer/Bot/Population/ColdSimulationCoordinator');
    return !population.resolving && !population.partyFormationRunning
        && !coordinator.commandInflight.has(Number(characterId));
}

async function exchangeCold(request) {
    const coordinator = invoke('GameServer/Bot/Population/ColdSimulationCoordinator');
    const owner = invoke('GameServer/Bot/Population/ColdSimulationOwner');
    // Fence and flush any worker proposal before changing the physical gear.
    // The member keeps its party; the new revision invalidates stale proposals.
    try {
        const fence = await coordinator.fenceBot(request.characterId);
        if (!fence.ok || !coldAvailable(request.characterId)) return { ok: false, code: 'member_busy' };
        const state = await LifeState.findByCharacterId(request.characterId);
        const handoff = await owner.handoffToMain(state, { allowParty: true, allowLifecycle: true });
        if (!handoff.ok) return { ok: false, code: 'member_busy' };
        return await LifeState.applyClanWarehouseExchange({ ...request, validateCold: () => coldAvailable(request.characterId) });
    } finally {
        const current = LifeState.cachedState(request.characterId);
        if (current?.phase === 'cold') await coordinator.acceptColdState(current);
    }
}

// Compare the entire clan before committing a copy. Only a handful of finalists
// get a detailed combat profile. A returned item can improve one other member;
// its own successor will be considered after the physical exchange.
function rankSet(clan, roster, anchor, offers, available, orderedId) {
    const candidates = [];
    for (const set of Sets.setsFor(anchor.selfId)) {
        const ids = Sets.required(set);
        const inventory = available.filter(row => ids.includes(row.selfId)
            || Unseal.options(row.selfId).some(recipe => ids.includes(recipe.productId)));
        const at = Date.now();
        for (const candidate of roster) {
            const { member, rows } = candidate;
            if (!rows || offers.some(o => o.characterId === member.id && o.setId && o.expiresAt > 0)) continue;
            const options = { clan, at, allowUnseal: true };
            const fit = Sets.plan(member, rows, inventory, set, { ...options, cheap: true });
            // Only a manual order owes this exact item. In normal rotation a
            // member who owns the first piece still competes for the set.
            if (!fit || orderedId && !fit.parts.some(part => part.warehouseId === orderedId)) continue;
            if (offers.some(o => o.characterId === member.id && fit.parts.some(p =>
                o.warehouseId === p.warehouseId || o.expiresAt > 0 && Policy.conflicts(p.slot).has(o.slot)))) continue;
            candidates.push({ ...candidate, set, inventory, options, score: fit.score });
        }
    }
    const top = candidates.sort((a, b) => b.score - a.score).slice(0, 5);
    return top.flatMap(({ set, inventory, options, ...entry }) => {
        const fit = Sets.plan(entry.member, entry.rows, inventory, set, options);
        if (!fit) return [];
        fit.slot = fit.parts.find(part => part.warehouseId && (!orderedId || part.warehouseId === orderedId)).slot;
        return [{ ...entry, fit, score: fit.score, reason: fit.reason }];
    }).sort((a, b) => b.score - a.score);
}

function rank(clan, roster, stock, offers = [], available = [stock], orderedId = null) {
    if (Sets.isPart(stock.selfId)) return rankSet(clan, roster, stock, offers, available, orderedId);
    if (Unseal.options(stock.selfId).length) {
        return Unseal.options(stock.selfId).flatMap(({ productId }) => {
            if (Sets.isPart(productId)) return [];
            return rank(clan, roster, { ...stock, selfId: productId }, offers).map(entry => ({
                ...entry, fit: { ...entry.fit, parts: [{ warehouseId: stock.id, sourceId: stock.selfId, selfId: productId, slot: entry.fit.slot }] }
            }));
        }).sort((a, b) => b.score - a.score);
    }
    const excluded = new Set(offers.filter(o => o.warehouseId === stock.id).map(o => o.characterId));
    const fits = [];
    for (const candidate of roster) {
        const { member, rows } = candidate;
        if (excluded.has(member.id) || !rows) continue;
        const fit = Policy.plan(member, rows, stock, { preliminary: true });
        if (!fit || offers.some(o => o.characterId === member.id && o.expiresAt > 0 && Policy.conflicts(fit.slot).has(o.slot))) continue;
        const item = { ...stock, slot: fit.slot };
        const cheap = Value.evaluate(clan, member, item, { cheap: true });
        fits.push({ ...candidate, fit, item, score: cheap.score });
    }
    // Break exact ties per copy, so the oldest character does not win every
    // tie. A retry of the same exchange still produces the same answer.
    const tie = member => Math.imul(member.id ^ (stock.id || stock.selfId), 0x9e3779b1) >>> 0;
    const compare = (a, b) => b.score - a.score || tie(a.member) - tie(b.member);
    const finalists = fits.sort(compare).slice(0, 5);
    const next = new Map();
    for (const entry of finalists) {
        const value = Value.evaluate(clan, entry.member, entry.item);
        if (!value.score) {
            entry.score = 0;
            continue;
        }
        entry.reason = value.reason;
        let reuse = 0;
        for (const old of entry.fit.returned) {
            const key = old.selfId + ':' + old.enchant;
            if (!next.has(key)) {
                const upgrades = [];
                for (const { member, rows } of roster) {
                    const fit = rows && Policy.plan(member, rows, old, { preliminary: true });
                    if (!fit || offers.some(o => o.characterId === member.id && o.expiresAt > 0 && Policy.conflicts(fit.slot).has(o.slot))) continue;
                    const item = { ...old, slot: fit.slot };
                    upgrades.push({ member, item, score: Value.score(clan, member, item, { cheap: true }) });
                }
                next.set(key, upgrades.sort(compare));
            }
            const second = next.get(key).find(u => u.member.id !== entry.member.id);
            if (second) {
                second.gain ??= Value.score(clan, second.member, second.item);
                reuse = Math.max(reuse, second.gain);
            }
        }
        entry.score = value.score + reuse;
        if (reuse) entry.reason += ' and another upgrade';
    }
    return finalists.filter(entry => entry.score > 0).sort(compare);
}

async function settle(clanId) {
    const jobs = await Database.execute([`SELECT characterId,receivedId FROM clan_gear_commissions
        WHERE clanId=? AND receivedId IS NOT NULL`, [clanId]], 'clan-gear:arrivals');
    for (const job of jobs) {
        const receipt = await Database.finishClanGearCommission(job.characterId, job.receivedId, (phase, item) => {
            if (phase === 'cold') return coldAvailable(job.characterId);
            const s = sessionFor(job.characterId);
            return phase === 'hot' && available(s, clanId) && s.actor.backpack.fetchItems().some(row => row.fetchId() === item.id);
        });
        if (receipt) {
            receipt.state = LifeState.acceptClanMembershipState(receipt.state);
            publishReturn(receipt);
            Changes.changed(clanId, 'warehouse');
        }
    }
}

async function rosterFor(clan) {
    const members = await Database.execute([`SELECT c.id,c.classId,c.level,c.name,c.clanId,l.phase,l.activity,l.partyId,l.statsJson,l.mindJson
        FROM characters c LEFT JOIN bot_life_state l ON l.characterId=c.id
        WHERE c.clanId=? ORDER BY c.id`, [clan.id]], 'clan-gear:members');
    const rows = await Database.execute([`SELECT i.* FROM items i JOIN characters c ON c.id=i.characterId
        LEFT JOIN bot_life_state l ON l.characterId=c.id
        WHERE c.clanId=? AND i.amount>0 AND (i.equipped=1 OR i.clanOwnerId>0 OR i.amount=1 OR l.characterId IS NULL)`,
    [clan.id]], 'clan-gear:paperdolls');
    const byId = new Map();
    for (const item of rows) {
        if (!byId.has(item.characterId)) byId.set(item.characterId, []);
        byId.get(item.characterId).push(item);
    }
    const roster = [];
    const Goals = invoke('GameServer/Clan/ClanGoalService');
    for (const member of members) {
        member.isPlayer = member.phase == null;
        if (member.isPlayer ? clan.mode !== 'autonomous' || clan.leaderId === member.id : !['hot', 'cold'].includes(member.phase)) continue;
        member.characterId = member.id;
        member.stats = member.isPlayer ? {} : { ...Goals.memberStats(member.id, member.statsJson, member.mindJson) };
        if (Identity.isStaticService(member)) continue;
        const session = member.phase === 'cold' ? null : sessionFor(member.id);
        const physical = byId.get(member.id) || [];
        const inventory = session?.actor?.backpack ? liveRows(session.actor) : physical;
        member.inventory = LifeState.inventorySummaryFromItems(inventory);
        member.stats.equipment = LifeState.equipmentSummaryFromInventory(member.inventory);
        roster.push({ member, rows: inventory, session });
    }
    return roster;
}

async function resolve(clanId, options) {
    const deadlineAt = options.deadlineAt ?? Date.now() + 100;
    await settle(clanId);
    let offers = await Database.execute(['SELECT * FROM clan_gear_offers WHERE clanId=?', [clanId]], 'clan-gear:offers');
    if (offers.some(o => o.expiresAt && o.expiresAt <= Date.now())) {
        await Database.expireClanGearOffers(clanId);
        offers = await Database.execute(['SELECT * FROM clan_gear_offers WHERE clanId=?', [clanId]], 'clan-gear:offers');
    }
    const rows = await Database.fetchClanWarehouseItems(clanId);
    const preferred = new Set(options.preferredIds || []);
    const cursor = itemCursors.get(clanId) || 0;
    const stock = rows.filter(row => (row.id > cursor || preferred.has(row.id)) && row.amount > row.reservedAmount
        && Policy.materialize(row)?.isWearable())
        .sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)) || a.id - b.id);
    itemCursors.delete(clanId);
    if (!stock.length) return { exchanged: 0 };
    const [clan] = await Database.execute([`SELECT c.id,c.leaderId,c.level,s.mode FROM clans c
        LEFT JOIN clan_simulation_clans s ON s.clanId=c.id WHERE c.id=?`, [clanId]], 'clan-gear:clan');
    if (!clan) return { exchanged: 0 };
    const roster = await rosterFor(clan);
    clan.members = roster.map(r => r.member);
    const committed = new Set();
    let exchanged = 0, offered = 0, inspected = 0, pending = false;
    for (const item of stock) {
        if (inspected && (inspected >= 32 || Date.now() >= deadlineAt || exchanged + offered >= 8)) {
            if (!preferred.size) itemCursors.set(clanId, stock[inspected - 1].id);
            pending = true;
            break;
        }
        inspected++;
        if (committed.has(item.id)) continue;
        const stockRows = Sets.isPart(item.selfId) ? rows.filter(row => !committed.has(row.id)) : [item];
        const winner = rank(clan, roster, item, offers, stockRows)[0];
        if (!winner) continue;
        const { member, session, fit, reason } = winner;
        const id = member.id;
        const parts = fit.parts?.filter(part => part.warehouseId) || [{ warehouseId: item.id, slot: fit.slot, selfId: item.selfId }];
        const warehouseIds = parts.map(p => p.warehouseId);
        if (member.isPlayer) {
            const offer = { clanId, characterId: id, warehouseId: parts[0].warehouseId, slot: fit.slot, setId: fit.setId, parts, reason };
            if (await Database.offerClanGear(offer)) {
                offered++;
                for (const part of parts) {
                    committed.add(part.warehouseId);
                    offers.push({ ...offer, warehouseId: part.warehouseId, slot: part.slot, expiresAt: 1 });
                }
                if (session?.actor) session.dataSendToMe?.(invoke('GameServer/Network/Response').systemMessage.text(
                    'Clan equipment reserved for you. Open Alt+B - Clans - Equipment.'));
            }
            continue;
        }
        if (member.phase === 'hot' ? !available(session, clanId)
            : !['hunting', 'resting', 'grouped'].includes(member.activity) || !coldAvailable(id)) {
            pending = true;
            continue;
        }
        const actor = session?.actor;
        const request = { clanId, characterId: id, warehouseId: parts[0].warehouseId, expectedPhase: member.phase, reason,
            setId: fit.setId, warehouseIds, productId: parts[0].selfId,
            validateLive: (current, persisted, plan, stockItem) => sessionFor(id) === session
                && liveCheck(session, actor, clanId, current, persisted, plan) && (!plan.setId || fitsBag(actor, plan, stockItem)) };
        const result = member.phase === 'hot'
            ? await LifeState.applyClanWarehouseExchange(request, r => publish(session, r))
            : await exchangeCold(request);
        if (result.ok) {
            exchanged++;
            for (const key of warehouseIds) committed.add(key);
            // Do not rank a second item against a stale loadout.
            const changed = roster.find(r => r.member.id === id);
            changed.rows = await Database.fetchItems(id, 'clan_warehouse_equipment');
            member.inventory = result.state.inventory;
            member.stats.equipment = result.state.stats.equipment;
            if (result.returned.length) pending = true;
        } else if (['member_busy', 'ownership_conflict', 'live_state_changed'].includes(result.code || result.reason)) pending = true;
        await new Promise(resolve => setImmediate(resolve));
    }
    return { exchanged, offered, pending };
}

function resolveClan(clanId, options = {}) {
    const id = Number(clanId);
    if (running.has(id)) return running.get(id);
    const work = resolve(id, options).finally(() => running.delete(id));
    running.set(id, work);
    return work;
}

module.exports = { resolveClan, available, publish, publishReturn, claim, rank, settle, liveRows, exchangeCold, rosterFor };
