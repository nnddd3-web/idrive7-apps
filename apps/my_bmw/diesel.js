'use strict';
/**
 * diesel.js - Read-only UDS 0x22 diagnostics for BMW G20 320d xDrive (Node.js 8 compatible).
 *
 * Strictly read-only via kit/runtime/readonly-diag.js (UDS 0x22 ReadDataByIdentifier only).
 * Respects VehicleCondition sleep guard and pauses immediately when FaultScanner is busy.
 *
 * ECUs & verified SGBD byte layouts:
 *   - 0x12 DDE8 (D83BX7C0): DPF, B47 fuel/air/oil, 12V IBS battery, NOx / NH3
 *   - 0x18 EGS  (GSZFBCE):  ZF 8HP ATF temp (BE u8) + clutch A-E fill adaptations (LE s16/u16)
 *   - 0x19 LMV  (LMV_G11):  xDrive transfer case calibration angle, torque, plate temp, work
 *   - 0x0B SCR  (SCR03/04): AdBlue tank level, volume, range (2B SCR03 / 4B SCR04), temp (auto-hide if absent)
 */
const fs = require('fs');
const path = require('path');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { writeAtomic } = require('./cloud');

const ECU_DDE = 0x12;
const ECU_EGS = 0x18;
const ECU_LMV = 0x19;
const ECU_SCR = 0x0B;
const PACKS = ['A', 'B', 'C', 'D', 'E'];

const FG_POLL_MS = 2200;
const BG_DPF_POLL_MS = 25000;
const SLOW_POLL_MS = 15000;
const SAVE_THROTTLE_MS = 15000;
const READ_TIMEOUT_MS = 1500;
const DPF_SOOT_MAX_G = 38;
const DPF_SOOT_SOON_G = 30;
const SCHEMA_VER = 2;

const DEMO_DIESEL = {
    schemaVer: SCHEMA_VER,
    demo: true,
    cached: false,
    updatedAt: 0,
    dpf: {
        sootG: 14.6,
        sootSimG: 15.1,
        sootDiffG: 13.8,
        ashG: 18.4,
        cbsKm: 154000,
        regenReq: 0,
        regenLock: 0,
        pid8b: 0,
        regenTriggerPct: 38,
        regenActive: false,
        regenState: 'idle',
        sinceKm: 310,
        sinceHours: 8.4,
        avgIntervalKm: 540,
        regenCount: 176,
        diffHpa: 14,
        backHpa: 38,
        egtCatC: 310,
        egtDpfC: 295,
    },
    b47: {
        injMg: [-0.24, 0.31, -0.12, 0.06],
        railActBar: 345,
        railTgtBar: 345,
        ambientHpa: 1012,
        chargeActBar: 1.19,
        chargeTgtBar: 1.21,
        boostActBar: 0.18,
        boostTgtBar: 0.20,
        swirlActPct: 42,
        swirlTgtPct: 42,
        egrActPct: 18,
        oilPressBar: 2.4,
    },
    ibs: {
        voltageV: 14.38,
        currentA: -6.4,
        tempC: 18,
        valid: 1,
        socPct: 79,
        sohPct: 82,
        capActAh: 74,
        capNomAh: 90,
        crankLastV: 10.4,
        crankLastKm: 84200,
        crankLastTempC: 16,
        crankWorstV: 9.8,
        crankWorstKm: 79150,
        crankWorstTempC: -11,
        sleepMa: 14,
        violation: 0,
    },
    zf8hp: {
        atfTempC: 78,
        packs: [
            { pack: 'A', fillPressMbar: -45, fillTimeMs: -6, pressCount: 148, timeCount: 140 },
            { pack: 'B', fillPressMbar: 32, fillTimeMs: 8, pressCount: 162, timeCount: 158 },
            { pack: 'C', fillPressMbar: -18, fillTimeMs: -4, pressCount: 139, timeCount: 131 },
            { pack: 'D', fillPressMbar: 74, fillTimeMs: 11, pressCount: 155, timeCount: 149 },
            { pack: 'E', fillPressMbar: -12, fillTimeMs: 3, pressCount: 171, timeCount: 166 },
        ],
    },
    xdrive: {
        calStatusRaw: 1,
        calOk: true,
        eolAngleDeg: 17.2,
        curAngleDeg: 18.6,
        wearDeltaDeg: 1.4,
        calCount: 28,
        actTorqueNm: 140,
        tgtTorqueNm: 140,
        tempC: 61,
        clutchWorkKwh: 14.2,
        oilWorkKwh: 18.5,
    },
    scr: {
        present: false,
        probed: true,
        levelPct: null,
        volumeL: null,
        rangeKm: null,
        tankTempC: null,
        noxUpPpm: null,
        noxDownPpm: null,
        nh3G: null,
        egtScrC: null,
    },
};

function isFiniteNum(v) {
    return typeof v === 'number' && isFinite(v);
}

function roundTo(v, decimals) {
    if (!isFiniteNum(v)) return null;
    const p = Math.pow(10, decimals);
    return Math.round(v * p) / p;
}

function inRange(v, min, max, decimals) {
    if (!isFiniteNum(v) || v < min || v > max) return null;
    return decimals !== undefined ? roundTo(v, decimals) : v;
}

