// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* Entry point: starts the Automations app. The file log comes first, so it
 * sees the SDK's whole start. The app stays resident on a failed start so
 * the app manager can stop or restart it. */
require('./filelog.js').install();
const logging = require('oap-sdk/src/logging/logging');
const { AutomationsApp } = require('./app.js');

const app = new AutomationsApp();
app.start().catch((err) => {
    logging.getSDKLogger().error(`automations failed to start: ${err && err.message}`);
});
