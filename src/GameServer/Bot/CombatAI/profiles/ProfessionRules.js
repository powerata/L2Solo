'use strict';

// Use the profession already held, never the projected transfer or level.
const groupOnly = new Set([16, 17, 30, 43, 97, 98, 105, 112]);
const casterSupport = new Set([15, 29, 42, ...groupOnly]);

function isGroupOnly(classId) {
    return groupOnly.has(Number(classId));
}

function isCasterSupport(classId) {
    return casterSupport.has(Number(classId));
}

module.exports = { isGroupOnly, isCasterSupport };
