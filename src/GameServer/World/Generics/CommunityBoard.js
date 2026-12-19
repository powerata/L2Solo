'use strict';
const ShowBoard = require('../../Network/Response/ShowBoard');
const { esc, button } = require('./HtmlKit');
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
    const header = '<center><table width=570 bgcolor=232323><tr>' + nav.map(([label, action]) =>
        '<td width=95 align=center>' + link(label, action) + '</td>').join('') + '</tr></table></center><br>';
    const wrap = body => '<html><body><br>' + header + '<center><table width=570><tr><td width=570>'
        + body + '</td></tr></table></center></body></html>';
    return {
        current,
        title: text => rows.push('<font color="LEVEL">' + esc(text) + '</font>'),
        line: text => rows.push(esc(text)),
        link: (label, action) => rows.push(link(label, action)),
        choices: entries => rows.push('<table width=550><tr>' + entries.map(([label, action]) =>
            '<td width=275 align=center>' + button(label, register(action), { width: 224, hide: false }) + '</td>'
        ).join('') + '</tr></table>'),
        field: (name, width, maxLength) => {
            if (!/^[a-zA-Z0-9_]+$/.test(name)) throw Error('Invalid community field');
            rows.push('<edit var="' + name + '" width=' + Math.min(420, width) + ' length=' + maxLength + '>');
        },
        send() {
            if (!current()) return;
            let html = wrap(rows.join('<br1>'));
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
    view.choices([[own ? 'My clan - ' + clan.name : 'Find a clan', clanPage], ['Market Board', marketPage]]);
    if (own) {
        const status = require('../../Clan/PlayerClanReport').status(clan);
        const objective = session.nativeClanReport?.clanId === clan.id && session.nativeClanReport.objective;
        if (objective) view.line('Goal - ' + objective);
        if (status.place) view.line(status.place.name + ' - ' + status.place.status + ' - ' + status.place.rivals + ' rivals');
        if (status.operation) view.title(status.operation.text);
        view.link('Field report', { kind: 'clan', request: { kind: 'report', clanId: clan.id, leaderId: clan.leaderId } });
    } else view.line('Browse independent clans, check their goals and apply to join.');
    view.title('Actions');
    view.link('Party and friends', commands('party'));
    view.link('Trade and personal shops', commands('trade'));
    view.link('Adventures and services', commands('world'));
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
    if (action.kind === 'market') {
        close(session);
        return invoke('GameServer/AfkTrade/PlayerBoardWindow').open(session);
    }
    const view = page(session);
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
