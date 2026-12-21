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
const { CloudClient } = require('./cloud');
const { FaultScanner, asciiClean } = require('./faults');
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

    const drives = new DriveLog({
        settings: settings,
        key: 'mybmw_drives',
        channels: ['oil', 'coolant'],
        dataDir: bg.dataDir,
        stats: true,
        keep: 20,
    });
    let lastDriveCount = drives.drives().length;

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

    let ignScanned = false;
    watchCondition(signals, log, function (n) {
        live.vehicleState = n;
        if (n >= 7 && !ignScanned && settings.get('autoScanDrive')) {
            ignScanned = true;
            scanner.scan({ demo: settings.get('demo') }).catch(function () {});
        } else if (n <= 3) {
            ignScanned = false;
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
        if (!force && cloud.lastSyncAt && (Date.now() - cloud.lastSyncAt) < intervalMs && !cloud.queue.length) {
            return Promise.resolve({ ok: false, skipped: true });
        }
        return cloud.sync({
            city: settings.get('city') || 'nn',
            telemetry: isDemo && !force ? null : buildTelemetry(isDemo),
            faults: scanner.snapshot(),
        });
    }

    const driveTimer = setInterval(function () {
        if (!live.seenData) return;
        drives.sample({ speed: live.speed, odo: live.odo });
        const list = drives.drives();
        if (list.length !== lastDriveCount) {
            const added = list.length > lastDriveCount ? list[list.length - 1] : null;
            lastDriveCount = list.length;
            if (added && added.at) {
                cloud.enqueueDrive({
                    driveId: 'drv_' + added.at,
                    start: added.start || added.at,
                    end: added.end || added.at,
                    km: added.km,
                    secs: added.secs,
                    vAvg: added.vAvg,
                    vMax: added.vMax,
                    oilMax: added.oilMax,
                    coolMax: added.coolMax,
                    odo: live.odo,
                });
                runSync(true).catch(function () {});
            }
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

    return { cloud: cloud, scanner: scanner, live: live, buildTelemetry: buildTelemetry, runSync: runSync };
}

/* ---------------- Foreground UI (4 tabs + Home-screen widget) ---------------- */
mgu.run({
    background: background,
    async start(ctx) {
        const ui = ctx.ui;
        const settings = ctx.settings;
        const log = ctx.log;
        const bgd = ctx.background || await background(ctx);
        const cloud = bgd.cloud;
        const scanner = bgd.scanner;
        const live = bgd.live;
        const lang = getLanguage();
        const isRu = lang === 'ru';
        const S = getStrings(lang);

        let page = 0;
        let armedRotate = 0;
        let faultOffset = 0;
        let faultFilter = 'all';
        let qrCacheKey = '';
        let qrCache = null;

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
                            TYRES.forEach(function (k) { live.tyres[k].pressure = tyreP(v && v['actualValuePressureTyre' + k + 'H']); });
                        },
                        statusTargetTyrePressure: function (v) {
                            TYRES.forEach(function (k) { live.tyres[k].target = tyreP(v && v['targetPressureTyre' + k + 'H']); });
                        },
                        statusTyreTemperature: function (v) {
                            TYRES.forEach(function (k) { live.tyres[k].temp = tyreT(v && v['actualValueTemperatureTyre' + k + 'H']); });
                        },
                    }, log, { pollMs: 10000 })).catch(function () { return null; }),
                    Promise.resolve(ctx.signals.watch(KOMBI_2, '1', {
                        cbsDataServiceList: function (v) {
                            const arr = Array.isArray(v) ? v : (v && (v.cbsDataServiceList || v.value)) || [];
                            live.cbs = arr.map(function (e) {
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
                    if (on && !cloud.busy && (!cloud.paired || !cloud.lastSyncAt || Date.now() - cloud.lastSyncAt > 30000)) {
                        bgd.runSync(true).then(render);
                    }
                }
            });
        }
        if (!ui.isVisible || ui.isVisible('MAIN')) watchExtras(true);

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

        function renderOverview(cv, t, d) {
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

            // Right card: Vehicle summary
            G.panel(cv, t, 768, 58, 808, 446, S.vehicleTitle);
            const sb = syncBadge(t);
            G.pill(cv, t, 1380, 74, 166, 32, sb.text, { color: sb.color, size: 17 });

            // Range & Fuel
            cv.text(S.range, 800, 134, 20, t.dim, { font: 'bold' });
            const rStr = G.isNum(d.rangeKm) ? String(Math.round(d.rangeKm)) : '--';
            const rw = cv.text(rStr, 800, 204, 64, t.text, { font: 'num' });
            cv.text(S.km, 810 + rw, 204, 24, t.dim, { font: 'bold' });

            cv.text(S.fuel, 1180, 134, 20, t.dim, { font: 'bold' });
            const fStr = G.isNum(d.fuelL) ? String(Math.round(d.fuelL)) : '--';
            const fw = cv.text(fStr, 1180, 204, 64, t.text, { font: 'num' });
            cv.text(S.l, 1190 + fw, 204, 24, t.dim, { font: 'bold' });

            const pct = G.isNum(d.fuelL) ? G.clamp(d.fuelL / 59, 0, 1) : 0;
            cv.roundRect(800, 224, 744, 14, 7, t.track);
            if (pct > 0) cv.roundRect(800, 224, Math.max(14, Math.round(744 * pct)), 14, 7, CYAN);

            // Secondary tiles row
            const tiles = [
                [S.odo, G.isNum(d.odo) ? String(Math.round(d.odo)) : '--', S.km, t.text],
                [S.soc12, G.isNum(d.soc12) ? String(Math.round(d.soc12)) : '--', '%', G.isNum(d.soc12) && d.soc12 < 50 ? t.warn : GO],
                [S.oil, G.isNum(d.oilTemp) ? Math.round(d.oilTemp) + '°' : '--', '', t.text],
                [S.coolant, G.isNum(d.coolantTemp) ? Math.round(d.coolantTemp) + '°' : '--', '', t.text],
            ];
            tiles.forEach(function (it, idx) {
                const tx = 800 + idx * 189;
                cv.roundRect(tx, 262, 177, 110, 12, t.panelTop);
                cv.strokeRoundRect(tx, 262, 177, 110, 12, 1, t.panelEdge);
                cv.text(it[0], tx + 16, 294, 18, t.dim, { font: 'bold', literal: true });
                cv.text(it[1] + (it[2] ? ' ' + it[2] : ''), tx + 16, 344, 30, it[3], { font: 'bold', literal: true });
            });

            // Faults & Sync footer
            const flt = scanner.snapshot();
            const fActive = flt ? (flt.activeCount || 0) : 0;
            const fTotal = flt ? (flt.totalCount || 0) : 0;
            const fMem = flt ? (typeof flt.memoryCount === 'number' ? flt.memoryCount : Math.max(0, fTotal - fActive)) : 0;
            const fText = flt
                ? (S.faultsShort + ': ' + fActive + ' / ' + fTotal + (fMem > 0 ? ' (' + S.filterMemory.toLowerCase() + ': ' + fMem + ')' : ''))
                : (S.faultsShort + ': --');
            cv.text(fText, 800, 422, 24, fActive > 0 ? t.crit : (fTotal > 0 ? t.warn : GO), { font: 'bold', literal: true });

            const qText = cloud.queue.length ? ' · ' + S.queue + ': ' + cloud.queue.length : '';
            cv.text((cloud.lastSyncAt ? S.lastSync + ': ' + fmtRelTime(cloud.lastSyncAt, isRu) : S.neverSynced) + qText, 800, 462, 20, t.dim);
            G.button(cv, t, 1320, 412, 224, 54, S.syncNow, function () {
                bgd.runSync(true).then(render);
            }, { key: 'sync_ov' });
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
            const cv = ctx.canvas(W, H).clear(t.bg);
            const badges = d.demo ? [{ text: S.demo, color: t.warn }] : [syncBadge(t)];
            G.frame(cv, t, S.tabs, page, badges);
            if (page === 0) renderOverview(cv, t, d);
            else if (page === 1) renderTyresCbs(cv, t, d);
            else if (page === 2) renderFaults(cv, t);
            else renderPwa(cv, t);
            return ui.image('MAIN_GFX', cv);
        }

        /* ---------------- Home-screen widget ---------------- */
        const wcan = {};
        const wtext = {};
        function renderWidget(inst) {
            const d = currentData();
            const w = cloud.weather;
            const flt = scanner.snapshot();
            const activeF = flt ? flt.activeCount : 0;
            const tempStr = w && w.available && G.isNum(w.temp) ? Math.round(w.temp) + '°' : '--°';
            const rangeStr = G.isNum(d.rangeKm) ? Math.round(d.rangeKm) + ' ' + S.km : '--';
            const socStr = G.isNum(d.soc12) ? Math.round(d.soc12) + '%' : '--';
            const stLabel = cloud.paired ? S.widgetOnline : S.widgetOffline;

            if (inst && !inst.big) {
                const cells = {
                    Title: ['My BMW', 'Text'],
                    TextRecordings: [tempStr + '  ' + S.widgetRange + ' ' + rangeStr, 'Text'],
                    TextCam: [S.widgetBat + ' ' + socStr + '  ' + S.widgetErr + ' ' + activeF, 'Text'],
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
            return cv.canvas;
        }

        if (ctx.widget) {
            ctx.widget.loop(1, renderWidget);
        }
        if (ctx.onTab) {
            ctx.onTab(function (i) { page = i; return render(); });
        }
        if (typeof ctx.onScroll === 'function') {
            ctx.onScroll(function (dy) {
                if (page !== 2) return false;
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
        ui.onClick('BTN_NEXT_PAGE', function () { page = (page + 1) % 4; return render(); });
        ui.onClick('BTN_SCAN', function () {
            page = 2;
            if (!scanner.busy) {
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