function cloneDeep(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function createEmptyState() {
    const packs = [];
    for (let i = 0; i < PACKS.length; i++) {
        packs.push({ pack: PACKS[i], fillPressMbar: null, fillTimeMs: null, pressCount: null, timeCount: null });
    }
    return {
        schemaVer: SCHEMA_VER,
        demo: false,
        cached: false,
        updatedAt: 0,
        dpf: {
            sootG: null,
            sootSimG: null,
            sootDiffG: null,
            ashG: null,
            cbsKm: null,
            regenReq: null,
            regenLock: null,
            pid8b: null,
            regenTriggerPct: null,
            regenActive: false,
            regenState: 'idle',
            sinceKm: null,
            sinceHours: null,
            avgIntervalKm: null,
            regenCount: null,
            diffHpa: null,
            backHpa: null,
            egtCatC: null,
            egtDpfC: null,
        },
        b47: {
            injMg: [null, null, null, null],
            railActBar: null,
            railTgtBar: null,
            ambientHpa: null,
            chargeActBar: null,
            chargeTgtBar: null,
            boostActBar: null,
            boostTgtBar: null,
            swirlActPct: null,
            swirlTgtPct: null,
            egrActPct: null,
            oilPressBar: null,
        },
        ibs: {
            voltageV: null,
            currentA: null,
            tempC: null,
            valid: null,
            socPct: null,
            sohPct: null,
            capActAh: null,
            capNomAh: null,
            crankLastV: null,
            crankLastKm: null,
            crankLastTempC: null,
            crankWorstV: null,
            crankWorstKm: null,
            crankWorstTempC: null,
            sleepMa: null,
            violation: null,
        },
        zf8hp: {
            atfTempC: null,
            packs: packs,
        },
        xdrive: {
            calStatusRaw: null,
            calOk: null,
            eolAngleDeg: null,
            curAngleDeg: null,
            wearDeltaDeg: null,
            calCount: null,
            actTorqueNm: null,
            tgtTorqueNm: null,
            tempC: null,
            clutchWorkKwh: null,
            oilWorkKwh: null,
        },
        scr: {
            present: false,
            probed: false,
            levelPct: null,
            volumeL: null,
            rangeKm: null,
            tankTempC: null,
            noxUpPpm: null,
            noxDownPpm: null,
            nh3G: null,
            egtScrC: null,
        },
    };
}

function extractDidPayload(did, uds) {
    if (!uds) return null;
    const b = Buffer.isBuffer(uds) ? uds : Buffer.from(uds);
    if (b.length < 3 || b[0] !== 0x62) return null;
    if (b[1] !== ((did >> 8) & 0xFF) || b[2] !== (did & 0xFF)) return null;
    return b.slice(3);
}

function deriveRegenState(dpf) {
    if (!dpf) return { regenActive: false, regenState: 'idle' };
    const pid8b = dpf.pid8b;
    const egtDpf = dpf.egtDpfC;
    const egtCat = dpf.egtCatC;
    const regenReq = dpf.regenReq;
    const regenLock = dpf.regenLock;
    const sootG = dpf.sootG;

    const active = (pid8b !== null && (pid8b & 0x01) !== 0 && egtDpf !== null && egtDpf >= 380) ||
        (egtDpf !== null && egtDpf >= 520) ||
        (egtCat !== null && egtCat >= 540 && regenReq !== null && regenReq > 0);
    if (active) return { regenActive: true, regenState: 'active' };
    if (regenLock !== null && regenLock > 0) return { regenActive: false, regenState: 'blocked' };
    if ((regenReq !== null && regenReq > 0) ||
        (isFiniteNum(dpf.regenTriggerPct) && dpf.regenTriggerPct >= 80) ||
        (sootG !== null && sootG >= DPF_SOOT_SOON_G)) {
        return { regenActive: false, regenState: 'requested' };
    }
    return { regenActive: false, regenState: 'idle' };
}

function decodeDpfDid(did, uds, ambientHpa) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    let raw;
    if (did === 0x5371) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const pct = (raw - 32767) * (100.0 / 255.0);
        if (pct < -5) return null;
        return { regenTriggerPct: inRange(Math.max(0, pct), 0, 200, 0) };
    }
    if (did === 0x44BE) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { sootG: inRange(raw * 0.01525902, 0, 120, 1) };
    }
    if (did === 0x44C1) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { sootSimG: inRange(raw * 0.01, 0, 120, 1) };
    }
    if (did === 0x44AC) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { sootDiffG: inRange(raw * 0.1, 0, 120, 1) };
    }
    if (did === 0x44BD) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { ashG: inRange(raw * 0.01525902, 0, 150, 1) };
    }
    if (did === 0x4C78) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { cbsKm: inRange(raw * 10.0, 0, 500000, 0) };
    }
    if (did === 0x44BB) {
        if (p.length < 1) return null;
        raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { regenReq: inRange(raw, 0, 250, 0) };
    }
    if (did === 0x44C2) {
        if (p.length < 1) return null;
        raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { regenLock: inRange(raw, 0, 250, 0) };
    }
    if (did === 0x5372) {
        if (p.length < 1) return null;
        raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { pid8b: inRange(raw, 0, 254, 0) };
    }
    if (did === 0x44BF) {
        if (p.length < 4) return null;
        raw = p.readUInt32BE(0);
        if (raw === 0xFFFFFFFF) return null;
        return { sinceKm: inRange(raw / 1000.0, 0, 50000, 0) };
    }
    if (did === 0x44B7) {
        if (p.length < 4) return null;
        raw = p.readUInt32BE(0);
        if (raw === 0xFFFFFFFF) return null;
        return { sinceHours: inRange(raw / 3600.0, 0, 5000, 1) };
    }
    if (did === 0x5370) {
        if (p.length < 4) return null;
        raw = p.readUInt32BE(0);
        if (raw === 0xFFFFFFFF) return null;
        return { avgIntervalKm: inRange(raw, 0, 50000, 0) };
    }
    if (did === 0x44B8) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { regenCount: inRange(raw, 0, 60000, 0) };
    }
    if (did === 0x44F8 || did === 0x44ED) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { diffHpa: inRange(raw * 0.04577707 - 1000.0, -50, 1200, 0) };
    }
    if (did === 0x44C4) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        if (raw >= 600) {
            const amb = (isFiniteNum(ambientHpa) && ambientHpa >= 500 && ambientHpa <= 1150) ? ambientHpa : 1013;
            return { backHpa: inRange(raw - amb, -30, 1500, 0) };
        }
        return { backHpa: inRange(raw, 0, 1500, 0) };
    }
    if (did === 0x4347) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw === 0xFFFF) return null;
        return { egtCatC: inRange(raw * 0.1 - 3276.7, -40, 1050, 0) };
    }
    if (did === 0x4465) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { egtCatC: inRange(raw * 0.03128099 - 50.0, -40, 1050, 0) };
    }
    if (did === 0x434A) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw === 0xFFFF) return null;
        return { egtDpfC: inRange(raw * 0.1 - 3276.7, -40, 1050, 0) };
    }
    return null;
}

