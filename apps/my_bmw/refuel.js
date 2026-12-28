'use strict';
/**
 * refuel.js - DriveLog entry mapper & passive refuel detector for My BMW (Node.js 8 compatible).
 *
 * Strictly passive: consumes broadcast fuelL, speed, odo, and DriveLog summaries only.
 * Zero UDS / diagnostic bus traffic. Writes state to disk only when a refuel settles or
 * when the vehicle parks (vehicleState <= 3), protecting head-unit eMMC.
 */
const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./cloud');

const REFUEL_MIN_L = 5;
const SETTLE_MS = 30000;
const DRIVE_MIN_MS = 20000;
const DRIVE_MIN_KM = 0.1;
const DRIVE_OFF_MS = 30000;
const MAX_PARK_DELTA_KM = 20;

function isNum(v) {
    return typeof v === 'number' && isFinite(v);
}

function readJsonSafe(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

/**
 * Maps a kit/runtime/drivelog.js entry into the cloud/PWA drive schema.
 * DriveLog shape: { at, ms, live, s: { km, moving, vAvg, vMax }, ch: { oil: { max }, coolant: { max } } }
 */
function mapDriveEntry(d, currentOdo) {
    if (!d || !isNum(d.at)) return null;
    const durMs = isNum(d.ms) && d.ms >= 0 ? d.ms : 0;
    const s = d.s && typeof d.s === 'object' ? d.s : null;
    const ch = d.ch && typeof d.ch === 'object' ? d.ch : null;
    const km = s && isNum(s.km) ? Math.round(s.km * 10) / 10 : null;
    const secs = durMs > 0
        ? Math.round(durMs / 1000)
        : (s && isNum(s.moving) ? Math.round(s.moving) : null);
    const vAvg = s && isNum(s.vAvg) ? Math.round(s.vAvg) : null;
    const vMax = s && isNum(s.vMax) ? Math.round(s.vMax) : null;
    const oilMax = ch && ch.oil && isNum(ch.oil.max) ? Math.round(ch.oil.max) : null;
    const coolMax = ch && ch.coolant && isNum(ch.coolant.max) ? Math.round(ch.coolant.max) : null;
    const odoVal = isNum(d.odo) && d.odo > 0
        ? Math.round(d.odo)
        : (isNum(currentOdo) && currentOdo > 0 ? Math.round(currentOdo) : null);
    return {
        driveId: 'drv_' + Math.round(d.at),
        start: Math.round(d.at),
        end: Math.round(d.at + durMs),
        km: km,
        secs: secs,
        vAvg: vAvg,
        vMax: vMax,
        oilMax: oilMax,
        coolMax: coolMax,
        odo: odoVal,
    };
}

/**
 * Returns mapped DriveLog entries that are finished and worth uploading.
 * Checks newest-first DriveLog list; ignores trivial blip runs (<20 s and <0.1 km).
 */
function collectReadyDrives(drivesObj, vehicleState, nowMs, currentOdo) {
    if (!drivesObj || typeof drivesObj.drives !== 'function') return [];
    const list = drivesObj.drives();
    if (!Array.isArray(list) || !list.length) return [];
    const now = isNum(nowMs) ? nowMs : Date.now();
    const isStopped = !drivesObj.running && isNum(drivesObj.stoppedAt) && drivesObj.stoppedAt > 0;
    const stoppedLongEnough = isStopped && (
        (now - drivesObj.stoppedAt) >= DRIVE_OFF_MS ||
        (isNum(vehicleState) && vehicleState <= 5)
    );
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const d = list[i];
        if (!d || !isNum(d.at)) continue;
        const durMs = isNum(d.ms) && d.ms >= 0 ? d.ms : 0;
        const km = d.s && isNum(d.s.km) ? d.s.km : null;
        if (durMs < DRIVE_MIN_MS && (km === null || km < DRIVE_MIN_KM)) continue;
        if (d.live && !stoppedLongEnough) continue;
        const mapped = mapDriveEntry(d, currentOdo);
        if (mapped) out.push(mapped);
    }
    return out;
}

class RefuelTracker {
    constructor(opts) {
        const o = opts || {};
        this.dataDir = o.dataDir || '';
        this.log = o.log || { info: function () {}, warn: function () {} };
        this.file = this.dataDir ? path.join(this.dataDir, 'my_bmw_refuel_state.json') : '';
        this.minL = isNum(o.minL) ? o.minL : REFUEL_MIN_L;
        this.settleMs = isNum(o.settleMs) ? o.settleMs : SETTLE_MS;

        const saved = this.file ? readJsonSafe(this.file, {}) : {};
        this.lastFuelL = saved && isNum(saved.lastFuelL) && saved.lastFuelL > 0 && saved.lastFuelL < 150 ? saved.lastFuelL : null;
        this.lastOdo = saved && isNum(saved.lastOdo) && saved.lastOdo > 0 ? Math.round(saved.lastOdo) : null;
        this.lastAt = saved && isNum(saved.lastAt) ? saved.lastAt : 0;
        this.dirty = false;

        this.stand = null;      // { min, up } while speed < 2 km/h
        this.crossCand = null;  // { baseL, baseOdo, firstAt } across park/ignition cycles
    }

