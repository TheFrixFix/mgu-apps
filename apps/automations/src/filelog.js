// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * A log readable on the car: appends the app's log lines to
 * /tmp/luca_automations.log (tmpfs: no eMMC wear, gone at the next restart),
 * besides DLT. Installed on the first line of main.js.
 *
 * - The start (pid, version, argv), uncaughtException and unhandledRejection.
 * - Every line of the SDK's shared logger (getSDKLogger(), a singleton): its
 *   methods are wrapped, so the SDK's own startup lines land here too.
 * - A watchdog: one line if 'initialized' has not fired WATCHDOG_MS after start.
 * - Size cap: over MAX_BYTES the file moves to <file>.1 (one kept) and a fresh
 *   one starts.
 *
 * Never throws into the app: every file error is swallowed.
 *
 * Overrides (for the bench): env AUTOMATIONS_LOG (path), AUTOMATIONS_LOG_WATCHDOG_MS,
 * or install({ path, maxBytes, watchdogMs, logger, version }).
 */
const fs = require('fs');
const path = require('path');
const util = require('util');

const DEFAULT_PATH = '/tmp/luca_automations.log';
const MAX_BYTES = 256 * 1024;
const WATCHDOG_MS = 20000;
/* not the generic 'log': a level method may call it, doubling the line */
const LEVELS = ['error', 'warn', 'info', 'debug', 'verbose', 'silly'];

function stamp() {
    return new Date().toISOString();
}

function text(args) {
    try {
        return Array.prototype.map.call(args, (a) => (typeof a === 'string' ? a : util.inspect(a))).join(' ');
    } catch (e) {
        return '(unprintable)';
    }
}

function createFileLog(opts) {
    const o = opts || {};
    const file = o.path || process.env.AUTOMATIONS_LOG || DEFAULT_PATH;
    const maxBytes = o.maxBytes || MAX_BYTES;
    let size = -1;

    function write(level, msg) {
        try {
            const line = `${stamp()} ${process.pid} ${level} ${msg}\n`;
            if (size < 0) {
                try { size = fs.statSync(file).size; } catch (e) { size = 0; }
            }
            if (size + Buffer.byteLength(line) > maxBytes && size > 0) {
                try {
                    fs.renameSync(file, `${file}.1`);
                } catch (e) {
                    /* no .1 possible: start the file afresh, so it stays capped */
                    fs.writeFileSync(file, '');
                }
                size = 0;
            }
            fs.appendFileSync(file, line);
            size += Buffer.byteLength(line);
        } catch (e) {
            /* never into the app */
            size = -1;
        }
    }
    return { file, write };
}

/* Wraps each level method of the logger so its lines are copied to the
 * file. The logger may be a Proxy: assignment is tried; where it fails or
 * does not stick, the level is left alone. Returns the levels wrapped. */
function wrapLogger(logger, log) {
    const wrapped = [];
    if (!logger) return wrapped;
    let inside = false;
    LEVELS.forEach((level) => {
        try {
            const orig = logger[level];
            if (typeof orig !== 'function' || orig.__fileLogged) return;
            const fn = function () {
                if (inside) return orig.apply(logger, arguments);
                inside = true;
                try {
                    log.write(level, text(arguments));
                    return orig.apply(logger, arguments);
                } finally {
                    inside = false;
                }
            };
            fn.__fileLogged = true;
            logger[level] = fn;
            if (logger[level] === fn) wrapped.push(level);
        } catch (e) {
            /* a Proxy that refuses: DLT only for this level */
        }
    });
    return wrapped;
}

let installed = null;

function install(opts) {
    if (installed) return installed;
    const o = opts || {};
    const log = createFileLog(o);
    let version = o.version;
    if (!version) {
        /* package.json sits one up from javascript/, where the runner is */
        try {
            const pkg = path.join(path.dirname(require.main.filename), '..', 'package.json');
            version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || '?';
        } catch (e) {
            version = '?';
        }
    }
    log.write('info', `automations ${version} start pid ${process.pid} argv ${JSON.stringify(process.argv)}`);

    let logger = o.logger;
    if (!logger) {
        try { logger = require('oap-sdk/src/logging/logging').getSDKLogger(); } catch (e) {
            log.write('warn', `no SDK logger: ${e && e.message}`);
        }
    }
    const wrapped = wrapLogger(logger, log);
    log.write('info', `SDK logger levels copied here: ${wrapped.join(',') || 'none'}`);

    /* Logged; Node's default (print and exit 1) is kept when the app has no
     * handler of its own. */
    process.on('uncaughtException', (err) => {
        log.write('error', `uncaughtException: ${err && err.stack ? err.stack : err}`);
        if (process.listenerCount('uncaughtException') === 1) {
            try { process.stderr.write(`${err && err.stack ? err.stack : err}\n`); } catch (e) { /* none */ }
            process.exit(1);
        }
    });
    process.on('unhandledRejection', (reason) => {
        const msg = `unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`;
        log.write('error', msg);
        /* a listener silences Node's own warning: keep it in the journal */
        try { process.stderr.write(`${msg}\n`); } catch (e) { /* none */ }
    });

    const watchdogMs = o.watchdogMs || Number(process.env.AUTOMATIONS_LOG_WATCHDOG_MS) || WATCHDOG_MS;
    let initializedSeen = false;
    const timer = setTimeout(() => {
        if (!initializedSeen) {
            log.write('warn', `watchdog: 'initialized' has not fired ${watchdogMs} ms after start (the SDK's start is stuck)`);
        }
    }, watchdogMs);
    if (timer.unref) timer.unref();

    installed = {
        file: log.file,
        write: log.write,
        wrapped,
        /* the app calls this once 'initialized' fires */
        initialized() {
            initializedSeen = true;
            clearTimeout(timer);
        }
    };
    return installed;
}

/* For the app's own milestones; a no-op until install(). */
function milestone(msg) {
    if (installed) installed.write('info', msg);
}

function initialized() {
    if (installed) installed.initialized();
}

module.exports = { install, milestone, initialized, createFileLog, wrapLogger, DEFAULT_PATH, MAX_BYTES, WATCHDOG_MS,
    _reset() { installed = null; } };