function decodeB47Did(did, uds) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    let raw;
    if (did >= 0x5591 && did <= 0x5594) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw === 0xFFFF) return null;
        return { cylIndex: did - 0x5591, injMg: inRange(raw * 0.01 - 327.67, -12.0, 12.0, 2) };
    }
    if (did === 0x4748) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { railActBar: inRange(raw * 0.04577707, 0, 2800, 0) };
    }
    if (did === 0x4715) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { railTgtBar: inRange(raw * 0.04577707, 0, 2800, 0) };
    }
    if (did === 0x4CF0) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { ambientHpa: inRange(raw * 0.03051804, 500, 1150, 0) };
    }
    if (did === 0x4841) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { chargeActHpa: inRange(raw * 0.15259022, 400, 4500, 0) };
    }
    if (did === 0x42C8) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { chargeTgtHpa: inRange(raw * 0.09155413, 400, 4500, 0) };
    }
    if (did === 0x4DA1) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { swirlActPct: inRange(raw * 0.01220703 - 399.98779297, -15, 115, 0) };
    }
    if (did === 0x48C6) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { swirlTgtPct: inRange(raw * 0.01220703 - 399.98779297, -15, 115, 0) };
    }
    if (did === 0x4D8C) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { egrActPct: inRange(raw * 0.01220703 - 399.98779297, -15, 115, 0) };
    }
    if (did === 0x42B9) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { oilPressBar: inRange(raw / 1000.0, 0, 12.0, 2) };
    }
    return null;
}

function decodeIbsDid(did, uds) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    if (did === 0x40C6) {
        if (p.length < 6) return null;
        const vRaw = p.readUInt16BE(0);
        const voltageV = vRaw === 0xFFFF ? null : inRange(vRaw * 0.001, 5, 18, 2);
        const currentA = inRange(p.readInt16BE(2) * 0.05, -500, 500, 1);
        const tempC = inRange(p.readInt8(4), -45, 100, 0);
        const valid = p.readUInt8(5);
        return { voltageV: voltageV, currentA: currentA, tempC: tempC, valid: valid };
    }
    if (did === 0x40AD) {
        if (p.length < 1) return null;
        return { socPct: inRange(p.readInt8(0), 0, 100, 0) };
    }
    if (did === 0x40B5) {
        if (p.length < 2) return null;
        let soh = null;
        if (p.length >= 20) {
            const b19 = p.readInt8(19);
            const q20 = p.length >= 21 ? p.readInt8(20) : 100;
            if (!(b19 === 100 && q20 <= 0)) {
                soh = inRange(b19, 1, 100, 0);
            }
        }
        if (soh === null && p.length >= 2) {
            const raw0 = p.readInt16BE(0);
            // 0x7FFF (32767) is Bosch SNA/uninitialized sentinel; previously rounded to 100%
            if (raw0 > 0 && raw0 < 0x7FF8) {
                soh = inRange(Math.round(raw0 * 0.00305176), 1, 100, 0);
            }
        }
        return { sohPct: soh };
    }
    if (did === 0x59AA) {
        if (p.length < 1) return null;
        const raw = p.readInt8(0);
        if (raw === 0x7F || raw <= 0) return { sohPct: null };
        return { sohPct: inRange(raw, 1, 100, 0) };
    }
    if (did === 0x40AC) {
        if (p.length < 1) return null;
        const raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { capActAh: inRange(raw, 10, 200, 0) };
    }
    if (did === 0x40A9) {
        if (p.length < 1) return null;
        const raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { capNomAh: inRange(raw, 10, 200, 0) };
    }
    if (did === 0x40C4) {
        if (p.length < 5) return null;
        const lastRaw = p.readUInt8(0);
        const lastKmRaw = p.readUInt16BE(1);
        const lastTempRaw = p.readInt8(3);
        const worstRaw = p.readUInt8(4);
        const worstKmRaw = p.length >= 7 ? p.readUInt16BE(5) : 0xFFFF;
        const worstTempRaw = p.length >= 8 ? p.readInt8(7) : 0x7F;
        return {
            crankLastV: (lastRaw === 0 || lastRaw === 0xFF) ? null : inRange(lastRaw * 0.1, 3.0, 15.0, 1),
            crankLastKm: (lastKmRaw === 0 || lastKmRaw === 0xFFFF) ? null : inRange(lastKmRaw * 10, 0, 2000000, 0),
            crankLastTempC: (lastTempRaw === 0x7F || lastTempRaw === -128) ? null : inRange(lastTempRaw, -45, 100, 0),
            crankWorstV: (worstRaw === 0 || worstRaw === 0xFF) ? null : inRange(worstRaw * 0.1, 3.0, 15.0, 1),
            crankWorstKm: (worstKmRaw === 0 || worstKmRaw === 0xFFFF) ? null : inRange(worstKmRaw * 10, 0, 2000000, 0),
            crankWorstTempC: (worstTempRaw === 0x7F || worstTempRaw === -128) ? null : inRange(worstTempRaw, -45, 100, 0),
        };
    }
    if (did === 0x40AE) {
        if (p.length < 1) return null;
        const raw = p.readUInt8(0);
        const out = { sleepMa: raw === 0xFF ? null : inRange(raw, 0, 250, 0) };
        if (p.length >= 7) {
            out.violation = p.readUInt8(6);
        }
        return out;
    }
    return null;
}

