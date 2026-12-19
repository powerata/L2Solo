const ClanGear = require('../Items/ClanGear');
function canDeposit(item) {
    return !item.fetchEquipped?.() && !ClanGear.locked(item) && !require('../Siege/CastleServices').isRegalia(item.fetchSelfId?.())
        && item.fetchKind?.() !== 'Other.Quest'
        && Number(item.fetchClass2?.()) !== 3;
}

module.exports = { canDeposit };
