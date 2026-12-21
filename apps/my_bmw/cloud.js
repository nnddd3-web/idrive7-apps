'use strict';
/**
 * cloud.js - Secure HTTPS sync client for My BMW cloud backend (Node.js 8 compatible).
 *
 *   - Generates & persists random deviceId.deviceSecret in ctx.dataDir/my_bmw_auth.json
 *   - Zero secrets committed in git; pairing happens via QR code -> owner PWA
 *   - Primary TLS 1.2+ to mybmw.104-128-131-170.sslip.io with strict X.509 CA verification
 *     (ISRG Root X1 + X2 from certs.js); automatic fallback to VPS IP 104.128.131.170
 *     with Host header + explicit SAN checkServerIdentity if DNS/SNI fails.
 *   - Bounded Store-and-Forward drive queue (my_bmw_queue.json) + cached weather.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const tls = require('tls');
const { getCaBundle } = require('./certs');

const DEFAULT_ENDPOINT = {
    proto: 'https',
    host: 'mybmw.104-128-131-170.sslip.io',
    ip: '104.128.131.170',
    port: 443,
    path: '/mybmw/api/v1/car/sync',
    servername: 'mybmw.104-128-131-170.sslip.io',
};

const MAX_QUEUE = 50;
const REQUEST_TIMEOUT_MS = 8000;
const VIN_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/g;
const SKIP_VIN_KEYS = { deviceId: 1, deviceSecret: 1, driveId: 1 };
const FALLBACK_CODES = {
    ENOTFOUND: 1,
    EAI_AGAIN: 1,
    ECONNRESET: 1,
    ETIMEDOUT: 1,
    ECONNREFUSED: 1,
    EHOSTUNREACH: 1,
    ENETUNREACH: 1,
    EPIPE: 1,
    EPROTO: 1,
};

let MULTI_ECDH_CURVE = null;
try {
    if (typeof tls.createSecureContext === 'function') {
        tls.createSecureContext({ ecdhCurve: 'prime256v1:secp384r1' });
        MULTI_ECDH_CURVE = 'prime256v1:secp384r1';
    }
} catch (e) {
    MULTI_ECDH_CURVE = null;
}

function isCertVerifyError(err) {
    const code = err && err.code ? String(err.code) : '';
    const msg = err && err.message ? String(err.message) : '';
    if (/^(CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME|HOSTNAME_MISMATCH)/i.test(code)) {
        return true;
    }
    return /certificate|altname|self[- ]signed/i.test(msg);
}

function writeAtomic(file, text) {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

function scrubVin(value, key) {
    if (key && SKIP_VIN_KEYS[key]) return value;
    if (typeof value === 'string') return value.replace(VIN_RE, '<VIN>');
    if (Array.isArray(value)) return value.map(function (v) { return scrubVin(v, null); });
    if (value && typeof value === 'object') {
        const out = {};
        Object.keys(value).forEach(function (k) {
            out[k] = scrubVin(value[k], k);
        });
        return out;
    }
    return value;
}

function isOldNode() {
    const parts = String(process.versions && process.versions.node || '0').split('.');
    return parseInt(parts[0], 10) < 11;
}

class CloudClient {
    constructor(opts) {
        this.dataDir = opts.dataDir;
        this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
        this.endpoint = Object.assign({}, DEFAULT_ENDPOINT, opts.endpoint || {});
        this.authFile = path.join(this.dataDir, 'my_bmw_auth.json');
        this.queueFile = path.join(this.dataDir, 'my_bmw_queue.json');
        this.weatherFile = path.join(this.dataDir, 'my_bmw_weather.json');
        this.stateFile = path.join(this.dataDir, 'my_bmw_cloud_state.json');

        this.auth = this._loadOrCreateAuth();
        this.queue = readJsonSafe(this.queueFile, []);
        if (!Array.isArray(this.queue)) this.queue = [];
        this.weather = readJsonSafe(this.weatherFile, null);
        const savedState = readJsonSafe(this.stateFile, {});
        this.paired = !!savedState.paired;
        this.lastSyncAt = typeof savedState.lastSyncAt === 'number' ? savedState.lastSyncAt : 0;
        this.lastError = typeof savedState.lastError === 'string' ? savedState.lastError : '';
        this.lastRoute = typeof savedState.lastRoute === 'string' ? savedState.lastRoute : '';
        this.busy = false;
        this.ca = this.endpoint.proto === 'https' ? getCaBundle() : null;
    }

    _loadOrCreateAuth() {
        const existing = readJsonSafe(this.authFile, null);
        if (existing && /^[a-f0-9]{8,24}$/.test(existing.deviceId || '') && /^[a-f0-9]{32,64}$/.test(existing.deviceSecret || '')) {
            return { deviceId: existing.deviceId, deviceSecret: existing.deviceSecret };
        }
        return this.rotateAuth();
    }

    rotateAuth() {
        const next = {
            deviceId: crypto.randomBytes(6).toString('hex'),
            deviceSecret: crypto.randomBytes(24).toString('hex'),
        };
        this.auth = next;
        this.paired = false;
        this.lastError = '';
        try {
            writeAtomic(this.authFile, JSON.stringify(next));
            this._saveState();
        } catch (e) {
            this.log.warn('my_bmw auth save: ' + (e && e.message || e));
        }
        return next;
    }

    _saveState() {
        try {
            writeAtomic(this.stateFile, JSON.stringify({
                paired: this.paired,
                lastSyncAt: this.lastSyncAt,
                lastError: this.lastError,
                lastRoute: this.lastRoute,
            }));
        } catch (e) {
            this.log.warn('my_bmw state save: ' + (e && e.message || e));
        }
    }

    _saveQueue() {
        try {
            writeAtomic(this.queueFile, JSON.stringify(this.queue));
        } catch (e) {
            this.log.warn('my_bmw queue save: ' + (e && e.message || e));
        }
    }

    _saveWeather() {
        if (!this.weather) return;
        try {
            writeAtomic(this.weatherFile, JSON.stringify(this.weather));
        } catch (e) {
            this.log.warn('my_bmw weather save: ' + (e && e.message || e));
        }
    }

    pairCode() {
        return this.auth.deviceId + '.' + this.auth.deviceSecret;
    }

    pairUrl() {
        const base = this.endpoint.proto + '://' + this.endpoint.host;
        const portPart = (this.endpoint.proto === 'https' && this.endpoint.port === 443) ||
            (this.endpoint.proto === 'http' && this.endpoint.port === 80) ? '' : (':' + this.endpoint.port);
        const pathPart = this.endpoint.path.replace(/\/api\/v1\/car\/sync$/, '/');
        return base + portPart + pathPart + '#pair=' + this.pairCode();
    }

    enqueueDrive(drive) {
        if (!drive || !drive.driveId) return;
        const clean = scrubVin(drive, null);
        const idx = this.queue.findIndex(function (d) { return d && d.driveId === clean.driveId; });
        if (idx >= 0) this.queue[idx] = clean;
        else this.queue.push(clean);
        while (this.queue.length > MAX_QUEUE) this.queue.shift();
        this._saveQueue();
    }

    _postOnce(targetHost, omitSni, bodyStr) {
        const self = this;
        return new Promise(function (resolve, reject) {
            const isHttps = self.endpoint.proto === 'https';
            const mod = isHttps ? https : http;
            const buf = Buffer.from(bodyStr, 'utf8');
            const options = {
                hostname: targetHost,
                port: self.endpoint.port,
                path: self.endpoint.path,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': buf.length,
                    'Host': self.endpoint.servername || self.endpoint.host,
                    'Authorization': 'Bearer ' + self.pairCode(),
                    'User-Agent': 'MyBMW-iDrive7/1.1',
                },
            };
            if (isHttps) {
                options.ca = self.ca;
                options.rejectUnauthorized = true;
                if (MULTI_ECDH_CURVE) options.ecdhCurve = MULTI_ECDH_CURVE;
                if (isOldNode()) options.secureProtocol = 'TLSv1_2_method';
                if (omitSni) {
                    options.servername = '';
                    options.checkServerIdentity = function (host, cert) {
                        return tls.checkServerIdentity(self.endpoint.servername || self.endpoint.host, cert);
                    };
                } else {
                    options.servername = self.endpoint.servername || self.endpoint.host;
                }
            }

            let settled = false;
            const done = function (err, res) {
                if (settled) return;
                settled = true;
                if (err) reject(err);
                else resolve(res);
            };

            const req = mod.request(options, function (res) {
                const chunks = [];
                let total = 0;
                res.on('data', function (chunk) {
                    total += chunk.length;
                    if (total <= 128 * 1024) chunks.push(chunk);
                });
                res.on('end', function () {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let data = null;
                    try { data = JSON.parse(text); } catch (e) { data = null; }
                    done(null, { status: res.statusCode || 0, data: data, text: text });
                });
            });

            req.setTimeout(REQUEST_TIMEOUT_MS, function () {
                const err = new Error('timeout');
                err.code = 'ETIMEDOUT';
                req.abort();
                done(err);
            });
            req.on('error', function (err) {
                done(err);
            });
            req.write(buf);
            req.end();
        });
    }

    async sync(payload) {
        if (this.busy) return { ok: false, skipped: true };
        this.busy = true;
        try {
            const batchDrives = this.queue.slice(0, 10);
            const cleanPayload = scrubVin({
                city: payload.city || 'nn',
                telemetry: payload.telemetry || null,
                faults: payload.faults || null,
                diesel: payload.diesel || null,
                drives: batchDrives,
            }, null);
            const bodyStr = JSON.stringify(cleanPayload);

            let res = null;
            let route = 'domain';
            try {
                res = await this._postOnce(this.endpoint.host, false, bodyStr);
            } catch (e) {
                const code = e && e.code || '';
                const msg = e && e.message || '';
                const canFallback = this.endpoint.ip && this.endpoint.ip !== this.endpoint.host &&
                    !isCertVerifyError(e) &&
                    (FALLBACK_CODES[code] || /timeout|EPROTO|handshake failure|unknown protocol/i.test(msg));
                if (!canFallback) throw e;
                route = 'ip-fallback';
                this.log.warn('my_bmw primary host failed (' + (code || msg) + '), trying IP fallback');
                res = await this._postOnce(this.endpoint.ip, true, bodyStr);
            }

            if (!res || !res.data || typeof res.data !== 'object') {
                this.lastError = 'HTTP ' + (res ? res.status : 0);
                this._saveState();
                return { ok: false, error: this.lastError };
            }

            if (res.data.weather && res.data.weather.available) {
                this.weather = res.data.weather;
                this._saveWeather();
            }

            if (res.status === 202 && res.data.paired === false) {
                this.paired = false;
                this.lastSyncAt = Date.now();
                this.lastRoute = route;
                this.lastError = 'awaiting_pair';
                this._saveState();
                return { ok: true, paired: false, weather: this.weather, route: route };
            }

            if (res.status >= 200 && res.status < 300 && res.data.ok) {
                this.paired = true;
                this.lastSyncAt = Date.now();
                this.lastRoute = route;
                this.lastError = '';
                const acked = Array.isArray(res.data.ackedDrives) ? res.data.ackedDrives : [];
                if (acked.length) {
                    const ackSet = {};
                    acked.forEach(function (id) { ackSet[id] = 1; });
                    this.queue = this.queue.filter(function (d) { return d && !ackSet[d.driveId]; });
                    this._saveQueue();
                }
                this._saveState();
                return { ok: true, paired: true, weather: this.weather, acked: acked, route: route };
            }

            this.lastError = 'HTTP ' + res.status;
            this._saveState();
            return { ok: false, error: this.lastError };
        } catch (e) {
            this.lastError = (e && (e.code || e.message)) || 'network_error';
            this._saveState();
            this.log.warn('my_bmw sync failed: ' + this.lastError);
            return { ok: false, error: this.lastError };
        } finally {
            this.busy = false;
        }
    }
}

module.exports = { CloudClient, DEFAULT_ENDPOINT, scrubVin, writeAtomic };