function decodeZf8hpDid(did, uds) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    if (did === 0x6000) {
        if (p.length !== 1) return null;
        const raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { atfTempC: inRange(raw - 40, -40, 180, 0) };
    }
    if (did === 0x413A || did === 0x4140 || did === 0x4131 || did === 0x4130) {
        if (p.length !== 10) return null;
        const vals = [];
        for (let i = 0; i < 5; i++) {
            if (did === 0x413A) {
                vals.push(inRange(p.readInt16LE(i * 2), -1500, 1500, 0));
            } else if (did === 0x4140) {
                vals.push(inRange(p.readInt16LE(i * 2), -500, 500, 0));
            } else {
                vals.push(inRange(p.readUInt16LE(i * 2), 0, 65535, 0));
            }
        }
        if (did === 0x413A) return { fillPressMbar: vals };
        if (did === 0x4140) return { fillTimeMs: vals };
        if (did === 0x4131) return { pressCount: vals };
        return { timeCount: vals };
    }
    return null;
}

function decodeXdriveDid(did, uds) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    if (did === 0xDFE8) {
        if (p.length < 6) return null;
        const calStatusRaw = p.readUInt16BE(0);
        const eolAngleDeg = inRange(p.readInt16BE(2) * 0.015625, -90, 90, 2);
        const curAngleDeg = inRange(p.readInt16BE(4) * 0.015625, -90, 90, 2);
        const out = {
            calStatusRaw: calStatusRaw,
            calOk: calStatusRaw <= 10 ? calStatusRaw === 1 : null,
            eolAngleDeg: eolAngleDeg,
            curAngleDeg: curAngleDeg,
            wearDeltaDeg: (curAngleDeg !== null && eolAngleDeg !== null) ? roundTo(curAngleDeg - eolAngleDeg, 2) : null,
        };
        if (p.length >= 14) {
            out.calCount = p.readUInt32BE(10);
        }
        return out;
    }
    if (did === 0xDB32) {
        if (p.length < 6) return null;
        return {
            actTorqueNm: inRange(p.readInt16BE(0) * 0.25, -500, 2500, 0),
            tgtTorqueNm: inRange(p.readInt16BE(4) * 0.25, -500, 2500, 0),
        };
    }
    if (did === 0x4004) {
        if (p.length < 16) return null;
        return {
            tempC: inRange(p.readInt32BE(0) * 2.38418579e-7, -45, 220, 0),
            clutchWorkKwh: inRange(p.readUInt32BE(10) * 0.01, 0, 100000, 1),
            oilWorkKwh: inRange(p.readUInt16BE(14) * 0.5, 0, 32000, 1),
        };
    }
    return null;
}

function decodeScrDid(did, uds) {
    const p = extractDidPayload(did, uds);
    if (!p) return null;
    let raw;
    if (did === 0xD2EE) {
        if (p.length < 1) return null;
        raw = p.readUInt8(0);
        if (raw === 0xFF) return null;
        return { levelPct: inRange(raw * 0.39215686, 0, 100, 0) };
    }
    if (did === 0xD4D0) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { volumeL: inRange(raw * 0.0009765625, 0, 40, 1) };
    }
    if (did === 0xD2E9) {
        if (p.length === 2) {
            raw = p.readUInt16BE(0);
            if (raw === 0xFFFF) return null;
            return { rangeKm: inRange(raw, 0, 50000, 0) };
        }
        if (p.length === 4) {
            raw = p.readUInt32BE(0);
            if (raw === 0xFFFFFFFF) return null;
            return { rangeKm: inRange(raw * 0.1, 0, 50000, 0) };
        }
        return null;
    }
    if (did === 0xD2E8) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { tankTempC: inRange(raw * 0.0625 - 273.15, -45, 100, 0) };
    }
    if (did === 0x4F3C) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw - 32767.0;
        if (v < -5 || v > 2500) return null;
        return { noxUpPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x532B) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw * 0.03204395 - 100.0;
        if (v < -5 || v > 2500) return null;
        return { noxUpPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x450A) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw * 0.03204395 - 100.0;
        if (v < -5 || v > 2500) return null;
        return { noxUpPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x4472) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw * 0.02594034 - 50.0;
        if (v < -5 || v > 2500) return null;
        return { noxUpPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x4508) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw * 0.03204395 - 100.0;
        if (v < -5 || v > 2500) return null;
        return { noxDownPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x4471) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw * 0.02594034 - 50.0;
        if (v < -5 || v > 2500) return null;
        return { noxDownPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x4F38) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw >= 0xFFFE) return null;
        const v = raw - 32767.0;
        if (v < -5 || v > 2500) return null;
        return { noxDownPpm: inRange(Math.max(0, v), 0, 2500, 0) };
    }
    if (did === 0x532D) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0xFFFF) return null;
        return { nh3G: inRange(raw * 0.001, 0, 20, 2) };
    }
    if (did === 0x434D) {
        if (p.length < 2) return null;
        raw = p.readUInt16BE(0);
        if (raw === 0x0000 || raw === 0xFFFF) return null;
        return { egtScrC: inRange(raw * 0.1 - 3276.7, -40, 1000, 0) };
    }
    return null;
}

