'use strict';
/**
 * faults.js - Strictly read-only ECU DTC scanner for My BMW (Node.js 8 compatible).
 *
 * Only sends UDS 0x19 02 <mask> (ReadDTCInformation) and 0x22 F1 50 (SGBD index).
 * NEVER sends 0x14 (clear), 0x2E (write), 0x31 (routine) or 0x10 (session).
 * Relies on kit/diag.js Sleep guard (kit/runtime/condition.js).
 */
const fs = require('fs');
const path = require('path');
const { Diag, parseDtcReply, statusInfo, hex } = require('./kit/diag');
const { ECU } = require('./kit/ecus');
const { t: translateUI, getLanguage, dict: i18nDict } = require('./kit/i18n');
const pack = require('./kit/pack');
const { writeAtomic } = require('./cloud');

const KNOWN = {
    '12:CDBA3B': 'FA-CAN message missing: fuel tank level / range (0x373)',
    '63:B7F8E5': 'Debug mode active (SSH open)',
    '63:B7F8F9': 'HU-H: Reset',
    '*:D16DEC': 'Message (driver assistance, comfort, safety) missing, receiver ACC/FRSF, transmitter DSC/SAS',
    '*:D16E01': 'Message (chassis, acceleration data) missing, receiver ACC/FRSF, transmitter DSC/VIP',
};

const FAMILY = {
    '23:D1C604': 'Assist sensors: Unexpected Ethernet communication/link',
    '61:03178A': 'Telematics: Mobile network connection limited',
};

const DEMO_SCAN = {
    at: 0,
    demo: true,
    ecuCount: 23,
    ecus: [
        { addr: 0x61, dtcs: [{ code: '03178A', status: 0x2F }, { code: '031786', status: 0x2F }] },
        { addr: 0x63, dtcs: [{ code: '031798', status: 0x24 }, { code: 'B7F87B', status: 0x2F }] },
        { addr: 0x5D, dtcs: [{ code: '800ABF', status: 0x28 }] },
    ],
};

function classifyStatus(rawStatus) {
    const st = typeof rawStatus === 'number' && isFinite(rawStatus) ? (rawStatus & 0xFF) : 0;
    const active = (st & 0x01) !== 0 || (st & 0x80) !== 0;
    const pending = !active && (st & 0x04) !== 0;
    const info = statusInfo(st);
    let state = 'history';
    if (st & 0x01) state = 'active';
    else if (st & 0x80) state = 'lamp';
    else if (pending) state = 'pending';
    else if (st & 0x08) state = 'stored';
    return {
        status: st,
        active: active,
        pending: pending,
        inMemory: !active,
        state: state,
        label: info && info.label ? info.label : '',
    };
}

function readJsonSafe(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

function asciiClean(s) {
    return String(s == null ? '' : s)
        .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
        .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue')
        .replace(/ß/g, 'ss')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/•/g, '·')
        .replace(/Ъ/g, 'ъ');
}

class FaultScanner {
    constructor(opts) {
        this.signals = opts.signals;
        this.dataDir = opts.dataDir;
        this.log = opts.log || { info: function () {}, warn: function () {}, error: function () {} };
        this.scanFile = path.join(this.dataDir, 'my_bmw_last_scan.json');
        this.idsFile = path.join(this.dataDir, 'my_bmw_ecu_ids.json');

        this.db = pack.open(path.join(__dirname, 'dtc_db'));
        this.i18nDb = pack.open(path.join(__dirname, 'diagnostic_i18n'));
        this.sgbd = this.db.json('sgbd_index.json') || {};
        this.unitNames = this.db.json('unit_names.json') || {};
        this.hasDb = Object.keys(this.sgbd).length > 0;
        this.ids = readJsonSafe(this.idsFile, {});
        this.lastScan = this.normalizeScan(readJsonSafe(this.scanFile, null));
        this.diag = null;
        this.diagInit = null;
        this.busy = false;
        this.replies = 0;
    }

    _variant(addr) {
        const idx = this.ids[hex(addr)];
        const v = idx ? this.sgbd[hex(addr) + ' ' + idx] : null;
        return v && /^[A-Za-z0-9_]+$/.test(v) ? v : null;
    }

    ecuName(addr) {
        const v = this._variant(addr);
        if (v && this.unitNames[v]) return asciiClean(this.unitNames[v]);
        return ECU[addr] || v || ('ECU 0x' + hex(addr));
    }

    _localizeName(raw) {
        if (!raw) return '';
        if (getLanguage() !== 'ru') return asciiClean(raw);
        const tr = this.i18nDb.get('ru.json', raw) || translateUI(raw);
        return asciiClean(tr || raw);
    }

