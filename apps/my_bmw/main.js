'use strict';
/**
 * My BMW - Personal cloud telemetry, weather, TPMS/CBS, read-only ECU faults & iPhone PWA pairing.
 * Node.js 8 compatible (runs on BMW iDrive 7 / 8 MGU head unit with mgu-uplink).
 */
const mgu = require('./kit/mgu');
const { withAlpha, ScaledCanvas } = require('./kit/canvas');
const G = require('./kit/gauges');
const { fitText } = require('./kit/text-layout');
const Car = require('./kit/car');
const { DriveLog } = require('./kit/drivelog');
const { watchCondition } = require('./kit/condition');
const { getLanguage } = require('./kit/i18n');
const qr = require('./kit/qr');
const fs = require('fs');
const path = require('path');
const { CloudClient, writeAtomic } = require('./cloud');
const { FaultScanner, asciiClean } = require('./faults');
const { DieselDiag, PACKS, DPF_SOOT_MAX_G, DPF_SOOT_SOON_G } = require('./diesel');
const { RefuelTracker, collectReadyDrives } = require('./refuel');
const { getStrings } = require('./ui_strings');

const W = 1600, H = 520;
const GO = '#2fd27a';
const CYAN = '#00a8e8';
const KOMBI_IF = 'de.bmw.infotainment.KombiIF';
const KOMBI_2 = 'de.bmw.infotainment.KombiInterface_2';
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const ENV = 'de.bmw.infrastructure.EnvironmentalInformation';
const TPMS = 'de.bmw.infotainment.vehicle.TPMS';
const VEH = 'de.bmw.infotainment.vehicle.Vehicle';
const TYRES = ['FL', 'FR', 'RL', 'RR'];
const PRESS_UNITS = { 1: 'BAR', 2: 'KPA', 3: 'PSI' };
const TEMP_UNITS = { 1: 'C', 2: 'F' };
const PRESS_TO_BAR = { BAR: 1, KPA: 0.01, PSI: 1 / 14.5038 };
const CBS_COLOURS = { DEFAULT: 0, RED: 1, YELLOW: 2, GREEN: 3, ORANGE: 4 };

const DEMO_TEL = {
    demo: true,
    vehicleState: 10,
    speed: 48,
    rpm: 1650,
    odo: 84210,
    rangeKm: 485,
    fuelL: 41,
    soc12: 79,
    oilTemp: 91,
    coolantTemp: 89,
    outsideTemp: -2,
    tyres: {
        FL: { pressure: 2.3, target: 2.3, temp: 16 },
        FR: { pressure: 2.3, target: 2.3, temp: 16 },
        RL: { pressure: 2.5, target: 2.5, temp: 15 },
        RR: { pressure: 2.5, target: 2.5, temp: 15 },
    },
    cbs: [
        { id: 1, name: 'Моторное масло', colour: 3, way: '11 000 км', date: '08/2027' },
        { id: 3, name: 'Тормозная жидкость', colour: 2, way: '', date: '03/2027' },
        { id: 6, name: 'Задние колодки', colour: 3, way: '28 000 км', date: '' },
        { id: 100, name: 'Проверка автомобиля', colour: 3, way: '34 000 км', date: '11/2028' },
    ],
};

function findKey(v, key) {
    if (!v || typeof v !== 'object') return null;
    if (key in v) return v;
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
        const r = findKey(v[keys[i]], key);
        if (r) return r;
    }
    return null;
}

function safeText(s, maxLen) {
    const out = asciiClean(s == null ? '' : s).trim();
    if (maxLen && out.length > maxLen) return out.slice(0, maxLen - 1) + '…';
    return out;
}

function fmtRelTime(ms, isRu) {
    if (!ms) return isRu ? 'никогда' : 'never';
    const diff = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diff < 60) return diff + (isRu ? ' с назад' : 's ago');
    const min = Math.round(diff / 60);
    if (min < 60) return min + (isRu ? ' мин назад' : 'm ago');
    const hrs = Math.round(min / 60);
    return hrs + (isRu ? ' ч назад' : 'h ago');
}

function fmtShortDay(iso, isRu) {
    if (!iso || typeof iso !== 'string') return '--';
    const parts = iso.split('-');
    if (parts.length !== 3) return iso;
    return parts[2] + '.' + parts[1] + (isRu ? '' : '');
}

/* ---------------- Autostart background telemetry + DriveLog + Cloud sync ---------------- */
async function background(bg) {
    const settings = bg.settings;
    const signals = bg.signals;
    const log = bg.log;
    const cloud = new CloudClient({ dataDir: bg.dataDir, log: log });
    const scanner = new FaultScanner({ signals: signals, dataDir: bg.dataDir, log: log });
    let isDemoModeFn = function () { return false; };
    const diesel = new DieselDiag({
        signals: signals,
        dataDir: bg.dataDir,
        log: log,
        isBusy: function () { return !!scanner.busy; },
        useDemo: function () { return isDemoModeFn(); },
    });
    const live = {
        vehicleState: null,
        speed: null,
        rpm: null,
        odo: null,
        rangeKm: null,
        fuelL: null,
        soc12: null,
        oilTemp: null,
        coolantTemp: null,
        outsideTemp: null,
        tyres: {
            FL: { pressure: null, target: null, temp: null },
            FR: { pressure: null, target: null, temp: null },
            RL: { pressure: null, target: null, temp: null },
            RR: { pressure: null, target: null, temp: null },
        },
        cbs: [],
        seenData: false,
    };

    const extrasFile = bg.dataDir ? path.join(bg.dataDir, 'my_bmw_extras.json') : '';
    let lastExtrasSaveAt = 0;
    try {
        if (extrasFile) {
            const ex = JSON.parse(fs.readFileSync(extrasFile, 'utf8'));
            if (ex && typeof ex === 'object') {
                if (ex.tyres && typeof ex.tyres === 'object') {
                    TYRES.forEach(function (k) {
                        const row = ex.tyres[k];
                        if (row && typeof row === 'object') {
                            if (G.isNum(row.pressure)) live.tyres[k].pressure = row.pressure;
                            if (G.isNum(row.target)) live.tyres[k].target = row.target;
                            if (G.isNum(row.temp)) live.tyres[k].temp = row.temp;
                        }
                    });
                }
                if (Array.isArray(ex.cbs) && ex.cbs.length) live.cbs = ex.cbs;
            }
        }
    } catch (e) { /* no cached extras yet */ }

    function saveExtras(force) {
        if (!extrasFile) return;
        const now = Date.now();
        if (!force && (now - lastExtrasSaveAt) < 30000) return;
        lastExtrasSaveAt = now;
        try {
            writeAtomic(extrasFile, JSON.stringify({ tyres: live.tyres, cbs: live.cbs }));
        } catch (e) {
            log.warn('my_bmw extras save: ' + (e && e.message || e));
        }
    }

    const drives = new DriveLog({
        settings: settings,
        key: 'mybmw_drives',
        channels: ['oil', 'coolant'],
        dataDir: bg.dataDir,
        stats: true,
        keep: 20,
    });
    const savedSynced = settings.get('mybmw_drives_synced_v2');
    const syncedDrives = (savedSynced && typeof savedSynced === 'object' && !Array.isArray(savedSynced)) ? Object.assign({}, savedSynced) : {};
    const refuels = new RefuelTracker({ dataDir: bg.dataDir, log: log });

    const sc = function (raw, f, o, bad) {
        return typeof raw === 'number' && raw !== bad ? raw * f + o : null;
    };
    const watch = function (iface, handlers) {
        if (!signals || !signals.watch) return;
        Promise.resolve(signals.watch(iface, '1', handlers, log)).catch(function (e) {
            log.warn('my_bmw bg ' + iface + ': ' + (e && e.message || e));
        });
    };

    watch(CDS, {
        statusEngineSpeed2: function (x) {
            const v = sc(x && x.actualValueRPMEngineCrankshaft, 0.25, 0, 65535);
            if (v !== null) { live.rpm = v; live.seenData = true; drives.rpm(v); }
        },
        statusEngineTemperature: function (x) {
            const oil = sc(x && x.temperatureEngineOilDrive, 1, -48, 255);
            const cool = sc(x && x.temperatureEngineDrive, 1, -48, 255);
            if (oil !== null) { live.oilTemp = oil; live.seenData = true; drives.value('oil', oil); }
            if (cool !== null) { live.coolantTemp = cool; live.seenData = true; drives.value('coolant', cool); }
        },
        statusBattery2: function (x) {
            const c = x && x.conditionBatteryChargingCondition;
            if (G.isNum(c) && c >= 0 && c <= 100) { live.soc12 = c; live.seenData = true; }
        },
    });
    watch('de.bmw.infotainment.vehicle.Vehicle2', {
        statusCarSpeed2: function (x) {
            const s = sc(x && x.speedVehicleCentreOfGravity, 0.015625, 0, 65535);
            if (s !== null) { live.speed = s; live.seenData = true; }
        },
    });
    watch(KOMBI_IF, {
        statusRangeTankStatus: function (x) {
            if (!x) return;
            if (G.isNum(x.mileageKilometre) && x.mileageKilometre >= 0 && x.mileageKilometre < 16777215) {
                live.odo = x.mileageKilometre; live.seenData = true;
            }
            if (G.isNum(x.range) && x.range < 4095) {
                live.rangeKm = x.range; live.seenData = true;
            }
            if (G.isNum(x.fluidLevelFuelTank) && x.fluidLevelFuelTank < 255) {
                live.fuelL = x.fluidLevelFuelTank; live.seenData = true;
            }
        },
    });
    watch(ENV, {
        ExteriorTemperature: function (x) {
            const t = sc(x && x.temperatureExterior, 0.5, -40, 255);
            if (t !== null) { live.outsideTemp = t; live.seenData = true; }
        },
    });

    isDemoModeFn = function () {
        const mode = settings.get('demo') || 'auto';
        return mode === 'on' || (mode === 'auto' && !live.seenData);
    };
    diesel.start();

    let ignScanned = false;
    watchCondition(signals, log, function (n) {
        live.vehicleState = n;
        diesel.setVehicleState(n);
        if (n >= 7 && !ignScanned && settings.get('autoScanDrive')) {
            ignScanned = true;
            diesel.pauseForScanner();
            scanner.scan({ demo: settings.get('demo') }).catch(function () {});
        } else if (n <= 3) {
            ignScanned = false;
            saveExtras(true);
            refuels.onPark();
        }
    });

    function buildTelemetry(useDemo) {
        if (useDemo) {
            return Object.assign({}, DEMO_TEL, { capturedAt: Date.now() });
        }
        return {
            demo: false,
            vehicleState: live.vehicleState,
            speed: live.speed,
            rpm: live.rpm,
            odo: live.odo,
            rangeKm: live.rangeKm,
            fuelL: live.fuelL,
            soc12: live.soc12,
            oilTemp: live.oilTemp,
            coolantTemp: live.coolantTemp,
            outsideTemp: live.outsideTemp,
            capturedAt: Date.now(),
            tyres: live.tyres,
            cbs: live.cbs,
        };
    }

    function runSync(force) {
        const mode = settings.get('demo') || 'auto';
        const isDemo = mode === 'on' || (mode === 'auto' && !live.seenData);
        const intervalMs = Math.max(2, Number(settings.get('syncMin')) || 5) * 60 * 1000;
        if (!force && cloud.lastSyncAt && (Date.now() - cloud.lastSyncAt) < intervalMs && !cloud.queue.length && !cloud.refuelQueue.length) {
            return Promise.resolve({ ok: false, skipped: true });
        }
        return cloud.sync({
            city: settings.get('city') || 'nn',
            telemetry: isDemo && !force ? null : buildTelemetry(isDemo),
            faults: scanner.snapshot(),
            diesel: diesel.snapshot(isDemo),
        });
    }

    const driveTimer = setInterval(function () {
        if (!live.seenData) return;
        const now = Date.now();
        drives.sample({ speed: live.speed, odo: live.odo });
        let needSync = false;

        if (!isDemoModeFn()) {
            const ready = collectReadyDrives(drives, live.vehicleState, now, live.odo);
            let syncedChanged = false;
            for (let i = 0; i < ready.length; i++) {
                const drv = ready[i];
                if (syncedDrives[drv.driveId] === drv.end) continue;
                syncedDrives[drv.driveId] = drv.end;
                cloud.enqueueDrive(drv);
                syncedChanged = true;
                needSync = true;
            }
            if (syncedChanged) {
                const keys = Object.keys(syncedDrives);
                if (keys.length > 60) {
                    keys.sort(function (a, b) { return (syncedDrives[a] || 0) - (syncedDrives[b] || 0); });
                    for (let j = 0; j < keys.length - 60; j++) delete syncedDrives[keys[j]];
                }
                settings.set('mybmw_drives_synced_v2', syncedDrives);
            }

            const refuelEv = refuels.feed({
                fuelL: live.fuelL,
                speed: live.speed,
                odo: live.odo,
                vehicleState: live.vehicleState,
            }, now);
            if (refuelEv) {
                cloud.enqueueRefuel(refuelEv);
                needSync = true;
            }
        }
        if (needSync) {
            runSync(true).catch(function () {});
        }
    }, 1000);
    if (driveTimer.unref) driveTimer.unref();

    const syncTimer = setInterval(function () {
        runSync(false).catch(function () {});
    }, 60 * 1000);
    if (syncTimer.unref) syncTimer.unref();

    const retryTimer = setInterval(function () {
        const parked = typeof live.vehicleState === 'number' && live.vehicleState >= 1 && live.vehicleState <= 3;
        if (!parked && !cloud.lastSyncAt && !cloud.busy) {
            runSync(true).catch(function () {});
        }
    }, 20 * 1000);
    if (retryTimer.unref) retryTimer.unref();

    return { cloud: cloud, scanner: scanner, diesel: diesel, live: live, saveExtras: saveExtras, buildTelemetry: buildTelemetry, runSync: runSync };
}