class DieselDiag {
    constructor(opts) {
        const o = opts || {};
        this.signals = o.signals || null;
        this.dataDir = o.dataDir || '';
        this.log = o.log || { info: function () {}, warn: function () {}, error: function () {} };
        this.isBusyFn = typeof o.isBusy === 'function' ? o.isBusy : function () { return false; };
        this.useDemoFn = typeof o.useDemo === 'function' ? o.useDemo : function () { return false; };
        this.link = o.link || null;
        this.file = this.dataDir ? path.join(this.dataDir, 'my_bmw_diesel.json') : '';

        this.state = createEmptyState();
        this.vehicleState = null;
        this.mainVisible = false;
        this.view = 'overview'; // 'overview' | 'dpf' | 'b47' | 'ibs' | 'drivetrain' | 'scr' | 'other'
        this.polling = false;
        this.lastSaveAt = 0;
        this.lastSlowAt = {};
        this.lastBgDpfAt = 0;
        this.lastFgAt = 0;
        this.bgSummaryDone = false;
        this.scrMisses = 0;
        this.timer = null;

        this._loadCache();
    }

    _loadCache() {
        if (!this.file) return;
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (raw && typeof raw === 'object' && !raw.demo && raw.dpf && raw.zf8hp) {
                const base = createEmptyState();
                Object.assign(base.dpf, raw.dpf);
                if (raw.b47) Object.assign(base.b47, raw.b47);
                if (raw.ibs) Object.assign(base.ibs, raw.ibs);
                if (!raw.schemaVer || raw.schemaVer < SCHEMA_VER) {
                    // Purge stale v1.1.1 Bosch 0x7FFF->100% SOH and absolute 1156 hPa backpressure
                    base.ibs.sohPct = null;
                    base.dpf.backHpa = null;
                }
                base.schemaVer = SCHEMA_VER;
                if (raw.zf8hp) {
                    if (isFiniteNum(raw.zf8hp.atfTempC)) base.zf8hp.atfTempC = raw.zf8hp.atfTempC;
                    if (Array.isArray(raw.zf8hp.packs) && raw.zf8hp.packs.length === 5) {
                        base.zf8hp.packs = raw.zf8hp.packs.map(function (pk, idx) {
                            return {
                                pack: PACKS[idx],
                                fillPressMbar: pk && isFiniteNum(pk.fillPressMbar) ? pk.fillPressMbar : null,
                                fillTimeMs: pk && isFiniteNum(pk.fillTimeMs) ? pk.fillTimeMs : null,
                                pressCount: pk && isFiniteNum(pk.pressCount) ? pk.pressCount : null,
                                timeCount: pk && isFiniteNum(pk.timeCount) ? pk.timeCount : null,
                            };
                        });
                    }
                }
                if (raw.xdrive) Object.assign(base.xdrive, raw.xdrive);
                if (raw.scr) Object.assign(base.scr, raw.scr);
                base.updatedAt = isFiniteNum(raw.updatedAt) ? raw.updatedAt : 0;
                base.cached = base.updatedAt > 0;
                const rg = deriveRegenState(base.dpf);
                base.dpf.regenActive = rg.regenActive;
                base.dpf.regenState = rg.regenState;
                this.state = base;
            }
        } catch (e) {
            if (e && e.code !== 'ENOENT') {
                this.log.warn('my_bmw diesel cache load: ' + (e.message || e));
            }
        }
    }

    _saveCache(force) {
        if (!this.file || !this.state.updatedAt || this.state.demo) return;
        const now = Date.now();
        if (!force && (now - this.lastSaveAt) < SAVE_THROTTLE_MS) return;
        this.lastSaveAt = now;
        try {
            writeAtomic(this.file, JSON.stringify(this.state));
        } catch (e) {
            this.log.warn('my_bmw diesel cache save: ' + (e && e.message || e));
        }
    }

    _ensureTimer() {
        const self = this;
        if (this.timer) return;
        this.timer = setInterval(function () {
            self._tick().catch(function (e) {
                self.log.warn('my_bmw diesel tick: ' + (e && e.message || e));
            });
        }, 1000);
        if (this.timer.unref) this.timer.unref();
    }

    start() {
        this._ensureTimer();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.link && this.link.cancel) this.link.cancel();
        this._saveCache(true);
    }

    setVehicleState(n) {
        const prev = this.vehicleState;
        this.vehicleState = typeof n === 'number' ? n : null;
        if (this.vehicleState !== null && this.vehicleState <= 3) {
            if (this.link && this.link.cancel) this.link.cancel();
            this._saveCache(true);
        } else if (prev !== null && prev <= 3 && this.vehicleState >= 7) {
            // New ignition cycle: re-probe SCR, wake skipped ECUs, and read summary DIDs once
            this.scrMisses = 0;
            this.bgSummaryDone = false;
            this.state.scr.probed = false;
            if (this.link && this.link.wake) this.link.wake();
            this.lastBgDpfAt = 0;
        }
    }

    setForeground(visible, viewName) {
        const wasVis = this.mainVisible;
        this.mainVisible = !!visible;
        if (viewName) this.view = viewName;
        if (!this.mainVisible) {
            if (this.link && this.link.cancel) this.link.cancel();
            if (wasVis) this._saveCache(true);
        } else {
            this.lastFgAt = 0;
            if (this.link && this.link.wake) this.link.wake();
        }
    }

    setView(viewName) {
        if (this.view === viewName) return;
        this.view = viewName || 'other';
        this.lastFgAt = 0;
        if (this.link && this.link.cancel) this.link.cancel();
    }

    pauseForScanner() {
        if (this.link && this.link.cancel) this.link.cancel();
    }

    snapshot(useDemo) {
        if (useDemo) {
            const demo = cloneDeep(DEMO_DIESEL);
            demo.updatedAt = Date.now();
            return demo;
        }
        return cloneDeep(this.state);
    }

    async _ensureLink() {
        if (!this.signals) return null;
        if (!this.link) {
            this.link = new ReadOnlyDiag(this.signals, this.log, { gapMs: 60, silentAfter: 3 });
        }
        if (!this.link.ready) {
            await this.link.init();
        }
        return this.link.available ? this.link : null;
    }

    _canPollNow() {
        if (this.useDemoFn()) return false;
        if (this.isBusyFn()) {
            if (this.link && this.link.cancel) this.link.cancel();
            return false;
        }
        // Sleep guard: never wake parked / sleeping car
        if (this.vehicleState !== null && this.vehicleState <= 3) return false;
        return true;
    }

    async _readDid(link, ecu, did) {
        if (!this._canPollNow()) return undefined;
        try {
            const res = await link.read(ecu, did, READ_TIMEOUT_MS);
            return res;
        } catch (e) {
            this.log.warn('my_bmw read 0x' + ecu.toString(16) + ':0x' + did.toString(16) + ' ' + (e && e.message || e));
            return null;
        }
    }

    async _pollDpf(link, includeSlow) {
        const fast = [0x44BE, 0x44C1, 0x44BB, 0x5372, 0x5371, 0x44C2, 0x44BF, 0x44F8, 0x44C4, 0x4347, 0x434A];
        const slow = [0x44AC, 0x44BD, 0x4C78, 0x44B7, 0x5370, 0x44B8];
        const list = includeSlow ? fast.concat(slow) : fast;
        let gotAny = false;
        for (let i = 0; i < list.length; i++) {
            const did = list[i];
            if (did === 0x44C4 && this.state.b47.ambientHpa === null) {
                const ambUds = await this._readDid(link, ECU_DDE, 0x4CF0);
                if (ambUds === undefined) return gotAny;
                const ambDec = decodeB47Did(0x4CF0, ambUds);
                if (ambDec && ambDec.ambientHpa !== null) {
                    this.state.b47.ambientHpa = ambDec.ambientHpa;
                }
            }
            const uds = await this._readDid(link, ECU_DDE, did);
            if (uds === undefined) return gotAny;
            let dec = decodeDpfDid(did, uds, this.state.b47.ambientHpa);
            if (!dec && did === 0x44F8) {
                const fb1 = await this._readDid(link, ECU_DDE, 0x44ED);
                if (fb1 !== undefined) dec = decodeDpfDid(0x44ED, fb1, this.state.b47.ambientHpa);
            } else if (!dec && did === 0x4347) {
                const fb2 = await this._readDid(link, ECU_DDE, 0x4465);
                if (fb2 !== undefined) dec = decodeDpfDid(0x4465, fb2, this.state.b47.ambientHpa);
            }
            if (dec) {
                Object.assign(this.state.dpf, dec);
                gotAny = true;
            }
        }
        if (gotAny) {
            const rg = deriveRegenState(this.state.dpf);
            this.state.dpf.regenActive = rg.regenActive;
            this.state.dpf.regenState = rg.regenState;
        }
        return gotAny;
    }

    async _pollDpfLight(link) {
        const core = [0x44BE, 0x44C1, 0x44BB, 0x5372, 0x5371, 0x434A, 0x44BF];
        let gotAny = false;
        for (let i = 0; i < core.length; i++) {
            const did = core[i];
            const uds = await this._readDid(link, ECU_DDE, did);
            if (uds === undefined) return gotAny;
            const dec = decodeDpfDid(did, uds, this.state.b47.ambientHpa);
            if (dec) {
                Object.assign(this.state.dpf, dec);
                gotAny = true;
            }
        }
        if (!this.bgSummaryDone && this._canPollNow()) {
            const summary = [0x44BD, 0x4C78, 0x5370, 0x44B8, 0x44F8];
            for (let j = 0; j < summary.length; j++) {
                const sDid = summary[j];
                const sUds = await this._readDid(link, ECU_DDE, sDid);
                if (sUds === undefined) break;
                let sDec = decodeDpfDid(sDid, sUds, this.state.b47.ambientHpa);
                if (!sDec && sDid === 0x44F8) {
                    const sFb = await this._readDid(link, ECU_DDE, 0x44ED);
                    if (sFb !== undefined) sDec = decodeDpfDid(0x44ED, sFb, this.state.b47.ambientHpa);
                }
                if (sDec) {
                    Object.assign(this.state.dpf, sDec);
                    gotAny = true;
                }
            }
            if (this.state.scr.present && this._canPollNow()) {
                const scrSummary = [0xD4D0, 0xD2E9];
                for (let k = 0; k < scrSummary.length; k++) {
                    const scDid = scrSummary[k];
                    const scUds = await this._readDid(link, ECU_SCR, scDid);
                    if (scUds === undefined) break;
                    const scDec = decodeScrDid(scDid, scUds);
                    if (scDec) {
                        Object.assign(this.state.scr, scDec);
                        gotAny = true;
                    }
                }
            }
            this.bgSummaryDone = true;
        }
        if (gotAny) {
            const rg = deriveRegenState(this.state.dpf);
            this.state.dpf.regenActive = rg.regenActive;
            this.state.dpf.regenState = rg.regenState;
        }
        return gotAny;
    }

    async _pollB47(link) {
        const dids = [0x5591, 0x5592, 0x5593, 0x5594, 0x4748, 0x4715, 0x4CF0, 0x4841, 0x42C8, 0x4DA1, 0x48C6, 0x4D8C, 0x42B9];
        let gotAny = false;
        let chargeActHpa = null;
        let chargeTgtHpa = null;
        for (let i = 0; i < dids.length; i++) {
            const did = dids[i];
            const uds = await this._readDid(link, ECU_DDE, did);
            if (uds === undefined) return gotAny;
            const dec = decodeB47Did(did, uds);
            if (!dec) continue;
            gotAny = true;
            if (typeof dec.cylIndex === 'number') {
                this.state.b47.injMg[dec.cylIndex] = dec.injMg;
            } else if (dec.chargeActHpa !== undefined) {
                chargeActHpa = dec.chargeActHpa;
                this.state.b47.chargeActBar = dec.chargeActHpa !== null ? roundTo(dec.chargeActHpa / 1000.0, 2) : null;
            } else if (dec.chargeTgtHpa !== undefined) {
                chargeTgtHpa = dec.chargeTgtHpa;
                this.state.b47.chargeTgtBar = dec.chargeTgtHpa !== null ? roundTo(dec.chargeTgtHpa / 1000.0, 2) : null;
            } else {
                Object.assign(this.state.b47, dec);
            }
        }
        const amb = this.state.b47.ambientHpa !== null ? this.state.b47.ambientHpa : 1000;
        if (chargeActHpa !== null) {
            this.state.b47.boostActBar = roundTo((chargeActHpa - amb) / 1000.0, 2);
        }
        if (chargeTgtHpa !== null) {
            this.state.b47.boostTgtBar = roundTo((chargeTgtHpa - amb) / 1000.0, 2);
        }
        return gotAny;
    }

    async _pollIbs(link, includeSlow) {
        const fast = [0x40C6, 0x40AD];
        const slow = [0x40B5, 0x40AC, 0x40A9, 0x40C4, 0x40AE];
        const list = includeSlow ? fast.concat(slow) : fast;
        let gotAny = false;
        for (let i = 0; i < list.length; i++) {
            const did = list[i];
            const uds = await this._readDid(link, ECU_DDE, did);
            if (uds === undefined) return gotAny;
            const dec = decodeIbsDid(did, uds);
            if (dec) {
                Object.assign(this.state.ibs, dec);
                gotAny = true;
            }
        }
        if (includeSlow && this.state.ibs.sohPct === null && this._canPollNow()) {
            const fbSoh = await this._readDid(link, ECU_DDE, 0x59AA);
            if (fbSoh !== undefined) {
                const decSoh = decodeIbsDid(0x59AA, fbSoh);
                if (decSoh && decSoh.sohPct !== null) {
                    this.state.ibs.sohPct = decSoh.sohPct;
                    gotAny = true;
                }
            }
        }
        return gotAny;
    }

    async _pollDrivetrain(link, includeSlow) {
        let gotAny = false;
        // ZF 8HP (EGS 0x18)
        const egsAtf = await this._readDid(link, ECU_EGS, 0x6000);
        if (egsAtf === undefined) return gotAny;
        const dAtf = decodeZf8hpDid(0x6000, egsAtf);
        if (dAtf) {
            this.state.zf8hp.atfTempC = dAtf.atfTempC;
            gotAny = true;
        }
        if (includeSlow) {
            const adaptDids = [0x413A, 0x4140, 0x4131, 0x4130];
            for (let i = 0; i < adaptDids.length; i++) {
                const did = adaptDids[i];
                const uds = await this._readDid(link, ECU_EGS, did);
                if (uds === undefined) return gotAny;
                const dec = decodeZf8hpDid(did, uds);
                if (!dec) continue;
                gotAny = true;
                for (let p = 0; p < 5; p++) {
                    if (dec.fillPressMbar) this.state.zf8hp.packs[p].fillPressMbar = dec.fillPressMbar[p];
                    if (dec.fillTimeMs) this.state.zf8hp.packs[p].fillTimeMs = dec.fillTimeMs[p];
                    if (dec.pressCount) this.state.zf8hp.packs[p].pressCount = dec.pressCount[p];
                    if (dec.timeCount) this.state.zf8hp.packs[p].timeCount = dec.timeCount[p];
                }
            }
        }

        // xDrive (LMV_G11 0x19)
        const lmvList = includeSlow ? [0xDB32, 0x4004, 0xDFE8] : [0xDB32, 0x4004];
        for (let j = 0; j < lmvList.length; j++) {
            const did = lmvList[j];
            const uds = await this._readDid(link, ECU_LMV, did);
            if (uds === undefined) return gotAny;
            const dec = decodeXdriveDid(did, uds);
            if (dec) {
                Object.assign(this.state.xdrive, dec);
                gotAny = true;
            }
        }
        return gotAny;
    }

    async _probeScr(link) {
        if (this.state.scr.probed && !this.state.scr.present) return false;
        if (this.state.scr.present) return true;
        const r1 = await this._readDid(link, ECU_SCR, 0xD2EE);
        if (r1 === undefined) return false;
        const d1 = decodeScrDid(0xD2EE, r1);
        if (d1) {
            Object.assign(this.state.scr, d1);
            this.state.scr.present = true;
            this.state.scr.probed = true;
            this.scrMisses = 0;
            return true;
        }
        const r2 = await this._readDid(link, ECU_SCR, 0xD4D0);
        if (r2 === undefined) return false;
        const d2 = decodeScrDid(0xD4D0, r2);
        if (d2) {
            Object.assign(this.state.scr, d2);
            this.state.scr.present = true;
            this.state.scr.probed = true;
            this.scrMisses = 0;
            return true;
        }
        this.scrMisses++;
        if (this.scrMisses >= 2 || link.silent(ECU_SCR)) {
            this.state.scr.present = false;
            this.state.scr.probed = true;
        }
        return false;
    }

    async _pollScr(link) {
        const ok = await this._probeScr(link);
        if (!ok) return false;
        let gotAny = true;
        const scrDids = [0xD2EE, 0xD4D0, 0xD2E9, 0xD2E8];
        for (let i = 0; i < scrDids.length; i++) {
            const did = scrDids[i];
            const uds = await this._readDid(link, ECU_SCR, did);
            if (uds === undefined) return gotAny;
            const dec = decodeScrDid(did, uds);
            if (dec) Object.assign(this.state.scr, dec);
        }
        const noxUpCandidates = [0x4F3C, 0x532B, 0x450A, 0x4472];
        for (let u = 0; u < noxUpCandidates.length; u++) {
            const uDid = noxUpCandidates[u];
            const uUds = await this._readDid(link, ECU_DDE, uDid);
            if (uUds === undefined) return gotAny;
            const uDec = decodeScrDid(uDid, uUds);
            if (uDec && uDec.noxUpPpm !== null) {
                this.state.scr.noxUpPpm = uDec.noxUpPpm;
                break;
            }
        }
        const noxDownCandidates = [0x4508, 0x4471, 0x4F38];
        for (let d = 0; d < noxDownCandidates.length; d++) {
            const dDid = noxDownCandidates[d];
            const dUds = await this._readDid(link, ECU_DDE, dDid);
            if (dUds === undefined) return gotAny;
            const dDec = decodeScrDid(dDid, dUds);
            if (dDec && dDec.noxDownPpm !== null) {
                this.state.scr.noxDownPpm = dDec.noxDownPpm;
                break;
            }
        }
        const extraDde = [0x532D, 0x434D];
        for (let j = 0; j < extraDde.length; j++) {
            const eDid = extraDde[j];
            const eUds = await this._readDid(link, ECU_DDE, eDid);
            if (eUds === undefined) return gotAny;
            const eDec = decodeScrDid(eDid, eUds);
            if (eDec) Object.assign(this.state.scr, eDec);
        }
        return gotAny;
    }

    async refreshNow(viewName) {
        if (viewName) this.view = viewName;
        this.scrMisses = 0;
        this.bgSummaryDone = false;
        this.state.scr.probed = false;
        this.lastSlowAt = {};
        this.lastFgAt = 0;
        this.lastBgDpfAt = 0;
        if (this.link && this.link.wake) this.link.wake();
        await this._tick(true);
    }

    async _tick(force) {
        if (this.polling || !this._canPollNow()) return;
        const now = Date.now();
        const isDiagView = this.mainVisible && (
            this.view === 'dpf' ||
            this.view === 'b47' ||
            this.view === 'ibs' ||
            this.view === 'drivetrain' ||
            this.view === 'scr'
        );
        const needFg = isDiagView && (force || (now - this.lastFgAt) >= FG_POLL_MS);
        const needBg = !isDiagView && this.vehicleState !== null && this.vehicleState >= 7 &&
            (force || (now - this.lastBgDpfAt) >= BG_DPF_POLL_MS);
        if (!needFg && !needBg) return;

        this.polling = true;
        try {
            const link = await this._ensureLink();
            if (!link) return;
            let updated = false;
            if (needFg) {
                this.lastFgAt = Date.now();
                const slowDue = force || !this.lastSlowAt[this.view] || (now - this.lastSlowAt[this.view]) >= SLOW_POLL_MS;
                if (this.view === 'dpf') {
                    updated = await this._pollDpf(link, slowDue);
                } else if (this.view === 'b47') {
                    updated = await this._pollB47(link);
                } else if (this.view === 'ibs') {
                    updated = await this._pollIbs(link, slowDue);
                } else if (this.view === 'drivetrain') {
                    updated = await this._pollDrivetrain(link, slowDue);
                } else if (this.view === 'scr') {
                    updated = await this._pollScr(link);
                }
                if (slowDue) this.lastSlowAt[this.view] = Date.now();
                // Probe SCR once in background on first diagnostics visit so tab auto-shows/auto-hides
                if (!this.state.scr.probed && this.view !== 'scr' && this._canPollNow()) {
                    await this._probeScr(link);
                }
            } else if (needBg) {
                this.lastBgDpfAt = Date.now();
                updated = await this._pollDpfLight(link);
                if (!this.state.scr.probed && this._canPollNow()) {
                    await this._probeScr(link);
                }
            }
            if (updated) {
                this.state.updatedAt = Date.now();
                this.state.cached = false;
                this.state.demo = false;
                this._saveCache(false);
            }
        } finally {
            this.polling = false;
        }
    }
}

module.exports = {
    DieselDiag,
    DEMO_DIESEL,
    PACKS,
    ECU_DDE,
    ECU_EGS,
    ECU_LMV,
    ECU_SCR,
    DPF_SOOT_MAX_G,
    DPF_SOOT_SOON_G,
    SCHEMA_VER,
    extractDidPayload,
    deriveRegenState,
    decodeDpfDid,
    decodeB47Did,
    decodeIbsDid,
    decodeZf8hpDid,
    decodeXdriveDid,
    decodeScrDid,
};
