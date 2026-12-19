'use strict';

// A target name alone never authorizes PvP. Both simulation modes require
// a recorded hostile action within the same window, including at handoff.
module.exports = { MEMORY_MS: 15000, CONTROL_RETRY_MS: 8000 };
