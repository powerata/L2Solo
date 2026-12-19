'use strict';
const ShowBoard = require('../../Network/Response/ShowBoard');
const { esc, font } = require('./HtmlKit');
const clanPage = { kind: 'clan', request: { kind: 'open' } };
const homePage = { kind: 'home' };
const marketPage = { kind: 'market' };
const commands = group => ({ kind: 'commands', group });
const headings = { party: 'Party', trade: 'Trade', world: 'Adventures' };

// The board has a separate revision from both the market and NPC dialogs.
// Only short numeric references and the page's named edit fields go to C4.
function page(session) {
    const actor = session.actor, revision = session.nativeCommunityRevision = (session.nativeCommunityRevision || 0) + 1;
    delete session.nativeCommunityWindow;
    const current = () => session.actor === actor && session.nativeCommunityRevision === revision && !session.characterLeaving;
    const actions = [], rows = [];
    function register(action) {
        const args = (action.fields || []).map(key => ' $' + key).join('');
        return 'community ' + revision + ' ' + (actions.push(action) - 1) + args;
    }
    const link = (label, action) => '<a action="bypass ' + register(action) + '">' + esc(label) + '</a>';
    const tabs = [homePage, marketPage, commands('world'), clanPage, commands('party'),
        commands('trade'), commands('social'), homePage].map(register);
    const nav = [['Home', homePage], ['Clans', clanPage], ['Market', marketPage],
        ...Object.entries(headings).map(([group, name]) => [name, commands(group)])];
    const header = '<center><table width=610 cellspacing=0 cellpadding=0><tr>' + nav.map(([label, action]) =>
        '<td FIXWIDTH=100 align=center>' + link(label, action) + '</td>').join('') + '</tr></table>'
        + '<img src="L2UI.SquareGray" width=600 height=1></center><br>';
    const wrap = body => '<html><body><br>' + header + '<center><table width=610 cellspacing=0 cellpadding=0><tr><td FIXWIDTH=610>'
        + body + '</td></tr></table></center></body></html>';
    const edit = (name, width, maxLength) => {
        if (!/^[a-zA-Z0-9_]+$/.test(name)) throw Error('Invalid community field');
        return '<edit var="' + name + '" width=' + Math.min(420, width) + ' height=15 length=' + maxLength + '>';
    };
    const content = () => wrap(rows.join('<br1>'));
    return {
        current, edit, anchor: link,
        close: () => { if (current()) close(session); },
        block: html => rows.push(html),
        // A failed fit must not leave clickable references to invisible rows.
        tryBlock(build) {
            const start = actions.length;
            rows.push(build());
            if (content().length < ShowBoard.LIMIT) return true;
            rows.pop();
            actions.length = start;
            return false;
        },
        title: text => rows.push('<font color="LEVEL">' + esc(text) + '</font>'),
        line: text => rows.push(esc(text)),
        link: (label, action) => rows.push(link(label, action)),
        folder(label, action, summary) {
            rows.push('<table width=600 cellspacing=0 cellpadding=2><tr><td FIXWIDTH=42 align=center>'
                + '<img src="L2UI.bbs_folder" width=32 height=32></td><td FIXWIDTH=540>'
                + link(label, action) + '<br1>' + font(summary, 'B0B0B0') + '</td></tr></table>'
                + '<img src="L2UI.SquareGray" width=600 height=1>');
        },
        form(fields, entries) {
            if (fields.length === 1 && entries.length === 1 && fields[0][2] <= 250) {
                const [key, label, size, limit] = fields[0];
                rows.push('<table width=600 cellspacing=0 cellpadding=2 bgcolor=25282D><tr><td FIXWIDTH=160>'
                    + esc(label) + '</td><td FIXWIDTH=' + (size + 10) + '>' + edit(key, size, limit)
                    + '</td><td align=center>' + link(...entries[0]) + '</td></tr></table><br>');
                return;
            }
            const width = Math.floor(588 / entries.length);
            rows.push('<table width=600 cellspacing=0 cellpadding=2 bgcolor=25282D>'
                + fields.map(([key, label, size, limit]) => '<tr><td FIXWIDTH=245>' + esc(label)
                    + '</td><td FIXWIDTH=340>' + edit(key, size, limit) + '</td></tr>').join('')
                + '</table><table width=600 cellspacing=0 cellpadding=2 bgcolor=25282D><tr>'
                + entries.map(([label, action]) => '<td FIXWIDTH=' + width + ' align=center>' + link(label, action) + '</td>').join('')
                + '</tr></table><br>');
        },
        send() {
            if (!current()) return;
            let html = content();
            if (html.length >= ShowBoard.LIMIT) {
                utils.infoWarn('CommunityBoard', 'oversize page (%d chars)', html.length);
                actions.length = tabs.length + nav.length;
                html = wrap('This page is too large. Choose a section above or use .clan.');
            }
            session.nativeCommunityWindow = { actor, revision, actions };
            for (const packet of ShowBoard(html, tabs)) session.dataSendToMe(packet);
        }
    };
}