    ecuNameLocalized(addr) {
        return this._localizeName(this.ecuName(addr));
    }

    describeEn(addr, rawCode) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/^0X/, '').padStart(6, '0');
        const key = hex(addr) + ':' + code;
        const own = KNOWN[key] || this.db.get('dtc_texts.json', key);
        if (own) return asciiClean(own);
        const v = this._variant(addr);
        const iv = (v && this.db.get('tables/variant/' + v.toLowerCase() + '.json', code)) ||
            this.db.get('tables/addr/' + hex(addr) + '.json', code);
        if (iv) return asciiClean(iv);
        const vt = v && this.db.get('texts/' + v + '.json', code);
        if (vt) return asciiClean(vt);
        const c = this.db.get('code_texts.json', code);
        const at = (c && typeof c === 'object' && c[hex(addr)]) || FAMILY[key];
        if (at) return asciiClean(at);
        const ct = KNOWN['*:' + code] || (typeof c === 'string' && c) || this.db.get('tables/codes.json', code);
        if (ct) return asciiClean(ct);
        return '';
    }

    describeRu(addr, rawCode) {
        const en = this.describeEn(addr, rawCode);
        if (!en) return '';
        const tr = this.i18nDb.get('ru.json', en) || (i18nDict && i18nDict[en]);
        return asciiClean(tr || en);
    }

    _getDiag() {
        const self = this;
        if (this.diagInit) return this.diagInit;
        this.diagInit = new Diag(this.signals, this.log).init().then(function (d) {
            self.diag = d;
            return d;
        }).catch(function (e) {
            self.log.warn('my_bmw diag init: ' + (e && e.message || e));
            return null;
        });
        return this.diagInit;
    }

    normalizeScan(scanObj) {
        if (!scanObj || typeof scanObj !== 'object' || !Array.isArray(scanObj.items)) return null;
        const self = this;
        const items = scanObj.items.map(function (it) {
            if (!it || typeof it !== 'object') return null;
            const addrHex = String(it.addr || '').trim().toUpperCase().replace(/^0X/, '');
            const addrNum = /^[0-9A-F]{1,4}$/.test(addrHex) ? parseInt(addrHex, 16) : NaN;
            const ecuEn = it.ecuEn ? asciiClean(it.ecuEn) : (isFinite(addrNum) ? self.ecuName(addrNum) : asciiClean(it.ecu || ''));
            const ecuLoc = isFinite(addrNum) ? self.ecuNameLocalized(addrNum) : self._localizeName(ecuEn);
            const code = String(it.code || '').trim().toUpperCase();
            if (!code) return null;
            const cls = typeof it.status === 'number' && isFinite(it.status)
                ? classifyStatus(it.status)
                : {
                    status: 0,
                    active: !!it.active,
                    pending: !it.active && !!it.pending,
                    inMemory: !it.active,
                    state: it.active ? 'active' : (it.pending ? 'pending' : 'stored'),
                };
            return {
                addr: addrHex || (isFinite(addrNum) ? hex(addrNum) : ''),
                ecu: ecuLoc || ecuEn,
                ecuEn: ecuEn,
                code: code,
                status: cls.status,
                state: cls.state,
                active: cls.active,
                pending: cls.pending,
                textEn: it.textEn ? asciiClean(it.textEn) : (isFinite(addrNum) ? self.describeEn(addrNum, code) : ''),
                textRu: it.textRu ? asciiClean(it.textRu) : (isFinite(addrNum) ? self.describeRu(addrNum, code) : ''),
            };
        }).filter(Boolean);
        items.sort(function (a, b) {
            return (b.active ? 1 : 0) - (a.active ? 1 : 0) ||
                (b.pending ? 1 : 0) - (a.pending ? 1 : 0) ||
                a.addr.localeCompare(b.addr) ||
                a.code.localeCompare(b.code);
        });
        let activeCount = 0;
        items.forEach(function (it) { if (it.active) activeCount++; });
        const memoryCount = items.length - activeCount;
        return {
            scannedAt: typeof scanObj.scannedAt === 'number' && isFinite(scanObj.scannedAt) ? scanObj.scannedAt : Date.now(),
            demo: !!scanObj.demo,
            ecuCount: typeof scanObj.ecuCount === 'number' && isFinite(scanObj.ecuCount) ? scanObj.ecuCount : 0,
            totalCount: items.length,
            activeCount: activeCount,
            memoryCount: memoryCount,
            items: items,
        };
    }

    _flatten(scanObj) {
        const self = this;
        const items = [];
        const ecus = scanObj && Array.isArray(scanObj.ecus) ? scanObj.ecus : [];
        ecus.forEach(function (e) {
            const addr = e.addr;
            const ecuEn = self.ecuName(addr);
            const ecuLabel = self.ecuNameLocalized(addr);
            const dtcs = Array.isArray(e.dtcs) ? e.dtcs : [];
            dtcs.forEach(function (d) {
                const cls = classifyStatus(d.status);
                const code = String(d.code || '').toUpperCase();
                items.push({
                    addr: hex(addr),
                    ecu: ecuLabel,
                    ecuEn: ecuEn,
                    code: code,
                    status: cls.status,
                    state: cls.state,
                    active: cls.active,
                    pending: cls.pending,
                    textEn: self.describeEn(addr, code),
                    textRu: self.describeRu(addr, code),
                });
            });
        });
        items.sort(function (a, b) {
            return (b.active ? 1 : 0) - (a.active ? 1 : 0) ||
                (b.pending ? 1 : 0) - (a.pending ? 1 : 0) ||
                a.addr.localeCompare(b.addr) ||
                a.code.localeCompare(b.code);
        });
        let activeCount = 0;
        items.forEach(function (it) { if (it.active) activeCount++; });
        const memoryCount = items.length - activeCount;
        return {
            scannedAt: scanObj && scanObj.at ? scanObj.at : Date.now(),
            demo: !!(scanObj && scanObj.demo),
            ecuCount: scanObj && typeof scanObj.ecuCount === 'number' ? scanObj.ecuCount : ecus.length,
            totalCount: items.length,
            activeCount: activeCount,
            memoryCount: memoryCount,
            items: items,
        };
    }

    snapshot() {
        return this.lastScan || null;
    }

    async scan(opts) {
        if (this.busy) return this.lastScan;
        const o = opts || {};
        const useDemoSetting = o.demo || 'auto';
        const onProgress = typeof o.onProgress === 'function' ? o.onProgress : function () {};
        this.busy = true;
        this.replies = 0;
        try {
            const diag = await this._getDiag();
            const isDemo = useDemoSetting === 'on' || (useDemoSetting === 'auto' && !(diag && diag.available));
            if (isDemo) {
                this.replies = DEMO_SCAN.ecuCount;
                onProgress(this.replies);
                const copy = JSON.parse(JSON.stringify(DEMO_SCAN));
                copy.at = Date.now();
                this.lastScan = this._flatten(copy);
                return this.lastScan;
            }
            if (!diag || !diag.available) {
                return this.lastScan;
            }
            const self = this;
            const res = await diag.functional(0x19, [0x02, 0x0C], {
                onReply: function (ecu, count) {
                    self.replies = Math.max(self.replies, count);
                    onProgress(self.replies);
                },
            });
            const ecus = [];
            const addrs = [];
            res.forEach(function (uds, addr) {
                const p = parseDtcReply(uds, [0x02, 0x0C]);
                ecus.push({ addr: addr, dtcs: p.dtcs || [] });
                addrs.push(addr);
            });

            // Identify SGBD index once per responding ECU (read-only 0x22 F1 50)
            if (this.hasDb) {
                let idDirty = false;
                for (let i = 0; i < addrs.length; i++) {
                    const a = addrs[i];
                    if (this.ids[hex(a)] !== undefined) continue;
                    try {
                        const r = await diag.physical(a, 0x22, [0xF1, 0x50], 2000, function (u) {
                            return (u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x50) || (u[0] === 0x7F && u[1] === 0x22);
                        });
                        if (r) {
                            this.ids[hex(a)] = r[0] === 0x62 && r.length >= 6
                                ? hex(((r[3] << 16) | (r[4] << 8) | r[5]) >>> 0, 6)
                                : '';
                            idDirty = true;
                        }
                    } catch (e) {
                        this.log.warn('my_bmw identify ' + hex(a) + ': ' + (e && e.message || e));
                    }
                }
                if (idDirty) {
                    try { writeAtomic(this.idsFile, JSON.stringify(this.ids)); } catch (e) {}
                }
            }

            const result = this._flatten({
                at: Date.now(),
                demo: false,
                ecuCount: ecus.length,
                ecus: ecus,
            });
            this.lastScan = result;
            try {
                writeAtomic(this.scanFile, JSON.stringify(result));
            } catch (e) {
                this.log.warn('my_bmw scan save: ' + (e && e.message || e));
            }
            return result;
        } finally {
            this.busy = false;
        }
    }
}

module.exports = { FaultScanner, asciiClean, classifyStatus };
