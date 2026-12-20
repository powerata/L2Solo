'use strict';

// Check before migrations or changes to the journal. Never wipe a different world.
const VERSION = 'live-1';

function check(db) {
    const has = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const version = has('world_meta') && db.prepare("SELECT value FROM world_meta WHERE key='botWorldFormat'").get()?.value;
    if (version === VERSION) return;
    const legacy = has('bot_life_state') && (db.prepare('SELECT 1 FROM bot_life_state LIMIT 1').get()
        || db.prepare('PRAGMA table_info(bot_life_state)').all().some(column => column.name === 'nextResolveAt'));
    if (version || legacy) {
        throw Error('Incompatible bot world. Create a new world in the launcher. Existing saves have not been converted.');
    }
}

function stamp(db) {
    db.prepare("INSERT OR IGNORE INTO world_meta (key, value) VALUES ('botWorldFormat', ?)").run(VERSION);
}

module.exports = { check, stamp, VERSION };