    _save() {
        if (!this.file || !this.dirty) return;
        this.dirty = false;
        try {
            writeAtomic(this.file, JSON.stringify({
                lastFuelL: this.lastFuelL,
                lastOdo: this.lastOdo,
                lastAt: this.lastAt,
            }));
        } catch (e) {
            this.log.warn('my_bmw refuel state save: ' + (e && e.message || e));
        }
    }

    onPark() {
        this._save();
    }

    feed(sample, nowMs) {
        if (!sample || typeof sample !== 'object') return null;
        const fuelL = sample.fuelL;
        if (!isNum(fuelL) || fuelL <= 0 || fuelL >= 150) return null;
        const speed = sample.speed;
        const odo = isNum(sample.odo) && sample.odo > 0 ? Math.round(sample.odo) : null;
        const now = isNum(nowMs) ? nowMs : Date.now();
        const standing = !isNum(speed) || speed < 2;

        // 1. Cross-ignition / parked refuel detection (compared against last saved fuel level)
        if (this.lastFuelL !== null) {
            const odoOk = odo === null || this.lastOdo === null ||
                (odo >= this.lastOdo && (odo - this.lastOdo) <= MAX_PARK_DELTA_KM);
            if (odoOk && (fuelL - this.lastFuelL) >= this.minL) {
                if (!this.crossCand) {
                    this.crossCand = { baseL: this.lastFuelL, baseOdo: this.lastOdo, firstAt: now };
                } else if ((now - this.crossCand.firstAt) >= this.settleMs) {
                    const ev = {
                        refuelId: 'ref_' + Math.round(now),
                        at: Math.round(now),
                        odo: odo !== null ? odo : this.crossCand.baseOdo,
                        beforeL: Math.round(this.crossCand.baseL),
                        afterL: Math.round(fuelL),
                        addedL: Math.round(fuelL - this.crossCand.baseL),
                    };
                    this.lastFuelL = fuelL;
                    if (odo !== null) this.lastOdo = odo;
                    this.lastAt = now;
                    this.crossCand = null;
                    this.stand = standing ? { min: fuelL, up: null } : null;
                    this.dirty = true;
                    this._save();
                    return ev;
                }
                return null;
            }
            this.crossCand = null;
        }

        // 2. Standing ignition-on refuel detection (matches apps/service/garage.js logic)
        if (standing) {
            if (!this.stand) {
                this.stand = { min: fuelL, up: null };
            } else {
                if (fuelL < this.stand.min) {
                    this.stand.min = fuelL;
                    this.stand.up = null;
                } else if ((fuelL - this.stand.min) >= this.minL) {
                    if (!this.stand.up) {
                        this.stand.up = now;
                    } else if ((now - this.stand.up) >= this.settleMs) {
                        const baseL = this.stand.min;
                        const ev2 = {
                            refuelId: 'ref_' + Math.round(now),
                            at: Math.round(now),
                            odo: odo !== null ? odo : this.lastOdo,
                            beforeL: Math.round(baseL),
                            afterL: Math.round(fuelL),
                            addedL: Math.round(fuelL - baseL),
                        };
                        this.lastFuelL = fuelL;
                        if (odo !== null) this.lastOdo = odo;
                        this.lastAt = now;
                        this.stand = { min: fuelL, up: null };
                        this.dirty = true;
                        this._save();
                        return ev2;
                    }
                } else {
                    this.stand.up = null;
                }
            }
            // Seed baseline on first ever reading
            if (this.lastFuelL === null) {
                this.lastFuelL = fuelL;
                if (odo !== null) this.lastOdo = odo;
                this.lastAt = now;
                this.dirty = true;
            }
            return null;
        }

        // Driving: update baseline in memory (persisted when parked)
        if (speed >= 5) {
            this.stand = null;
            this.crossCand = null;
            if (this.lastFuelL !== fuelL || (odo !== null && this.lastOdo !== odo)) {
                this.lastFuelL = fuelL;
                if (odo !== null) this.lastOdo = odo;
                this.lastAt = now;
                this.dirty = true;
            }
        }
        return null;
    }
}

module.exports = {
    RefuelTracker,
    mapDriveEntry,
    collectReadyDrives,
    REFUEL_MIN_L,
    SETTLE_MS,
};
