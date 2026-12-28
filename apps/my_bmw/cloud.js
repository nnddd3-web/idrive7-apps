'use strict';
/**
 * cloud.js - Secure multi-route HTTPS/AEAD sync client for My BMW cloud backend (Node.js 8 compatible).
 *
 *   - Generates & persists random deviceId.deviceSecret in ctx.dataDir/my_bmw_auth.json
 *   - Zero secrets committed in git; pairing happens via QR code -> owner PWA
 *   - Primary TLS 1.2+ to mybmw.104-128-131-170.sslip.io:443 with strict X.509 CA verification
 *     (ISRG Root X1 + X2 from certs.js); automatic anti-DPI cascade:
 *       https-443 -> https-8443 -> https-ip-8443 -> https-ip-443 -> sealed-80 (AES-256-GCM)
 *   - Never falls back on X.509 certificate verification errors (rejectUnauthorized: true always)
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
    altPort: 8443,
    sealedPort: 80,
    path: '/mybmw/api/v1/car/sync',
    sealedPath: '/mybmw/api/v1/car/sync-sealed',
    servername: 'mybmw.104-128-131-170.sslip.io',
};

const MAX_QUEUE = 50;
const REQUEST_TIMEOUT_MS = 5500;
const FALLBACK_STICKY_MS = 10 * 60 * 1000;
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

let BROWSER_CIPHERS = null;
try {
    const cand = 'ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-GCM-SHA384:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384';
    if (typeof tls.createSecureContext === 'function') {
        tls.createSecureContext({ ciphers: cand });
        BROWSER_CIPHERS = cand;
    }
} catch (e) {
    BROWSER_CIPHERS = null;
}

function isCertVerifyError(err) {
    const code = err && err.code ? String(err.code) : '';
    const msg = err && err.message ? String(err.message) : '';
    if (/^(CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME|HOSTNAME_MISMATCH)/i.test(code)) {
        return true;
    }
    return /certificate|altname|self[- ]signed/i.test(msg);
}

function formatNetError(err) {
    const code = err && err.code ? String(err.code) : '';
    const msg = err && err.message ? String(err.message) : '';
    if (code === 'EPROTO' && msg) {
        const m = /ssl routines:[^:]*:([^:]+)$/i.exec(msg) || /(handshake failure|unknown protocol|wrong version number|tlsv1 alert [a-z ]+|sslv3 alert [a-z ]+)/i.exec(msg);
        if (m) return 'EPROTO: ' + m[1].trim();
    }
    return code || msg || 'network_error';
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
        this.refuelQueueFile = path.join(this.dataDir, 'my_bmw_refuels.json');
        this.weatherFile = path.join(this.dataDir, 'my_bmw_weather.json');
        this.stateFile = path.join(this.dataDir, 'my_bmw_cloud_state.json');

        this.auth = this._loadOrCreateAuth();
        this.queue = readJsonSafe(this.queueFile, []);
        if (!Array.isArray(this.queue)) this.queue = [];
        this.refuelQueue = readJsonSafe(this.refuelQueueFile, []);
        if (!Array.isArray(this.refuelQueue)) this.refuelQueue = [];
        this.weather = readJsonSafe(this.weatherFile, null);
        const savedState = readJsonSafe(this.stateFile, {});
        this.paired = !!savedState.paired;
        this.lastSyncAt = typeof savedState.lastSyncAt === 'number' ? savedState.lastSyncAt : 0;
        this.lastError = typeof savedState.lastError === 'string' ? savedState.lastError : '';
        this.lastRoute = typeof savedState.lastRoute === 'string' ? savedState.lastRoute : '';
        this.lastFallbackAt = typeof savedState.lastFallbackAt === 'number' ? savedState.lastFallbackAt : 0;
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
        this.lastFallbackAt = 0;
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
                lastFallbackAt: this.lastFallbackAt,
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

    _saveRefuelQueue() {
        try {
            writeAtomic(this.refuelQueueFile, JSON.stringify(this.refuelQueue));
        } catch (e) {
            this.log.warn('my_bmw refuel queue save: ' + (e && e.message || e));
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

    enqueueRefuel(refuel) {
        if (!refuel || !refuel.refuelId) return;
        const clean = scrubVin(refuel, null);
        const idx = this.refuelQueue.findIndex(function (r) { return r && r.refuelId === clean.refuelId; });
        if (idx >= 0) this.refuelQueue[idx] = clean;
        else this.refuelQueue.push(clean);
        while (this.refuelQueue.length > MAX_QUEUE) this.refuelQueue.shift();
        this._saveRefuelQueue();
    }

    _rawPost(mod, options, bodyStr) {
        return new Promise(function (resolve, reject) {
            const buf = Buffer.from(bodyStr, 'utf8');
            options.method = 'POST';
            options.agent = false;
            options.headers = Object.assign({}, options.headers || {}, {
                'Content-Type': 'application/json',
                'Content-Length': buf.length,
                'User-Agent': 'MyBMW-iDrive7/1.1.2',
            });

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

    _postOnce(targetHost, omitSni, bodyStr, targetPort, isHttpsOverride) {
        const isHttps = isHttpsOverride !== undefined ? !!isHttpsOverride : (this.endpoint.proto === 'https');
        const mod = isHttps ? https : http;
        const self = this;
        const options = {
            hostname: targetHost,
            port: targetPort || this.endpoint.port,
            path: this.endpoint.path,
            headers: {
                'Host': this.endpoint.servername || this.endpoint.host,
                'Authorization': 'Bearer ' + this.pairCode(),
            },
        };
        if (isHttps) {
            options.ca = this.ca;
            options.rejectUnauthorized = true;
            if (MULTI_ECDH_CURVE) options.ecdhCurve = MULTI_ECDH_CURVE;
            if (BROWSER_CIPHERS) options.ciphers = BROWSER_CIPHERS;
            options.ALPNProtocols = ['http/1.1'];
            if (isOldNode()) options.secureProtocol = 'TLSv1_2_method';
            if (omitSni) {
                options.servername = '';
                options.checkServerIdentity = function (host, cert) {
                    return tls.checkServerIdentity(self.endpoint.servername || self.endpoint.host, cert);
                };
            } else {
                options.servername = this.endpoint.servername || this.endpoint.host;
            }
        }
        return this._rawPost(mod, options, bodyStr);
    }

    _sealedKeys() {
        const secretHash = crypto.createHash('sha256').update(this.auth.deviceSecret, 'utf8').digest('hex');
        const c2sKey = crypto.createHash('sha256').update('mybmw-sealed-c2s-v1:' + secretHash, 'utf8').digest();
        const s2cKey = crypto.createHash('sha256').update('mybmw-sealed-s2c-v1:' + secretHash, 'utf8').digest();
        return { c2sKey: c2sKey, s2cKey: s2cKey };
    }

    async _postSealedOnce(targetHost, targetPort, bodyStr) {
        const keys = this._sealedKeys();
        const iv = crypto.randomBytes(12);
        const ivHex = iv.toString('hex');
        const ts = Date.now();
        const aad = Buffer.from('mybmw-v1|' + this.auth.deviceId + '|' + ts + '|' + ivHex, 'utf8');
        const cipher = crypto.createCipheriv('aes-256-gcm', keys.c2sKey, iv);
        cipher.setAAD(aad);
        const ctBuf = Buffer.concat([cipher.update(Buffer.from(bodyStr, 'utf8')), cipher.final()]);
        const tagHex = cipher.getAuthTag().toString('hex');

        const outerBody = JSON.stringify({
            v: 1,
            id: this.auth.deviceId,
            ts: ts,
            iv: ivHex,
            ct: ctBuf.toString('base64'),
            tag: tagHex,
        });

        // Zero Authorization header on port 80: deviceSecret never crosses plaintext HTTP
        const res = await this._rawPost(http, {
            hostname: targetHost,
            port: targetPort,
            path: this.endpoint.sealedPath || DEFAULT_ENDPOINT.sealedPath,
            headers: {
                'Host': this.endpoint.servername || this.endpoint.host,
            },
        }, outerBody);

        if (!res) throw new Error('sealed_no_response');
        if (res.status === 401 && res.data && typeof res.data === 'object') {
            return { status: 401, data: res.data, text: res.text };
        }
        if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
            throw new Error('sealed_blocked_HTTP_' + res.status);
        }
        const env = res.data;
        if (env.v !== 1 || !/^[a-f0-9]{24}$/.test(env.iv || '') || !/^[a-f0-9]{32}$/.test(env.tag || '') || typeof env.ct !== 'string') {
            throw new Error('sealed_bad_envelope');
        }
        const respIv = Buffer.from(env.iv, 'hex');
        const respTag = Buffer.from(env.tag, 'hex');
        const respCt = Buffer.from(env.ct, 'base64');
        const respAad = Buffer.from('mybmw-resp-v1|' + this.auth.deviceId + '|' + ivHex + '|' + env.iv, 'utf8');
        const decipher = crypto.createDecipheriv('aes-256-gcm', keys.s2cKey, respIv);
        decipher.setAAD(respAad);
        decipher.setAuthTag(respTag);
        let plainText;
        try {
            plainText = Buffer.concat([decipher.update(respCt), decipher.final()]).toString('utf8');
        } catch (e) {
            throw new Error('sealed_bad_tag');
        }
        let inner;
        try {
            inner = JSON.parse(plainText);
        } catch (e) {
            throw new Error('sealed_bad_json');
        }
        return { status: 200, data: inner, text: plainText };
    }

    _buildRoutes() {
        const ep = this.endpoint;
        const routes = [];
        if (ep.proto === 'https') {
            routes.push({ name: 'https-443', host: ep.host, port: ep.port, omitSni: false, kind: 'tls' });
            if (ep.altPort !== false && ep.port === 443) {
                routes.push({ name: 'https-8443', host: ep.host, port: ep.altPort || 8443, omitSni: false, kind: 'tls' });
            }
            if (ep.ip && ep.ip !== ep.host && ep.altPort !== false && ep.port === 443) {
                routes.push({ name: 'https-ip-8443', host: ep.ip, port: ep.altPort || 8443, omitSni: true, kind: 'tls' });
            }
            if (ep.ip && ep.ip !== ep.host) {
                routes.push({ name: 'https-ip-443', host: ep.ip, port: ep.port, omitSni: true, kind: 'tls' });
            }
            if (ep.sealedPort !== false) {
                routes.push({ name: 'sealed-80', host: ep.ip || ep.host, port: ep.sealedPort || 80, kind: 'sealed' });
            }
        } else {
            routes.push({ name: 'http', host: ep.host, port: ep.port, omitSni: false, kind: 'plain' });
            if (ep.enableSealedFallback) {
                routes.push({ name: 'sealed', host: ep.ip || ep.host, port: ep.sealedPort || ep.port, kind: 'sealed' });
            }
        }

        // Sticky fast-route: reuse working fallback route for 10 min before re-probing primary
        if (this.lastRoute && this.lastRoute !== routes[0].name && this.lastFallbackAt &&
            (Date.now() - this.lastFallbackAt) < FALLBACK_STICKY_MS) {
            const idx = routes.findIndex(function (r) { return r.name === this.lastRoute; }, this);
            if (idx > 0) {
                const preferred = routes.splice(idx, 1)[0];
                routes.unshift(preferred);
            }
        }
        return routes;
    }

    async sync(payload) {
        if (this.busy) return { ok: false, skipped: true };
        this.busy = true;
        try {
            const batchDrives = this.queue.slice(0, 10);
            const batchRefuels = this.refuelQueue.slice(0, 10);
            const cleanPayload = scrubVin({
                city: payload.city || 'nn',
                telemetry: payload.telemetry || null,
                faults: payload.faults || null,
                diesel: payload.diesel || null,
                drives: batchDrives,
                refuels: batchRefuels,
            }, null);
            const bodyStr = JSON.stringify(cleanPayload);

            const routes = this._buildRoutes();
            let res = null;
            let routeName = routes[0].name;
            let lastErr = null;
            const isPrimaryName = this.endpoint.proto === 'https' ? 'https-443' : 'http';

            for (let i = 0; i < routes.length; i++) {
                const rt = routes[i];
                try {
                    if (rt.kind === 'sealed') {
                        res = await this._postSealedOnce(rt.host, rt.port, bodyStr);
                    } else {
                        res = await this._postOnce(rt.host, rt.omitSni, bodyStr, rt.port, rt.kind === 'tls');
                    }
                    routeName = rt.name;
                    lastErr = null;
                    break;
                } catch (e) {
                    lastErr = e;
                    // Never fall back or downgrade on certificate verification errors
                    if (isCertVerifyError(e)) throw e;
                    const code = e && e.code || '';
                    const msg = e && e.message || '';
                    const canContinue = i < routes.length - 1 && (
                        FALLBACK_CODES[code] ||
                        /timeout|EPROTO|handshake failure|unknown protocol|sealed_/i.test(msg)
                    );
                    if (!canContinue) throw e;
                    this.log.warn('my_bmw route ' + rt.name + ' failed (' + formatNetError(e) + '), trying next');
                }
            }
            if (!res && lastErr) throw lastErr;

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
                this.lastRoute = routeName;
                this.lastFallbackAt = routeName !== isPrimaryName ? this.lastSyncAt : 0;
                this.lastError = 'awaiting_pair';
                this._saveState();
                return { ok: true, paired: false, weather: this.weather, route: routeName };
            }

            if (res.status >= 200 && res.status < 300 && res.data.ok) {
                this.paired = true;
                this.lastSyncAt = Date.now();
                this.lastRoute = routeName;
                this.lastFallbackAt = routeName !== isPrimaryName ? this.lastSyncAt : 0;
                this.lastError = '';
                const acked = Array.isArray(res.data.ackedDrives) ? res.data.ackedDrives : [];
                if (acked.length) {
                    const ackSet = {};
                    acked.forEach(function (id) { ackSet[id] = 1; });
                    this.queue = this.queue.filter(function (d) { return d && !ackSet[d.driveId]; });
                    this._saveQueue();
                }
                const ackedRefuels = Array.isArray(res.data.ackedRefuels) ? res.data.ackedRefuels : [];
                if (ackedRefuels.length) {
                    const rAckSet = {};
                    ackedRefuels.forEach(function (id) { rAckSet[id] = 1; });
                    this.refuelQueue = this.refuelQueue.filter(function (r) { return r && !rAckSet[r.refuelId]; });
                    this._saveRefuelQueue();
                }
                this._saveState();
                return { ok: true, paired: true, weather: this.weather, acked: acked, ackedRefuels: ackedRefuels, route: routeName };
            }

            this.lastError = 'HTTP ' + res.status;
            this._saveState();
            return { ok: false, error: this.lastError };
        } catch (e) {
            this.lastError = formatNetError(e);
            this._saveState();
            this.log.warn('my_bmw sync failed: ' + this.lastError);
            return { ok: false, error: this.lastError };
        } finally {
            this.busy = false;
        }
    }
}

module.exports = { CloudClient, DEFAULT_ENDPOINT, scrubVin, writeAtomic, formatNetError };
