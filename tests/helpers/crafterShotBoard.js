'use strict';
// Actual offers have finite prices in either market. A disabled static
// merchant's infinite ceiling is not a price a crafter can post.
const { BoardIndex } = require('../../src/GameServer/AfkTrade/BoardIndex');
const Rules = require('../../src/GameServer/AfkTrade/BoardRules');

const GRADED = [1463, 1464, 1465, 1466, 1467, 2510, 2511, 2512, 2513, 2514, 3948, 3949, 3950, 3951, 3952];

function crafterShotRecords({ town = 'Giran', ownerId = 7700001, count = 1000000, id = 7700000 } = {}) {
    const Anchor = require('../../src/GameServer/Bot/Economy/PriceAnchor');
    const custodyPolicy = Rules.globalMarket() ? 0 : 1;
    return GRADED.map((selfId, i) => ({ id: id + i, ownerId, storeType: 1, kind: 'sell_ad', custodyPolicy,
        botOwned: true, town, revision: 1, lines: [{ lineId: id + i, selfId, enchant: 0, count, price: Anchor.shotAnchor(selfId) }] }));
}

function crafterShotBoard({ board = new BoardIndex({ exchange: Rules.globalMarket() }), ...options } = {}) {
    for (const record of crafterShotRecords(options)) board.put(record);
    return board;
}

// The raid supply's market source (RaidSupplyPolicy.useMarket): these ads and the NPC shops.
function crafterShotMarket(options = {}) {
    const board = crafterShotBoard(options);
    return () => ({ board, npcOffersFor: id => invoke('GameServer/Bot/Economy/MarketOpportunity').npcOffersAll(id),
        tripFrom: () => () => 0 });
}

module.exports = { crafterShotRecords, crafterShotBoard, crafterShotMarket, GRADED };