function open(session) {
    if (!session?.actor || session.characterLeaving) return;
    const view = page(session);
    const clan = invoke('GameServer/Clan/ClanService').findById(Number(session.actor.fetchClanId?.()));
    const own = clan && (session.nativeClanReport?.clanId === clan.id
        || invoke('GameServer/Bot/Population/BotLifeState').cachedState(clan.leaderId));
    view.title('Community');
    view.folder(own ? 'My clan - ' + clan.name : 'Find a clan', clanPage, own
        ? 'Goals, members, equipment and territory.' : 'Browse clans, check their goals and apply to join.');
    if (own) {
        const status = require('../../Clan/PlayerClanReport').status(clan);
        const objective = session.nativeClanReport?.clanId === clan.id && session.nativeClanReport.objective;
        if (objective) view.line('Goal - ' + objective);
        if (status.place) view.line(status.place.name + ' - ' + status.place.status + ' - ' + status.place.rivals + ' rivals');
        if (status.operation) view.title(status.operation.text);
        view.link('Field report', { kind: 'clan', request: { kind: 'report', clanId: clan.id, leaderId: clan.leaderId } });
    }
    view.folder('Market Board', marketPage, 'Compare prices, buy and sell items, manage orders or find a crafter.');
    view.folder('Party and friends', commands('party'), 'Invite companions, lead a party or send a message.');
    view.folder('Trade and personal shops', commands('trade'), 'Trade directly, request buffs or manage an AFK shop.');
    view.folder('Adventures and services', commands('world'), 'Look up drops, plan a siege or enter the arena.');
    view.send();
}

function close(session) {
    delete session.nativeCommunityWindow;
    session.nativeCommunityRevision++;
    session.dataSendToMe(ShowBoard.close());
}

async function handle(session, parts) {
    const saved = session?.nativeCommunityWindow;
    if (!saved || saved.actor !== session.actor || session.characterLeaving
        || parts[1] !== String(saved.revision) || !/^(0|[1-9]\d{0,2})$/.test(parts[2])) return;
    const action = saved.actions[Number(parts[2])];
    if (!action || (!action.fields?.length && parts.length !== 3)) return;
    const input = parts.slice(3).join(' ').trim();
    if (input.length > 256 || /[\p{Cc}$]/u.test(input)) return;
    // Consume before dispatch. A double click cannot repeat a command.
    delete session.nativeCommunityWindow;
    if (action.kind === 'home') return open(session);
    const view = page(session);
    if (action.kind === 'market') {
        const market = invoke('GameServer/AfkTrade/PlayerBoardWindow');
        if (session.nativeBoardVersion >= 1) {
            close(session);
            return market.open(session);
        }
        return market.open(session, view, action, input);
    }
    if (action.kind === 'clan') return require('../../Clan/PlayerClan').run(session, action.request, view);
    const Commands = require('./CommunityCommands');
    if (action.kind === 'command') {
        const result = await Commands.execute(session, action, input);
        if (!view.current()) return;
        if (result?.done) return close(session);
        if (result?.confirm) {
            view.title('Confirm action');
            view.line(result.confirm);
            view.link('Confirm', result.action);
            view.link('Cancel', commands(action.group));
        } else Commands.render(session, view, action.group, result?.message);
    } else Commands.render(session, view, action.group);
    view.send();
}

module.exports = { open, handle };
