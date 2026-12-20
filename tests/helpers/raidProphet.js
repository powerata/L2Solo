'use strict';

// Keep the captured profession, level, spells and group. The first C-grade
// tunic gives this Prophet more native max MP after preparing the party.
function equipKarmian(prophet) {
    const mithril = prophet.inventory[437];
    if (!mithril?.equipped || prophet.stats.classId !== 17) throw new Error('Expected the Prophet in a Mithril Tunic');
    const tunic = { ...mithril, selfId: 439, rank: 'c' };
    prophet.inventory[439] = tunic;
    delete prophet.inventory[437];
    prophet.items = prophet.items.map(item => item.selfId === 437 ? tunic : item);
}

module.exports = { equipKarmian };
