'use strict';
const SendPacket = invoke('Packet/Send');

// Keep a complete page in 101. Clear both continuation buffers even when
// the previous page was longer. The limit includes the html/body wrappers.
const LIMIT = 3800;
function showBoard(html, tabs) {
    if (html.length >= LIMIT || tabs.length !== 8) throw Error('Invalid community board page');
    return ['101', '102', '103'].map(id => {
        const packet = new SendPacket(0x6e).writeC(1);
        for (const command of tabs) packet.writeS('bypass ' + command);
        return packet.writeS(id + '\x08' + (id === '101' ? html : '')).fetchBuffer();
    });
}
showBoard.close = () => new SendPacket(0x6e).writeC(0).fetchBuffer();
showBoard.LIMIT = LIMIT;
module.exports = showBoard;