/* ---------------- Foreground UI (6 tabs + Home-screen widget) ---------------- */
mgu.run({
    background: background,
    async start(ctx) {
        const ui = ctx.ui;
        const settings = ctx.settings;
        const log = ctx.log;
        const bgd = ctx.background || await background(ctx);
        const cloud = bgd.cloud;
        const scanner = bgd.scanner;
        const diesel = bgd.diesel;
        const live = bgd.live;
        const lang = getLanguage();
        const isRu = lang === 'ru';
        const S = getStrings(lang);

        let page = 0;
        let diagSub = 'b47';
        let armedRotate = 0;
        let faultOffset = 0;
        let faultFilter = 'all';
        let qrCacheKey = '';
        let qrCache = null;

        function viewNameForPage() {
            if (page === 0) return 'overview';
            if (page === 1) return 'dpf';
            if (page === 2) return diagSub;
            return 'other';
        }

        const carUnits = { press: null, temp: null, psiSeen: false };
        const tyreP = function (raw) {
            if (!G.isNum(raw) || raw >= 65532 || raw <= 0) return null;
            const v = raw * 0.1;
            const k = PRESS_TO_BAR[carUnits.press];
            if (k) return Math.round(v * k * 100) / 100;
            if (v >= 0.5 && v <= 6) return Math.round(v * 100) / 100;
            if (v >= 7 && v < 60) { carUnits.psiSeen = true; return Math.round((v / 14.5038) * 100) / 100; }
            if (v >= 60 && v <= 600) return Math.round((v / 100) * 100) / 100;
            return null;
        };
        const tyreT = function (raw) {
            if (!G.isNum(raw) || raw === 255) return null;
            const v = raw - 40;
            const f = carUnits.temp ? carUnits.temp === 'F' : carUnits.psiSeen;
            return Math.round(f ? (v - 32) * 5 / 9 : v);
        };

        // Light car helper for demo fallback detection
        const car = new Car(ctx, ['rpm', 'speed']);

        // Visibility-gated TPMS + CBS + Units watches (never disturb cluster when hidden)
        let extraSubs = null;
        function watchExtras(on) {
            if (on && !extraSubs && ctx.signals && ctx.signals.watch) {
                extraSubs = Promise.all([
                    Promise.resolve(ctx.signals.watch(TPMS, '1', {
                        statusTyrePressure: function (v) {
                            TYRES.forEach(function (k) {
                                const p = tyreP(v && v['actualValuePressureTyre' + k + 'H']);
                                if (p !== null) live.tyres[k].pressure = p;
                            });
                            bgd.saveExtras(false);
                        },
                        statusTargetTyrePressure: function (v) {
                            TYRES.forEach(function (k) {
                                const tg = tyreP(v && v['targetPressureTyre' + k + 'H']);
                                if (tg !== null) live.tyres[k].target = tg;
                            });
                            bgd.saveExtras(false);
                        },
                        statusTyreTemperature: function (v) {
                            TYRES.forEach(function (k) {
                                const tp = tyreT(v && v['actualValueTemperatureTyre' + k + 'H']);
                                if (tp !== null) live.tyres[k].temp = tp;
                            });
                            bgd.saveExtras(false);
                        },
                    }, log, { pollMs: 10000 })).catch(function () { return null; }),
                    Promise.resolve(ctx.signals.watch(KOMBI_2, '1', {
                        cbsDataServiceList: function (v) {
                            const arr = Array.isArray(v) ? v : (v && (v.cbsDataServiceList || v.value)) || [];
                            const parsed = arr.map(function (e) {
                                const it = findKey(e, 'cBSIdentifier') || {};
                                const c = it.cBSColor;
                                return {
                                    id: it.cBSIdentifier,
                                    name: safeText(it.cBSServcieName || it.cBSServiceName, 60),
                                    colour: typeof c === 'number' ? c : (CBS_COLOURS[String(c)] || 0),
                                    way: safeText(it.cBSServiceWay, 30),
                                    date: safeText(it.cBSServiceDate, 30),
                                };
                            }).filter(function (e) { return e.id !== undefined && e.name; });
                            if (parsed.length) {
                                live.cbs = parsed;
                                bgd.saveExtras(false);
                            }
                        },
                    }, log)).catch(function () { return null; }),
                    Promise.resolve(ctx.signals.watch(VEH, '1', {
                        statusNewCurrentUnitsStatusExt: function (v) {
                            if (!v) return;
                            const pu = PRESS_UNITS[v.pressureUnit] || PRESS_UNITS[v.unitPressure];
                            const tu = TEMP_UNITS[v.temperatureUnit] || TEMP_UNITS[v.unitTemperature];
                            if (pu) carUnits.press = pu;
                            if (tu) carUnits.temp = tu;
                        },
                    }, log)).catch(function () { return null; }),
                ]);
            } else if (!on && extraSubs) {
                const s = extraSubs;
                extraSubs = null;
                s.then(function (list) {
                    return Promise.all(list.map(function (w) { return w && w.shutdown && w.shutdown(); }));
                }).catch(function () {});
            }
        }

        if (ui.onVisible) {
            ui.onVisible(function (name, on) {
                if (name === 'MAIN') {
                    watchExtras(on);
                    diesel.setForeground(on, viewNameForPage());
                    if (on && !cloud.busy && (!cloud.paired || !cloud.lastSyncAt || Date.now() - cloud.lastSyncAt > 30000)) {
                        bgd.runSync(true).then(render);
                    }
                }
            });
        }
        if (!ui.isVisible || ui.isVisible('MAIN')) {
            watchExtras(true);
            diesel.setForeground(true, viewNameForPage());
        }

        function useDemo() {
            const m = settings.get('demo') || 'auto';
            return m === 'on' || (m === 'auto' && !live.seenData);
        }

        function currentData() {
            return bgd.buildTelemetry(useDemo());
        }

        function getQr() {
            const url = cloud.pairUrl();
            if (url === qrCacheKey && qrCache) return qrCache;
            qrCacheKey = url;
            const bytes = Buffer.from(url, 'utf8');
            let ver = 6;
            while (ver <= 12 && qr.capacity(ver, 'L') < bytes.length) ver++;
            qrCache = qr.encode(bytes, { version: ver, ecl: 'L' });
            return qrCache;
        }

        function syncBadge(t) {
            if (cloud.busy) return { text: S.syncing, color: CYAN };
            if (cloud.paired) return { text: S.online, color: GO };
            if (cloud.lastSyncAt && !cloud.paired) return { text: S.unpaired, color: t.warn };
            return { text: S.offline, color: t.dim };
        }

        function fmtNum(v, dec) {
            return G.isNum(v) ? v.toFixed(dec || 0) : '--';
        }

        function fmtSigned(v, dec) {
            if (!G.isNum(v)) return '--';
            return (v > 0 ? '+' : '') + v.toFixed(dec || 0);
        }

        function dpfBadgeInfo(dpf, t) {
            if (!dpf) return { text: '--', color: t.dim };
            if (dpf.regenActive || dpf.regenState === 'active') return { text: S.dpfRegen, color: t.crit };
            if (dpf.regenState === 'blocked') return { text: S.dpfBlocked, color: t.crit };
            if (dpf.regenState === 'requested' ||
                (G.isNum(dpf.regenTriggerPct) && dpf.regenTriggerPct >= 80) ||
                (G.isNum(dpf.sootG) && dpf.sootG >= DPF_SOOT_SOON_G)) {
                return { text: S.dpfSoon, color: t.warn };
            }
            return { text: S.dpfNorm, color: GO };
        }

        function drawKvRow(cv, t, x, y, w, label, value, valColor) {
            cv.text(label, x, y, 20, t.dim, { literal: true });
            cv.text(value, x + w, y, 22, valColor || t.text, { font: 'bold', align: 'right', literal: true });
            cv.fillRect(x, y + 14, w, 1, withAlpha('#ffffff', 0.08));
        }

        function renderOverview(cv, t, d, ds) {
            const w = cloud.weather;
            // Left card: Weather
            G.panel(cv, t, 24, 58, 720, 446, S.weatherTitle + (w && w.cityName ? ' · ' + safeText(w.cityName, 22) : ''));
            if (w && w.available) {
                const tempStr = (G.isNum(w.temp) ? Math.round(w.temp) : '--') + '°';
                cv.text(tempStr, 54, 210, 96, t.text, { font: 'num' });
                const desc = safeText(isRu ? w.descRu : w.descEn, 28);
                cv.text(desc, 330, 160, 32, t.text, { font: 'bold' });
                const fl = G.isNum(w.feelsLike) ? Math.round(w.feelsLike) + '°' : '--°';
                const wd = G.isNum(w.windMs) ? w.windMs.toFixed(1) : '--';
                cv.text(S.feelsLike + ' ' + fl + ' · ' + S.wind + ' ' + wd + ' ' + S.ms, 330, 200, 22, t.dim);
                if (w.stale) G.pill(cv, t, 610, 74, 108, 30, S.cached, { color: t.warn, size: 16 });

                cv.text(S.forecast, 54, 282, 20, t.dim, { font: 'bold', spacing: 0.3 });
                const days = Array.isArray(w.daily) ? w.daily.slice(1, 4) : [];
                days.forEach(function (dy, i) {
                    const x = 54 + i * 224;
                    cv.roundRect(x, 300, 210, 174, 14, t.panelTop);
                    cv.strokeRoundRect(x, 300, 210, 174, 14, 1, t.panelEdge);
                    cv.text(fmtShortDay(dy.date, isRu), x + 105, 338, 24, CYAN, { align: 'center', font: 'bold', literal: true });
                    const tx = (G.isNum(dy.tempMax) ? Math.round(dy.tempMax) : '--') + '° / ' + (G.isNum(dy.tempMin) ? Math.round(dy.tempMin) : '--') + '°';
                    cv.text(tx, x + 105, 392, 34, t.text, { align: 'center', font: 'bold', literal: true });
                    cv.text(safeText(isRu ? dy.descRu : dy.descEn, 16), x + 105, 444, 20, t.dim, { align: 'center', literal: true });
                });
            } else {
                cv.text(S.weatherNoData, 54, 220, 32, t.dim, { font: 'bold' });
                cv.text(cloud.lastSyncAt ? S.lastSync + ': ' + fmtRelTime(cloud.lastSyncAt, isRu) : S.neverSynced, 54, 266, 22, t.dim);
            }

            // Right card: Vehicle summary + DPF soot
            G.panel(cv, t, 768, 58, 808, 446, S.vehicleTitle);
            const sb = syncBadge(t);
            G.pill(cv, t, 1380, 74, 166, 32, sb.text, { color: sb.color, size: 17 });

            // Range & Fuel
            cv.text(S.range, 800, 126, 18, t.dim, { font: 'bold' });
            const rStr = G.isNum(d.rangeKm) ? String(Math.round(d.rangeKm)) : '--';
            const rw = cv.text(rStr, 800, 184, 56, t.text, { font: 'num' });
            cv.text(S.km, 810 + rw, 184, 22, t.dim, { font: 'bold' });

            cv.text(S.fuel, 1180, 126, 18, t.dim, { font: 'bold' });
            const fStr = G.isNum(d.fuelL) ? String(Math.round(d.fuelL)) : '--';
            const fw = cv.text(fStr, 1180, 184, 56, t.text, { font: 'num' });
            cv.text(S.l, 1190 + fw, 184, 22, t.dim, { font: 'bold' });

            const pct = G.isNum(d.fuelL) ? G.clamp(d.fuelL / 59, 0, 1) : 0;
            cv.roundRect(800, 200, 744, 12, 6, t.track);
            if (pct > 0) cv.roundRect(800, 200, Math.max(12, Math.round(744 * pct)), 12, 6, CYAN);

            // Secondary tiles row
            const tiles = [
                [S.odo, G.isNum(d.odo) ? String(Math.round(d.odo)) : '--', S.km, t.text],
                [S.soc12, G.isNum(d.soc12) ? String(Math.round(d.soc12)) : '--', '%', G.isNum(d.soc12) && d.soc12 < 50 ? t.warn : GO],
                [S.oil, G.isNum(d.oilTemp) ? Math.round(d.oilTemp) + '°' : '--', '', t.text],
                [S.coolant, G.isNum(d.coolantTemp) ? Math.round(d.coolantTemp) + '°' : '--', '', t.text],
            ];
            tiles.forEach(function (it, idx) {
                const tx = 800 + idx * 189;
                cv.roundRect(tx, 226, 177, 88, 12, t.panelTop);
                cv.strokeRoundRect(tx, 226, 177, 88, 12, 1, t.panelEdge);
                cv.text(it[0], tx + 16, 254, 17, t.dim, { font: 'bold', literal: true });
                cv.text(it[1] + (it[2] ? ' ' + it[2] : ''), tx + 16, 294, 28, it[3], { font: 'bold', literal: true });
            });

            // DPF Soot Card (clickable -> opens DPF tab)
            const dpf = ds && ds.dpf ? ds.dpf : null;
            const db = dpfBadgeInfo(dpf, t);
            const sootVal = dpf && G.isNum(dpf.sootG) ? dpf.sootG : null;
            const sootMax = DPF_SOOT_MAX_G;
            const sootPct = sootVal !== null ? G.clamp(sootVal / sootMax, 0, 1) : 0;
            cv.roundRect(800, 328, 744, 86, 12, t.panelTop);
            cv.strokeRoundRect(800, 328, 744, 86, 12, 1, dpf && dpf.regenActive ? t.crit : t.panelEdge);
            cv.text(S.dpfHomeTitle, 818, 354, 17, t.dim, { font: 'bold', literal: true });
            const sootText = sootVal !== null ? (sootVal.toFixed(1) + ' / ' + sootMax + ' ' + S.gUnit) : '--';
            const sinceText = dpf && G.isNum(dpf.sinceKm) ? ('  ·  ' + Math.round(dpf.sinceKm) + ' ' + S.km + ' ' + S.dpfAfterRegen) : '';
            cv.text(sootText + sinceText, 818, 384, 22, t.text, { font: 'bold', literal: true });
            G.pill(cv, t, 1344, 338, 184, 28, db.text, { color: db.color, size: 15 });
            cv.roundRect(818, 396, 710, 8, 4, t.track);
            if (sootPct > 0) cv.roundRect(818, 396, Math.max(10, Math.round(710 * sootPct)), 8, 4, db.color);
            if (cv.target) {
                cv.target(800, 328, 744, 86, function () {
                    page = 1;
                    diesel.setView('dpf');
                    render();
                }, 'ov_dpf_card', 12);
            }

            // Faults & Sync footer
            const flt = scanner.snapshot();
            const fActive = flt ? (flt.activeCount || 0) : 0;
            const fTotal = flt ? (flt.totalCount || 0) : 0;
            const fMem = flt ? (typeof flt.memoryCount === 'number' ? flt.memoryCount : Math.max(0, fTotal - fActive)) : 0;
            const fText = flt
                ? (S.faultsShort + ': ' + fActive + ' / ' + fTotal + (fMem > 0 ? ' (' + S.filterMemory.toLowerCase() + ': ' + fMem + ')' : ''))
                : (S.faultsShort + ': --');
            cv.text(fText, 800, 446, 22, fActive > 0 ? t.crit : (fTotal > 0 ? t.warn : GO), { font: 'bold', literal: true });

            const qText = cloud.queue.length ? ' · ' + S.queue + ': ' + cloud.queue.length : '';
            cv.text((cloud.lastSyncAt ? S.lastSync + ': ' + fmtRelTime(cloud.lastSyncAt, isRu) : S.neverSynced) + qText, 800, 478, 19, t.dim);
            G.button(cv, t, 1320, 430, 224, 52, S.syncNow, function () {
                bgd.runSync(true).then(render);
            }, { key: 'sync_ov' });
        }

        function renderDpf(cv, t, ds) {
            const dpf = ds && ds.dpf ? ds.dpf : {};
            const db = dpfBadgeInfo(dpf, t);

            // Panel 1: Load & life
            G.panel(cv, t, 24, 58, 504, 396, S.dpfLoadTitle);
            cv.text(S.dpfSootMeas, 48, 128, 19, t.dim, { font: 'bold', literal: true });
            const sw = cv.text(fmtNum(dpf.sootG, 1), 48, 194, 62, db.color, { font: 'num', literal: true });
            cv.text(S.gUnit + ' / ' + DPF_SOOT_MAX_G + ' ' + S.gUnit, 58 + sw, 194, 22, t.dim, { font: 'bold', literal: true });
            const sPct = G.isNum(dpf.sootG) ? G.clamp(dpf.sootG / DPF_SOOT_MAX_G, 0, 1) : 0;
            cv.roundRect(48, 212, 456, 14, 7, t.track);
            if (sPct > 0) cv.roundRect(48, 212, Math.max(12, Math.round(456 * sPct)), 14, 7, db.color);

            drawKvRow(cv, t, 48, 268, 456, S.dpfSootSim, G.isNum(dpf.sootSimG) ? dpf.sootSimG.toFixed(1) + ' ' + S.gUnit : '--');
            drawKvRow(cv, t, 48, 314, 456, S.dpfSootDiff, G.isNum(dpf.sootDiffG) ? dpf.sootDiffG.toFixed(1) + ' ' + S.gUnit : '--');
            const ashColor = G.isNum(dpf.ashG) && dpf.ashG >= 50 ? t.warn : (G.isNum(dpf.ashG) && dpf.ashG >= 60 ? t.crit : t.text);
            drawKvRow(cv, t, 48, 360, 456, S.dpfAsh, G.isNum(dpf.ashG) ? dpf.ashG.toFixed(1) + ' / 60 ' + S.gUnit : '--', ashColor);
            const aPct = G.isNum(dpf.ashG) ? G.clamp(dpf.ashG / 60, 0, 1) : 0;
            cv.roundRect(48, 382, 456, 8, 4, t.track);
            if (aPct > 0) cv.roundRect(48, 382, Math.max(8, Math.round(456 * aPct)), 8, 4, ashColor === t.text ? CYAN : ashColor);
            drawKvRow(cv, t, 48, 424, 456, S.dpfCbs, G.isNum(dpf.cbsKm) ? Math.round(dpf.cbsKm) + ' ' + S.km : '--');

            // Panel 2: Regeneration
            G.panel(cv, t, 548, 58, 504, 396, S.dpfRegenTitle);
            G.pill(cv, t, 856, 72, 174, 32, db.text, { color: db.color, size: 16 });
            const stMap = { idle: S.dpfStateIdle, requested: S.dpfStateReq, active: S.dpfStateAct, blocked: S.dpfStateBlk };
            const stText = stMap[dpf.regenState] || S.dpfStateIdle;
            drawKvRow(cv, t, 572, 152, 456, S.dpfState, stText, db.color);
            drawKvRow(cv, t, 572, 212, 456, S.dpfSinceKm, G.isNum(dpf.sinceKm) ? Math.round(dpf.sinceKm) + ' ' + S.km : '--');
            drawKvRow(cv, t, 572, 272, 456, S.dpfSinceHrs, G.isNum(dpf.sinceHours) ? dpf.sinceHours.toFixed(1) + ' ' + S.hUnit : '--');
            drawKvRow(cv, t, 572, 332, 456, S.dpfAvgInt, G.isNum(dpf.avgIntervalKm) ? Math.round(dpf.avgIntervalKm) + ' ' + S.km : '--');
            drawKvRow(cv, t, 572, 392, 456, S.dpfCount, G.isNum(dpf.regenCount) ? String(Math.round(dpf.regenCount)) : '--');

            // Panel 3: Temperatures & pressure
            G.panel(cv, t, 1072, 58, 504, 396, S.dpfTempTitle);
            G.button(cv, t, 1412, 68, 146, 36, S.refreshNow, function () {
                diesel.refreshNow('dpf').then(render);
            }, { key: 'dpf_refresh' });
            const catCol = G.isNum(dpf.egtCatC) && dpf.egtCatC >= 540 ? t.warn : t.text;
            const dpfTCol = G.isNum(dpf.egtDpfC) && dpf.egtDpfC >= 520 ? t.crit : t.text;
            drawKvRow(cv, t, 1096, 152, 456, S.dpfEgtCat, G.isNum(dpf.egtCatC) ? Math.round(dpf.egtCatC) + ' °C' : '--', catCol);
            drawKvRow(cv, t, 1096, 224, 456, S.dpfEgtDpf, G.isNum(dpf.egtDpfC) ? Math.round(dpf.egtDpfC) + ' °C' : '--', dpfTCol);
            const diffCol = G.isNum(dpf.diffHpa) && dpf.diffHpa >= 120 ? t.crit : (G.isNum(dpf.diffHpa) && dpf.diffHpa >= 50 ? t.warn : t.text);
            drawKvRow(cv, t, 1096, 296, 456, S.dpfDiffP, G.isNum(dpf.diffHpa) ? Math.round(dpf.diffHpa) + ' ' + S.hpa : '--', diffCol);
            drawKvRow(cv, t, 1096, 368, 456, S.dpfBackP, G.isNum(dpf.backHpa) ? Math.round(dpf.backHpa) + ' ' + S.hpa : '--');

            // Bottom alert / ISTA tolerance strip
            const footBg = dpf.regenActive ? withAlpha(t.crit, 0.22) : t.panelTop;
            const footEdge = dpf.regenActive ? t.crit : t.panelEdge;
            cv.roundRect(24, 466, 1552, 38, 10, footBg);
            cv.strokeRoundRect(24, 466, 1552, 38, 10, 1, footEdge);
            const footTxt = dpf.regenActive ? S.dpfRegenAlert : S.dpfTolNote;
            cv.text(footTxt, 44, 491, 18, dpf.regenActive ? t.crit : t.dim, { font: dpf.regenActive ? 'bold' : 'label', literal: true });
            const meta = ds && ds.demo ? S.demo : (ds && ds.updatedAt ? (ds.cached ? S.diagCache + ' · ' : '') + fmtRelTime(ds.updatedAt, isRu) : S.noDataYet);
            cv.text(meta, 1556, 491, 17, ds && ds.demo ? t.warn : t.dim, { align: 'right', literal: true });
        }

        function drawTolBar(cv, t, text) {
            cv.roundRect(52, 456, 1496, 36, 8, t.panelTop);
            cv.strokeRoundRect(52, 456, 1496, 36, 8, 1, t.panelEdge);
            cv.text(fitText(cv, text, 17, 1460, { literal: true }), 70, 480, 17, t.dim, { literal: true });
        }

        function renderDiagB47(cv, t, b47) {
            const inj = Array.isArray(b47.injMg) ? b47.injMg : [null, null, null, null];
            for (let i = 0; i < 4; i++) {
                const x = 52 + i * 380;
                const val = inj[i];
                const abs = G.isNum(val) ? Math.abs(val) : null;
                const col = abs === null ? t.dim : (abs > 3.0 ? t.crit : (abs > 1.5 ? t.warn : GO));
                cv.roundRect(x, 128, 356, 148, 12, t.panelTop);
                cv.strokeRoundRect(x, 128, 356, 148, 12, 1, abs !== null && abs > 1.5 ? col : t.panelEdge);
                cv.text(S.cylShort + ' ' + (i + 1), x + 22, 162, 20, t.dim, { font: 'bold', literal: true });
                cv.text(fmtSigned(val, 2), x + 22, 224, 48, col, { font: 'num', literal: true });
                cv.text(S.mgStroke, x + 334, 224, 19, t.dim, { align: 'right', literal: true });
                // Deviation bar centred at 0 (-5..+5 mg/stroke)
                const bx = x + 22, bw = 312, by = 248;
                cv.roundRect(bx, by, bw, 8, 4, t.track);
                cv.fillRect(bx + bw / 2 - 1, by - 3, 2, 14, withAlpha('#ffffff', 0.45));
                if (G.isNum(val)) {
                    const frac = G.clamp(val / 5.0, -1, 1);
                    const len = Math.max(4, Math.abs(frac) * (bw / 2));
                    cv.roundRect(frac >= 0 ? bx + bw / 2 : bx + bw / 2 - len, by, len, 8, 4, col);
                }
            }

            const railStr = (G.isNum(b47.railActBar) ? Math.round(b47.railActBar) : '--') + ' / ' + (G.isNum(b47.railTgtBar) ? Math.round(b47.railTgtBar) : '--');
            const boostStr = (G.isNum(b47.boostActBar) ? b47.boostActBar.toFixed(2) : '--') + ' / ' + (G.isNum(b47.boostTgtBar) ? b47.boostTgtBar.toFixed(2) : '--');
            const swirlStr = (G.isNum(b47.swirlActPct) ? Math.round(b47.swirlActPct) : '--') + '% / ' + (G.isNum(b47.egrActPct) ? Math.round(b47.egrActPct) : '--') + '%';
            const oilStr = G.isNum(b47.oilPressBar) ? b47.oilPressBar.toFixed(2) : '--';
            const oilCol = G.isNum(b47.oilPressBar) && b47.oilPressBar < 1.2 ? t.crit : t.text;
            const cards = [
                [S.b47Rail, railStr, S.bar + ' (' + S.b47ActTgt + ')', t.text],
                [S.b47Boost, boostStr, S.bar + ' (' + S.b47ActTgt + ')', t.text],
                [S.b47SwirlEgr, swirlStr, 'VSwVlv / EGRVlv', t.text],
                [S.b47Oil, oilStr, S.bar + ' (0x42B9)', oilCol],
            ];
            cards.forEach(function (c, i) {
                const x = 52 + i * 380;
                cv.roundRect(x, 294, 356, 144, 12, t.panelTop);
                cv.strokeRoundRect(x, 294, 356, 144, 12, 1, t.panelEdge);
                cv.text(c[0], x + 22, 328, 18, t.dim, { font: 'bold', literal: true });
                cv.text(c[1], x + 22, 386, 36, c[3], { font: 'bold', literal: true });
                cv.text(c[2], x + 22, 420, 17, t.dim, { literal: true });
            });

            drawTolBar(cv, t, S.b47TolNote);
        }

        function renderDiagIbs(cv, t, ibs) {
            // Left card: SOH + SOC + Capacity
            cv.roundRect(52, 128, 732, 310, 14, t.panelTop);
            cv.strokeRoundRect(52, 128, 732, 310, 14, 1, t.panelEdge);
            const sohCol = !G.isNum(ibs.sohPct) ? t.dim : (ibs.sohPct < 70 ? t.crit : (ibs.sohPct < 80 ? t.warn : GO));
            cv.text(S.ibsSoh, 80, 168, 20, t.dim, { font: 'bold', literal: true });
            const sw = cv.text(G.isNum(ibs.sohPct) ? String(Math.round(ibs.sohPct)) : '--', 80, 248, 72, sohCol, { font: 'num', literal: true });
            cv.text('%', 90 + sw, 248, 30, t.dim, { font: 'bold', literal: true });
            const sPct = G.isNum(ibs.sohPct) ? G.clamp(ibs.sohPct / 100, 0, 1) : 0;
            cv.roundRect(80, 268, 676, 16, 8, t.track);
            if (sPct > 0) cv.roundRect(80, 268, Math.max(12, Math.round(676 * sPct)), 16, 8, sohCol);

            // SOC & Capacity mini tiles
            cv.roundRect(80, 308, 326, 108, 12, t.bg);
            cv.strokeRoundRect(80, 308, 326, 108, 12, 1, t.panelEdge);
            cv.text(S.ibsSoc, 102, 340, 18, t.dim, { font: 'bold', literal: true });
            const socCol = G.isNum(ibs.socPct) && ibs.socPct < 50 ? t.warn : GO;
            cv.text(G.isNum(ibs.socPct) ? Math.round(ibs.socPct) + ' %' : '--', 102, 392, 38, socCol, { font: 'bold', literal: true });

            cv.roundRect(430, 308, 326, 108, 12, t.bg);
            cv.strokeRoundRect(430, 308, 326, 108, 12, 1, t.panelEdge);
            cv.text(S.ibsCap, 452, 340, 18, t.dim, { font: 'bold', literal: true });
            const capStr = (G.isNum(ibs.capActAh) ? Math.round(ibs.capActAh) : '--') + ' / ' + (G.isNum(ibs.capNomAh) ? Math.round(ibs.capNomAh) : '--') + ' ' + S.ah;
            cv.text(capStr, 452, 392, 34, t.text, { font: 'bold', literal: true });

            // Right card: Live V/A/T, Crank drop + context, Sleep current
            cv.roundRect(816, 128, 732, 310, 14, t.panelTop);
            cv.strokeRoundRect(816, 128, 732, 310, 14, 1, t.panelEdge);
            let currPart = '--';
            if (G.isNum(ibs.currentA)) {
                const dir = ibs.currentA < -0.2 ? ' ' + S.ibsChg : (ibs.currentA > 0.2 ? ' ' + S.ibsDis : '');
                currPart = fmtSigned(ibs.currentA, 1) + ' ' + S.aUnit + dir;
            }
            const vcStr = (G.isNum(ibs.voltageV) ? ibs.voltageV.toFixed(2) + ' ' + S.vUnit : '--') + '  ·  ' + currPart;
            drawKvRow(cv, t, 844, 176, 676, S.ibsVoltCurr, vcStr);
            drawKvRow(cv, t, 844, 226, 676, S.ibsTemp, G.isNum(ibs.tempC) ? Math.round(ibs.tempC) + ' °C' : '--');
            const crankStr = (G.isNum(ibs.crankLastV) ? ibs.crankLastV.toFixed(1) : '--') + ' / ' + (G.isNum(ibs.crankWorstV) ? ibs.crankWorstV.toFixed(1) : '--') + ' ' + S.vUnit;
            const crankCol = G.isNum(ibs.crankLastV) && ibs.crankLastV < 9.6 ? t.crit : t.text;
            drawKvRow(cv, t, 844, 276, 676, S.ibsCrank, crankStr, crankCol);
            const fmtCtx = function (tp, km) {
                const parts = [];
                if (G.isNum(tp)) parts.push(fmtSigned(tp, 0) + '°C');
                if (G.isNum(km)) parts.push(Math.round(km) + ' ' + S.km);
                return parts.length ? parts.join(' ') : '--';
            };
            const ctxStr = fmtCtx(ibs.crankLastTempC, ibs.crankLastKm) + ' / ' + fmtCtx(ibs.crankWorstTempC, ibs.crankWorstKm);
            drawKvRow(cv, t, 844, 326, 676, S.ibsCrankCtx, fitText(cv, ctxStr, 20, 440, { font: 'bold', literal: true }));
            const sleepHigh = G.isNum(ibs.sleepMa) && ibs.sleepMa > 50;
            const sleepCol = !G.isNum(ibs.sleepMa) ? t.dim : (sleepHigh ? t.crit : GO);
            const sleepStr = G.isNum(ibs.sleepMa) ? Math.round(ibs.sleepMa) + ' ' + S.ma : '--';
            drawKvRow(cv, t, 844, 376, 676, S.ibsSleep, sleepStr, sleepCol);
            if (G.isNum(ibs.sleepMa)) {
                G.pill(cv, t, 844, 398, 178, 30, sleepHigh ? S.ibsHigh : S.ibsOk, { color: sleepCol, size: 16 });
            }

            drawTolBar(cv, t, S.ibsTolNote);
        }

        function renderDiagDrivetrain(cv, t, zf, xd) {
            // Left card: ZF 8HP individual packs A, B, C, D, E
            cv.roundRect(52, 126, 910, 314, 14, t.panelTop);
            cv.strokeRoundRect(52, 126, 910, 314, 14, 1, t.panelEdge);
            cv.text(S.zfTitle, 74, 162, 20, t.text, { font: 'bold', literal: true });
            const atfCol = G.isNum(zf.atfTempC) && zf.atfTempC >= 110 ? t.crit : (G.isNum(zf.atfTempC) && zf.atfTempC >= 50 ? GO : t.warn);
            const atfTxt = S.zfAtf + ': ' + (G.isNum(zf.atfTempC) ? Math.round(zf.atfTempC) + ' °C' : '--');
            G.pill(cv, t, 740, 138, 200, 32, atfTxt, { color: atfCol, size: 16 });

            const packs = Array.isArray(zf.packs) && zf.packs.length === 5 ? zf.packs : [];
            for (let i = 0; i < 5; i++) {
                const pk = packs[i] || { pack: PACKS[i], fillPressMbar: null, fillTimeMs: null, pressCount: null, timeCount: null };
                const px = 72 + i * 176;
                const pv = pk.fillPressMbar;
                const fv = pk.fillTimeMs;
                const pAbs = G.isNum(pv) ? Math.abs(pv) : null;
                const fAbs = G.isNum(fv) ? Math.abs(fv) : null;
                const pCol = pAbs === null ? t.dim : (pAbs > 250 ? t.crit : (pAbs > 150 ? t.warn : GO));
                const fCol = fAbs === null ? t.dim : (fAbs > 60 ? t.crit : (fAbs > 40 ? t.warn : GO));
                const borderCol = (pAbs !== null && pAbs > 250) || (fAbs !== null && fAbs > 60) ? t.crit
                    : ((pAbs !== null && pAbs > 150) || (fAbs !== null && fAbs > 40) ? t.warn : t.panelEdge);

                cv.roundRect(px, 182, 166, 240, 12, t.bg);
                cv.strokeRoundRect(px, 182, 166, 240, 12, 1, borderCol);
                cv.text(S.zfPack + ' ' + pk.pack, px + 83, 212, 19, CYAN, { align: 'center', font: 'bold', literal: true });
                cv.fillRect(px + 12, 224, 142, 1, withAlpha('#ffffff', 0.12));

                cv.text(S.zfPress, px + 83, 250, 16, t.dim, { align: 'center', literal: true });
                cv.text(fmtSigned(pv, 0), px + 83, 286, 32, pCol, { align: 'center', font: 'bold', literal: true });
                cv.text(S.mbar, px + 83, 306, 15, t.dim, { align: 'center', literal: true });
                cv.fillRect(px + 16, 316, 134, 1, withAlpha('#ffffff', 0.08));

                cv.text(S.zfFill, px + 83, 338, 16, t.dim, { align: 'center', literal: true });
                cv.text(fmtSigned(fv, 0), px + 83, 374, 32, fCol, { align: 'center', font: 'bold', literal: true });
                cv.text(S.msUnit, px + 83, 394, 15, t.dim, { align: 'center', literal: true });

                const cntStr = S.zfAdapt + ' ' + (G.isNum(pk.pressCount) ? pk.pressCount : '--') + '/' + (G.isNum(pk.timeCount) ? pk.timeCount : '--');
                cv.text(cntStr, px + 83, 414, 14, t.dim, { align: 'center', literal: true });
            }

            // Right card: xDrive Transfer Case
            cv.roundRect(984, 126, 564, 314, 14, t.panelTop);
            cv.strokeRoundRect(984, 126, 564, 314, 14, 1, t.panelEdge);
            cv.text(S.xdTitle, 1008, 162, 20, t.text, { font: 'bold', literal: true });
            const xdCalCol = xd.calOk === true ? GO : (xd.calOk === false ? t.crit : t.dim);
            const xdCalTxt = xd.calOk === true ? S.xdCalOk : (xd.calOk === false ? S.xdCalBad : '--');
            G.pill(cv, t, 1372, 138, 156, 32, xdCalTxt, { color: xdCalCol, size: 15 });

            const wAbs = G.isNum(xd.wearDeltaDeg) ? Math.abs(xd.wearDeltaDeg) : null;
            const wCol = wAbs === null ? t.dim : ((xd.calOk === false || wAbs > 12.0) ? t.crit : (wAbs > 7.0 ? t.warn : GO));
            drawKvRow(cv, t, 1008, 214, 516, S.xdWear, G.isNum(xd.wearDeltaDeg) ? fmtSigned(xd.wearDeltaDeg, 2) + '°' : '--', wCol);
            const angStr = (G.isNum(xd.curAngleDeg) ? xd.curAngleDeg.toFixed(1) + '°' : '--') + ' / ' + (G.isNum(xd.eolAngleDeg) ? xd.eolAngleDeg.toFixed(1) + '°' : '--');
            drawKvRow(cv, t, 1008, 266, 516, S.xdAngles, angStr);
            const xdTCol = G.isNum(xd.tempC) && xd.tempC >= 110 ? t.crit : t.text;
            drawKvRow(cv, t, 1008, 318, 516, S.xdTemp, G.isNum(xd.tempC) ? Math.round(xd.tempC) + ' °C' : '--', xdTCol);
            const tqStr = (G.isNum(xd.actTorqueNm) ? Math.round(xd.actTorqueNm) : '--') + ' / ' + (G.isNum(xd.tgtTorqueNm) ? Math.round(xd.tgtTorqueNm) : '--') + ' ' + S.nm;
            drawKvRow(cv, t, 1008, 370, 516, S.xdTorque, tqStr);
            const wkStr = (G.isNum(xd.oilWorkKwh) ? xd.oilWorkKwh.toFixed(1) : '--') + ' / ' + (G.isNum(xd.clutchWorkKwh) ? xd.clutchWorkKwh.toFixed(1) : '--') + ' ' + S.kwh;
            drawKvRow(cv, t, 1008, 422, 516, S.xdWork, wkStr);

            drawTolBar(cv, t, S.drvTolNote);
        }

        function renderDiagScr(cv, t, scr) {
            cv.roundRect(52, 128, 732, 310, 14, t.panelTop);
            cv.strokeRoundRect(52, 128, 732, 310, 14, 1, t.panelEdge);
            cv.text(S.scrTankTitle, 80, 166, 20, t.dim, { font: 'bold', literal: true });
            const hasPct = G.isNum(scr.levelPct);
            const hasVol = G.isNum(scr.volumeL);
            const lvCol = hasPct
                ? (scr.levelPct < 15 ? t.crit : (scr.levelPct < 30 ? t.warn : CYAN))
                : (hasVol ? (scr.volumeL < 2.5 ? t.crit : (scr.volumeL < 5.0 ? t.warn : CYAN)) : t.dim);
            const heroNum = hasPct ? String(Math.round(scr.levelPct)) : (hasVol ? scr.volumeL.toFixed(1) : '--');
            const heroUnit = hasPct ? '%' : (hasVol ? S.l : '%');
            const lw = cv.text(heroNum, 80, 240, 68, lvCol, { font: 'num', literal: true });
            cv.text(heroUnit, 90 + lw, 240, 28, t.dim, { font: 'bold', literal: true });
            const lPct = hasPct ? G.clamp(scr.levelPct / 100, 0, 1) : (hasVol ? G.clamp(scr.volumeL / 15, 0, 1) : 0);
            cv.roundRect(80, 258, 676, 14, 7, t.track);
            if (lPct > 0) cv.roundRect(80, 258, Math.max(12, Math.round(676 * lPct)), 14, 7, lvCol);
            drawKvRow(cv, t, 80, 312, 676, S.scrVol, G.isNum(scr.volumeL) ? scr.volumeL.toFixed(1) + ' ' + S.l : '--');
            drawKvRow(cv, t, 80, 364, 676, S.scrRange, G.isNum(scr.rangeKm) ? Math.round(scr.rangeKm) + ' ' + S.km : '--');
            drawKvRow(cv, t, 80, 416, 676, S.scrTemp, G.isNum(scr.tankTempC) ? Math.round(scr.tankTempC) + ' °C' : '--');

            cv.roundRect(816, 128, 732, 310, 14, t.panelTop);
            cv.strokeRoundRect(816, 128, 732, 310, 14, 1, t.panelEdge);
            cv.text(S.scrNoxTitle, 844, 166, 20, t.dim, { font: 'bold', literal: true });
            drawKvRow(cv, t, 844, 224, 676, S.scrNoxUp, G.isNum(scr.noxUpPpm) ? Math.round(scr.noxUpPpm) + ' ppm' : '--');
            drawKvRow(cv, t, 844, 286, 676, S.scrNoxDown, G.isNum(scr.noxDownPpm) ? Math.round(scr.noxDownPpm) + ' ppm' : '--');
            drawKvRow(cv, t, 844, 348, 676, S.scrNh3, G.isNum(scr.nh3G) ? scr.nh3G.toFixed(2) + ' ' + S.gUnit : '--');
            drawKvRow(cv, t, 844, 410, 676, S.scrEgt, G.isNum(scr.egtScrC) ? Math.round(scr.egtScrC) + ' °C' : '--');

            drawTolBar(cv, t, S.scrTolNote);
        }

        function renderDiagnostics(cv, t, ds) {
            G.panel(cv, t, 24, 58, 1552, 446, S.diagTitle);
            const scrPresent = !!(ds && ds.scr && ds.scr.present);
            if (diagSub === 'scr' && !scrPresent) {
                diagSub = 'b47';
                diesel.setView('b47');
            }
            const segItems = [
                { key: 'diag_b47', label: S.diagSubB47, on: diagSub === 'b47', run: function () { diagSub = 'b47'; diesel.setView('b47'); render(); } },
                { key: 'diag_ibs', label: S.diagSubIbs, on: diagSub === 'ibs', run: function () { diagSub = 'ibs'; diesel.setView('ibs'); render(); } },
                { key: 'diag_drv', label: S.diagSubDrv, on: diagSub === 'drivetrain', run: function () { diagSub = 'drivetrain'; diesel.setView('drivetrain'); render(); } },
            ];
            if (scrPresent) {
                segItems.push({ key: 'diag_scr', label: S.diagSubScr, on: diagSub === 'scr', run: function () { diagSub = 'scr'; diesel.setView('scr'); render(); } });
            }
            G.segment(cv, t, 316, 68, scrPresent ? 856 : 660, 40, segItems);

            const meta = ds && ds.demo ? S.demo : (ds && ds.updatedAt ? (ds.cached ? S.diagCache + ' · ' : '') + fmtRelTime(ds.updatedAt, isRu) : '');
            if (meta) cv.text(meta, 1378, 95, 17, ds && ds.demo ? t.warn : t.dim, { align: 'right', literal: true });
            G.button(cv, t, 1394, 68, 154, 40, S.refreshNow, function () {
                diesel.refreshNow(diagSub).then(render);
            }, { key: 'diag_refresh' });

            if (diagSub === 'b47') renderDiagB47(cv, t, ds && ds.b47 ? ds.b47 : {});
            else if (diagSub === 'ibs') renderDiagIbs(cv, t, ds && ds.ibs ? ds.ibs : {});
            else if (diagSub === 'drivetrain') renderDiagDrivetrain(cv, t, ds && ds.zf8hp ? ds.zf8hp : {}, ds && ds.xdrive ? ds.xdrive : {});
            else renderDiagScr(cv, t, ds && ds.scr ? ds.scr : {});
        }

        function renderTyresCbs(cv, t, d) {
            G.panel(cv, t, 24, 58, 720, 446, S.tyresTitle);
            TYRES.forEach(function (k, idx) {
                const col = idx % 2;
                const row = Math.floor(idx / 2);
                const x = 52 + col * 340;
                const y = 114 + row * 188;
                const info = d.tyres && d.tyres[k] ? d.tyres[k] : {};
                const low = G.isNum(info.pressure) && G.isNum(info.target) && info.pressure < info.target - 0.2;
                const crit = G.isNum(info.pressure) && G.isNum(info.target) && info.pressure < info.target - 0.4;
                cv.roundRect(x, y, 322, 166, 14, t.panelTop);
                cv.strokeRoundRect(x, y, 322, 166, 14, crit ? 2 : 1, crit ? t.crit : (low ? t.warn : t.panelEdge));
                cv.text(S.tyreNames[k], x + 20, y + 36, 20, t.dim, { font: 'bold', literal: true });
                const pv = G.isNum(info.pressure) ? info.pressure.toFixed(2) : '--';
                cv.text(pv, x + 20, y + 102, 52, crit ? t.crit : (low ? t.warn : t.text), { font: 'num', literal: true });
                cv.text(S.bar, x + 190, y + 102, 22, t.dim, { font: 'bold', literal: true });
                const tg = G.isNum(info.target) ? info.target.toFixed(2) + ' ' + S.bar : '--';
                const tp = G.isNum(info.temp) ? ' · ' + Math.round(info.temp) + '°C' : '';
                cv.text(S.norm + ' ' + tg + tp, x + 20, y + 142, 20, t.dim, { literal: true });
            });

            G.panel(cv, t, 768, 58, 808, 446, S.cbsTitle);
            const cbs = Array.isArray(d.cbs) ? d.cbs : [];
            if (!cbs.length) {
                cv.text(S.cbsEmpty, 800, 180, 26, t.dim, { font: 'bold' });
                return;
            }
            cbs.slice(0, 6).forEach(function (item, idx) {
                const y = 112 + idx * 62;
                cv.roundRect(796, y, 752, 52, 10, t.panelTop);
                cv.strokeRoundRect(796, y, 752, 52, 10, 1, t.panelEdge);
                cv.text(safeText(item.name, 30), 816, y + 34, 22, t.text, { font: 'bold', literal: true });
                const meta = [item.way, item.date].filter(Boolean).join(' · ');
                cv.text(safeText(meta, 24), 1370, y + 34, 20, t.dim, { align: 'right', literal: true });
                const pText = item.colour === 1 ? S.cbsDue : (item.colour === 2 || item.colour === 4 ? S.cbsSoon : S.cbsOk);
                const pCol = item.colour === 1 ? t.crit : (item.colour === 2 || item.colour === 4 ? t.warn : GO);
                G.pill(cv, t, 1396, y + 10, 134, 32, pText, { color: pCol, size: 17 });
            });
        }

        function getFilteredFaults(flt) {
            const items = flt && Array.isArray(flt.items) ? flt.items : [];
            if (faultFilter === 'active') return items.filter(function (f) { return !!f.active; });
            if (faultFilter === 'memory') return items.filter(function (f) { return !f.active; });
            return items;
        }

        function renderFaults(cv, t) {
            G.panel(cv, t, 24, 58, 1552, 446, S.faultsTitle);
            const flt = scanner.snapshot();
            const ecus = flt ? (flt.ecuCount || 0) : (scanner.busy ? scanner.replies : 0);
            const allItems = flt && Array.isArray(flt.items) ? flt.items : [];
            const active = flt ? (typeof flt.activeCount === 'number' ? flt.activeCount : allItems.filter(function (x) { return !!x.active; }).length) : 0;
            const total = flt ? (typeof flt.totalCount === 'number' ? flt.totalCount : allItems.length) : 0;
            const memory = flt ? (typeof flt.memoryCount === 'number' ? flt.memoryCount : Math.max(0, total - active)) : 0;
            const btnLabel = scanner.busy ? S.scanning : S.scanNow;

            G.button(cv, t, 250, 68, 206, 40, btnLabel, function () {
                if (scanner.busy) return;
                diesel.pauseForScanner();
                scanner.scan({ demo: settings.get('demo'), onProgress: render }).then(function () {
                    faultOffset = 0;
                    render();
                    bgd.runSync(true).then(render);
                });
            }, { key: 'scan_btn' });

            G.segment(cv, t, 472, 68, 556, 40, [
                {
                    key: 'flt_all',
                    label: S.filterAll + ' (' + total + ')',
                    on: faultFilter === 'all',
                    run: function () { faultFilter = 'all'; faultOffset = 0; render(); },
                },
                {
                    key: 'flt_active',
                    label: S.filterActive + ' (' + active + ')',
                    on: faultFilter === 'active',
                    run: function () { faultFilter = 'active'; faultOffset = 0; render(); },
                },
                {
                    key: 'flt_memory',
                    label: S.filterMemory + ' (' + memory + ')',
                    on: faultFilter === 'memory',
                    run: function () { faultFilter = 'memory'; faultOffset = 0; render(); },
                },
            ]);

            cv.text(S.ecus + ': ' + ecus + '  ·  ' + S.activeShort + ': ' + active + '  ·  ' + S.inMemoryShort + ': ' + memory, 1548, 95, 20, active > 0 ? t.crit : t.dim, { font: 'bold', align: 'right', literal: true });

            if (!flt) {
                cv.text(S.scanEmpty, 54, 250, 28, t.dim, { font: 'bold' });
                cv.text(S.scanHint, 54, 476, 18, t.dim, { literal: true });
                return;
            }
            const items = getFilteredFaults(flt);
            if (!items.length) {
                const emptyMsg = faultFilter === 'active' ? S.scanNoActive : (faultFilter === 'memory' ? S.scanNoMemory : S.scanOk);
                cv.text(emptyMsg, 54, 250, 30, GO, { font: 'bold', literal: true });
                cv.text(S.scanHint, 54, 476, 18, t.dim, { literal: true });
                return;
            }
            const perPage = 5;
            const totalPages = Math.max(1, Math.ceil(items.length / perPage));
            if (faultOffset >= items.length) faultOffset = (totalPages - 1) * perPage;
            if (faultOffset < 0) faultOffset = 0;
            const curPage = Math.floor(faultOffset / perPage) + 1;
            const slice = items.slice(faultOffset, faultOffset + perPage);
            slice.forEach(function (f, idx) {
                const y = 126 + idx * 62;
                const isAct = !!f.active;
                const isPend = !isAct && !!f.pending;
                const pillLabel = isAct ? (f.state === 'lamp' ? S.lamp : S.active) : (isPend ? S.pending : S.inMemory);
                const pillCol = isAct ? t.crit : (isPend ? t.warn : t.dim);
                const strokeCol = isAct ? withAlpha(t.crit, 0.65) : (isPend ? withAlpha(t.warn, 0.45) : t.panelEdge);

                cv.roundRect(52, y, 1496, 54, 10, t.panelTop);
                cv.strokeRoundRect(52, y, 1496, 54, 10, 1, strokeCol);
                G.pill(cv, t, 64, y + 11, 154, 32, pillLabel, { color: pillCol, size: 16 });
                cv.text(f.code, 236, y + 35, 22, t.text, { font: 'bold', literal: true });
                const ecuLabel = fitText(cv, safeText(f.ecu || '', 32), 20, 260, { font: 'bold', literal: true });
                cv.text(ecuLabel, 356, y + 35, 20, CYAN, { font: 'bold', literal: true });
                const descRaw = safeText((isRu ? f.textRu : f.textEn) || f.textEn || S.noDesc, 110);
                const desc = fitText(cv, descRaw, 20, 1532 - 632, { literal: true });
                cv.text(desc, 632, y + 35, 20, isAct ? t.text : t.dim, { literal: true });
            });

            cv.text(S.scanHint, 54, 476, 18, t.dim, { literal: true });
            if (items.length > perPage) {
                const trackY = 126;
                const trackH = 302;
                const barH = Math.max(40, Math.round(trackH * (perPage / items.length)));
                const barY = trackY + Math.round((trackH - barH) * (faultOffset / Math.max(1, items.length - perPage)));
                cv.roundRect(1560, barY, 6, barH, 3, withAlpha(t.text, 0.3));
                cv.scroll = { y: 122, bar: { x: 1560, y: barY, w: 6, h: barH } };

                cv.text(S.pageOf + ' ' + curPage + ' / ' + totalPages, 1294, 476, 19, t.dim, { align: 'right', font: 'bold', literal: true });
                G.button(cv, t, 1312, 448, 108, 40, '<', function () {
                    faultOffset = Math.max(0, faultOffset - perPage);
                    render();
                }, { key: 'flt_prev', glyph: 'left' });
                G.button(cv, t, 1432, 448, 108, 40, '>', function () {
                    faultOffset = faultOffset + perPage < items.length ? faultOffset + perPage : 0;
                    render();
                }, { key: 'flt_next', glyph: 'right' });
            }
        }

        function renderPwa(cv, t) {
            G.panel(cv, t, 24, 58, 1552, 446, S.pwaTitle);
            // Draw crisp QR code with white quiet zone
            const q = getQr();
            const qBox = 340;
            const quiet = 4;
            const totalMods = q.size + quiet * 2;
            const modPx = Math.floor(qBox / totalMods);
            const drawSize = modPx * totalMods;
            const qx = 64 + Math.floor((qBox - drawSize) / 2);
            const qy = 122 + Math.floor((qBox - drawSize) / 2);
            cv.roundRect(qx - 8, qy - 8, drawSize + 16, drawSize + 16, 12, '#ffffff');
            for (let yy = 0; yy < q.size; yy++) {
                for (let xx = 0; xx < q.size; xx++) {
                    if (q.get(xx, yy)) {
                        cv.fillRect(qx + (xx + quiet) * modPx, qy + (yy + quiet) * modPx, modPx, modPx, '#0a0f1a');
                    }
                }
            }

            // Instructions & link status
            const rx = 456;
            const sb = syncBadge(t);
            cv.text(S.pwaStatus, rx, 146, 20, t.dim, { font: 'bold', literal: true });
            G.pill(cv, t, rx, 160, 184, 36, sb.text, { color: sb.color, size: 17 });
            cv.text(cloud.paired ? S.pwaPaired : S.pwaUnpaired, rx + 202, 186, 24, cloud.paired ? GO : t.text, { font: 'bold', literal: true });

            cv.text(S.pwaHelp1, rx, 246, 24, t.text, { literal: true });
            cv.text(S.pwaHelp2, rx, 286, 24, t.text, { literal: true });
            cv.text(S.pwaHelp3, rx, 326, 24, t.text, { literal: true });

            cv.text(S.serverLabel + ': ' + cloud.endpoint.host + '  (ID ' + cloud.auth.deviceId + ')', rx, 382, 20, t.dim, { literal: true });
            if (cloud.lastError) {
                cv.text(S.lastErr + ': ' + safeText(cloud.lastError, 42), rx, 412, 20, t.warn, { literal: true });
            }

            G.button(cv, t, rx, 434, 240, 50, S.syncNow, function () {
                bgd.runSync(true).then(render);
            }, { key: 'pwa_sync' });

            if (armedRotate && Date.now() - armedRotate > 5000) armedRotate = 0;
            G.button(cv, t, rx + 260, 434, 240, 50, armedRotate ? (isRu ? 'Подтвердить?' : 'Confirm?') : S.newQr, function () {
                if (!armedRotate) { armedRotate = Date.now(); return render(); }
                armedRotate = 0;
                cloud.rotateAuth();
                qrCacheKey = '';
                render();
            }, { key: 'pwa_rot' });
        }

        function render() {
            const t = ctx.theme();
            const d = currentData();
            const ds = diesel.snapshot(useDemo());
            const cv = ctx.canvas(W, H).clear(t.bg);
            const badges = d.demo ? [{ text: S.demo, color: t.warn }] : [syncBadge(t)];
            G.frame(cv, t, S.tabs, page, badges);
            if (page === 0) renderOverview(cv, t, d, ds);
            else if (page === 1) renderDpf(cv, t, ds);
            else if (page === 2) renderDiagnostics(cv, t, ds);
            else if (page === 3) renderTyresCbs(cv, t, d);
            else if (page === 4) renderFaults(cv, t);
            else renderPwa(cv, t);
            return ui.image('MAIN_GFX', cv);
        }

        /* ---------------- Home-screen widget ---------------- */
        const wcan = {};
        const wtext = {};
        function renderWidget(inst) {
            const d = currentData();
            const ds = diesel.snapshot(useDemo());
            const dpf = ds && ds.dpf ? ds.dpf : null;
            const w = cloud.weather;
            const flt = scanner.snapshot();
            const activeF = flt ? flt.activeCount : 0;
            const tempStr = w && w.available && G.isNum(w.temp) ? Math.round(w.temp) + '°' : '--°';
            const rangeStr = G.isNum(d.rangeKm) ? Math.round(d.rangeKm) + ' ' + S.km : '--';
            const socStr = G.isNum(d.soc12) ? Math.round(d.soc12) + '%' : '--';
            const dpfStr = dpf && dpf.regenActive ? S.dpfRegen : (dpf && G.isNum(dpf.sootG) ? dpf.sootG.toFixed(1) + ' ' + S.gUnit : '--');
            const stLabel = cloud.paired ? S.widgetOnline : S.widgetOffline;

            if (inst && !inst.big) {
                const cells = {
                    Title: ['My BMW', 'Text'],
                    TextRecordings: [tempStr + '  ' + S.widgetRange + ' ' + rangeStr, 'Text'],
                    TextCam: [S.widgetDpf + ' ' + dpfStr + '  ' + S.widgetErr + ' ' + activeF, 'Text'],
                    ProgressbarVisible: [false, 'Bool'],
                    TimeElapsed: [stLabel, 'Text'],
                    TimeRemaining: ['', 'Text'],
                };
                const prev = wtext[inst.spawnId] || (wtext[inst.spawnId] = {});
                Object.keys(cells).forEach(function (k) {
                    const v = JSON.stringify(cells[k][0]);
                    if (prev[k] === v) return;
                    prev[k] = v;
                    ctx.widget.set(inst.spawnId, k, cells[k][0], cells[k][1]);
                });
            }

            const sw0 = ctx.spec.startWidget || {};
            const sz = sw0.size || [384, 256];
            const key = sz[0] + 'x' + sz[1];
            const cv = (wcan[key] = wcan[key] || new ScaledCanvas(sz[0], sz[1], sw0.scale || 1)).clear([0, 0, 0, 0]);
            const t = ctx.theme();
            const x0 = 36, x1 = sz[0] - 36;
            cv.roundRect(14, 24, sz[0] - 28, sz[1] - 48, 18, withAlpha('#0a0f1a', 0.65));
            cv.strokeRoundRect(14, 24, sz[0] - 28, sz[1] - 48, 18, 1, t.panelEdge);
            cv.text('MY BMW', x0, 62, 18, CYAN, { font: 'bold', spacing: 0.4, literal: true });
            cv.text(stLabel.toUpperCase(), x1, 62, 16, cloud.paired ? GO : t.dim, { font: 'bold', align: 'right', literal: true });
            cv.text(tempStr, x0, 134, 64, t.text, { font: 'num', literal: true });
            cv.text(w && w.available ? safeText(isRu ? w.descRu : w.descEn, 14) : S.widgetWeather, x1, 108, 18, t.dim, { align: 'right', literal: true });
            cv.text(w && w.cityName ? safeText(w.cityName, 16) : '', x1, 134, 18, t.text, { align: 'right', font: 'bold', literal: true });
            cv.text(S.widgetRange + ': ' + rangeStr, x0, 182, 20, t.text, { font: 'bold', literal: true });
            cv.text(S.widgetBat + ': ' + socStr, x1, 182, 20, GO, { align: 'right', font: 'bold', literal: true });
            cv.text(S.widgetErr + ': ' + activeF, x0, 212, 18, activeF > 0 ? t.crit : t.dim, { font: 'bold', literal: true });
            cv.text(S.widgetDpf + ': ' + dpfStr, x1, 212, 18, dpf && dpf.regenActive ? t.crit : (dpf && G.isNum(dpf.sootG) && dpf.sootG >= DPF_SOOT_SOON_G ? t.warn : CYAN), { align: 'right', font: 'bold', literal: true });
            return cv.canvas;
        }

        if (ctx.widget) {
            ctx.widget.loop(1, renderWidget);
        }
        if (ctx.onTab) {
            ctx.onTab(function (i) {
                page = i;
                diesel.setView(viewNameForPage());
                return render();
            });
        }
        if (typeof ctx.onScroll === 'function') {
            ctx.onScroll(function (dy) {
                if (page !== 4) return false;
                const items = getFilteredFaults(scanner.snapshot());
                const perPage = 5;
                if (items.length <= perPage) return false;
                const maxOffset = Math.max(0, (Math.ceil(items.length / perPage) - 1) * perPage);
                const step = dy > 0 ? perPage : (dy < 0 ? -perPage : 0);
                if (!step) return false;
                const next = G.clamp(faultOffset + step, 0, maxOffset);
                if (next === faultOffset) return false;
                faultOffset = next;
                render();
                return true;
            });
        }
        if (ctx.hideButton) {
            ['BTN_NEXT_PAGE', 'BTN_SCAN', 'BTN_SYNC'].forEach(function (id) { ctx.hideButton(id); });
        }
        ui.onClick('BTN_NEXT_PAGE', function () {
            page = (page + 1) % 6;
            diesel.setView(viewNameForPage());
            return render();
        });
        ui.onClick('BTN_SCAN', function () {
            page = 4;
            diesel.setView('other');
            if (!scanner.busy) {
                diesel.pauseForScanner();
                scanner.scan({ demo: settings.get('demo'), onProgress: render }).then(function () {
                    render();
                    bgd.runSync(true).then(render);
                });
            }
            return render();
        });
        ui.onClick('BTN_SYNC', function () {
            bgd.runSync(true).then(render);
            return render();
        });

        car.onSample(function () { /* keep Car alive for demo detection */ });
        ctx.loop('MAIN', 2, render);
        render().then(function () {
            log.info('my_bmw first frame done');
            bgd.runSync(true).then(render);
        }).catch(function (e) {
            log.warn('my_bmw first render: ' + (e && e.message || e));
        });
    },
});
