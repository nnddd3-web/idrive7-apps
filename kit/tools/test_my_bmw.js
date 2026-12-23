'use strict';
/**
 * test_my_bmw.js - Automated verification suite for apps/my_bmw and mybmw-cloud integration.
 *
 * Checks:
 *   1. No Node >8 syntax constructs in apps/my_bmw/*.js
 *   2. Every Russian character in ui_strings.js & demo strings exists in cyrillic-ru.json atlas
 *   3. build.py outputs mguInternet:true, mguAppStartType:"autostart", dtc_db.pack, diagnostic_i18n.pack
 *   4. FaultScanner resolves '61:03178A' in Russian cleanly (read-only)
 *   5. End-to-end CloudClient <-> mybmw-cloud/server.py (unpaired -> pair -> telemetry + faults + drive queue)
 */
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP_DIR = path.join(ROOT, 'apps', 'my_bmw');
const CLOUD_DIR = path.resolve(ROOT, '..', 'mybmw-cloud');

function checkNode8Syntax() {
    const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
    assert(files.length >= 4, 'expected apps/my_bmw/*.js files');
    const forbidden = [
        [/\?\./, 'optional chaining (?.)'],
        [/\?\?/, 'nullish coalescing (??)'],
        [/Object\.fromEntries\b/, 'Object.fromEntries'],
        [/\.flatMap\b/, 'Array.prototype.flatMap'],
        [/\.matchAll\b/, 'String.prototype.matchAll'],
        [/\bglobalThis\b/, 'globalThis'],
        [/\bBigInt\b/, 'BigInt'],
        [/mkdirSync\([^)]*recursive\s*:/, 'fs.mkdirSync recursive'],
    ];
    for (const f of files) {
        const src = fs.readFileSync(path.join(APP_DIR, f), 'utf8');
        // Strip line/block comments minimally to avoid flagging doc text
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        for (const [re, label] of forbidden) {
            assert(!re.test(code), `${f}: forbidden Node >8 syntax: ${label}`);
        }
        execFileSync(process.execPath, ['--check', path.join(APP_DIR, f)]);
    }
    console.log('ok   Node.js 8 syntax check (' + files.length + ' files)');
}

function checkCyrillicGlyphs() {
    const atlas = JSON.parse(fs.readFileSync(path.join(ROOT, 'kit', 'localization', 'fonts', 'cyrillic-ru.json'), 'utf8'));
    const avail = new Set();
    for (const s of atlas.sizes) {
        for (const code of Object.keys(s.glyphs)) avail.add(Number(code));
    }
    // Also include ASCII / Latin glyphs from bold.json
    const bold = JSON.parse(fs.readFileSync(path.join(ROOT, 'kit', 'runtime', 'fonts', 'bold.json'), 'utf8'));
    for (const s of bold.sizes) {
        for (const code of Object.keys(s.glyphs)) avail.add(Number(code));
    }

    const { STRINGS } = require(path.join(APP_DIR, 'ui_strings.js'));
    const missing = new Set();
    function scanVal(v) {
        if (typeof v === 'string') {
            for (const ch of v) {
                const cp = ch.codePointAt(0);
                if (cp > 31 && !avail.has(cp)) missing.add(`${ch} (U+${cp.toString(16).toUpperCase()})`);
            }
        } else if (Array.isArray(v)) {
            v.forEach(scanVal);
        } else if (v && typeof v === 'object') {
            Object.values(v).forEach(scanVal);
        }
    }
    scanVal(STRINGS.ru);
    assert.strictEqual(missing.size, 0, 'Missing glyphs in cyrillic-ru.json/bold.json: ' + Array.from(missing).join(', '));
    console.log('ok   Cyrillic glyph coverage check (ui_strings.ru)');
}

function checkBuildArtifacts() {
    execFileSync('python3', ['kit/tools/build.py', '--preview-only', '--language', 'ru', 'my_bmw'], { cwd: ROOT, stdio: 'pipe' });
    const pkgPath = path.join(ROOT, 'dist', 'my_bmw', 'source', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.strictEqual(pkg.mguAppStartType, 'autostart', 'mguAppStartType must be autostart');
    assert.strictEqual(pkg.mguInternet, true, 'mguInternet must be true');
    assert(fs.existsSync(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'dtc_db.pack')), 'dtc_db.pack missing');
    assert(fs.existsSync(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'diagnostic_i18n.pack')), 'diagnostic_i18n.pack missing');

    // Verify FaultScanner resolves 61:03178A in Russian, classifies UDS status bits,
    // translates ECU names, and upgrades legacy v1.0.0 my_bmw_last_scan.json on load.
    const { FaultScanner, classifyStatus } = require(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'faults.js'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mybmw_flt_'));
    try {
        const fsObj = new FaultScanner({ signals: null, dataDir: tmp });
        const en = fsObj.describeEn(0x61, '03178A');
        const ru = fsObj.describeRu(0x61, '03178A');
        assert(en.length > 0, 'expected English description for 61:03178A');
        assert(ru.length > 0, 'expected Russian description for 61:03178A');

        assert.strictEqual(classifyStatus(0x2F).active, true);
        assert.strictEqual(classifyStatus(0x2F).state, 'active');
        assert.strictEqual(classifyStatus(0x24).active, false);
        assert.strictEqual(classifyStatus(0x24).pending, true);
        assert.strictEqual(classifyStatus(0x24).state, 'pending');
        assert.strictEqual(classifyStatus(0x28).active, false);
        assert.strictEqual(classifyStatus(0x28).pending, false);
        assert.strictEqual(classifyStatus(0x28).state, 'stored');
        assert.strictEqual(fsObj.ecuNameLocalized(0x12), 'Двигатель DME');
        assert.strictEqual(fsObj.ecuNameLocalized(0x37), 'Аудио RAM');

        // Legacy v1.0.0 scan file had active:false / pending:false even for 0x2F
        const legacy = {
            scannedAt: 1700000000000,
            demo: false,
            ecuCount: 23,
            totalCount: 3,
            activeCount: 0,
            items: [
                { addr: '12', ecu: 'DME engine', code: '302600', status: 0x2F, active: false, pending: false, textEn: 'Coding error', textRu: 'Ошибка кодирования' },
                { addr: '37', ecu: 'RAM audio', code: '023703', status: 0x24, active: false, pending: false, textEn: 'SWT check', textRu: 'Проверка SWT' },
                { addr: '5D', ecu: 'KAFAS camera', code: '800ABF', status: 0x28, active: false, pending: false, textEn: 'Obscured', textRu: 'Зона обзорности' },
            ],
        };
        fs.writeFileSync(path.join(tmp, 'my_bmw_last_scan.json'), JSON.stringify(legacy), 'utf8');
        const fsLoaded = new FaultScanner({ signals: null, dataDir: tmp });
        const snap = fsLoaded.snapshot();
        assert.strictEqual(snap.activeCount, 1, 'legacy 0x2F must upgrade to activeCount=1');
        assert.strictEqual(snap.memoryCount, 2, 'legacy 0x24 + 0x28 must upgrade to memoryCount=2');
        assert.strictEqual(snap.items[0].code, '302600');
        assert.strictEqual(snap.items[0].active, true);
        assert.strictEqual(snap.items[0].ecu, 'Двигатель DME');
        assert.strictEqual(snap.items[1].code, '023703');
        assert.strictEqual(snap.items[1].pending, true);
        assert.strictEqual(snap.items[1].ecu, 'Аудио RAM');
        assert.strictEqual(snap.items[2].code, '800ABF');
        assert.strictEqual(snap.items[2].state, 'stored');
        console.log('ok   build.py ru artifacts + FaultScanner (61:03178A -> "' + ru + '")');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Also verify en build succeeds cleanly
    execFileSync('python3', ['kit/tools/build.py', '--preview-only', '--language', 'en', 'my_bmw'], { cwd: ROOT, stdio: 'pipe' });
    const pkgEn = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.strictEqual(pkgEn.mguInternet, true);
    console.log('ok   build.py en artifacts');

    // Rebuild ru for preview checks
    execFileSync('python3', ['kit/tools/build.py', '--preview-only', '--language', 'ru', 'my_bmw'], { cwd: ROOT, stdio: 'pipe' });
}

function checkDieselDecoders() {
    const D = require(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'diesel.js'));
    const { ReadOnlyDiag, check } = require(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'kit', 'readonly-diag.js'));

    // Verify ReadOnlyDiag strictly blocks non-read services
    assert.throws(() => check(0x12, 0x10, [0x03], false));
    assert.throws(() => check(0x12, 0x14, [0xFF, 0xFF, 0xFF], false));
    assert.throws(() => check(0x12, 0x2E, [0x44, 0xBE, 0x00, 0x00], false));
    assert.throws(() => check(0x12, 0x31, [0x01, 0x00, 0x00], false));
    assert.throws(() => check(0x12, 0x3E, [0x00], false));
    assert.doesNotThrow(() => check(0x12, 0x22, [0x44, 0xBE], false));
    assert(typeof ReadOnlyDiag === 'function');

    // DPF: 0x44BE soot mass (raw 957 -> 14.6 g), 0x44BF distance in meters (310000 -> 310 km)
    const sootBuf = Buffer.from([0x62, 0x44, 0xBE, 0x03, 0xBD]); // 957 * 0.01525902 = 14.60
    assert.strictEqual(D.decodeDpfDid(0x44BE, sootBuf).sootG, 14.6);
    assert.strictEqual(D.decodeDpfDid(0x44BE, Buffer.from([0x62, 0x44, 0xBE, 0xFF, 0xFF])), null);
    const distBuf = Buffer.alloc(7);
    distBuf[0] = 0x62; distBuf[1] = 0x44; distBuf[2] = 0xBF;
    distBuf.writeUInt32BE(310000, 3);
    assert.strictEqual(D.decodeDpfDid(0x44BF, distBuf).sinceKm, 310);

    // Active regen classification
    assert.strictEqual(D.deriveRegenState({ pid8b: 0, egtDpfC: 295, egtCatC: 310, regenReq: 0, regenLock: 0, sootG: 14.6 }).regenState, 'idle');
    assert.strictEqual(D.deriveRegenState({ pid8b: 1, egtDpfC: 615, egtCatC: 600, regenReq: 1, regenLock: 0, sootG: 25.0 }).regenActive, true);
    assert.strictEqual(D.deriveRegenState({ pid8b: 0, egtDpfC: 300, egtCatC: 310, regenReq: 0, regenLock: 1, sootG: 25.0 }).regenState, 'blocked');
    assert.strictEqual(D.deriveRegenState({ pid8b: 0, egtDpfC: 300, egtCatC: 310, regenReq: 0, regenLock: 0, sootG: 24.5 }).regenState, 'requested');

    // B47 offset-binary injectors (0x5591: 0x7FFF -> 0.00 mg/stroke, 32743 -> -0.24 mg/stroke)
    const injZero = Buffer.from([0x62, 0x55, 0x91, 0x7F, 0xFF]);
    assert.strictEqual(D.decodeB47Did(0x5591, injZero).injMg, 0);
    const injNeg = Buffer.alloc(5);
    injNeg[0] = 0x62; injNeg[1] = 0x55; injNeg[2] = 0x91;
    injNeg.writeUInt16BE(32743, 3);
    assert.strictEqual(D.decodeB47Did(0x5591, injNeg).injMg, -0.24);
    assert.strictEqual(D.decodeB47Did(0x5591, Buffer.from([0x62, 0x55, 0x91, 0xFF, 0xFF])), null);

    // IBS: 0x40B5 SOH (26870 * 0.00305176 = 82%), 0x40AE sleep current (14 mA)
    const sohBuf = Buffer.alloc(5);
    sohBuf[0] = 0x62; sohBuf[1] = 0x40; sohBuf[2] = 0xB5;
    sohBuf.writeInt16BE(26870, 3);
    assert.strictEqual(D.decodeIbsDid(0x40B5, sohBuf).sohPct, 82);
    assert.strictEqual(D.decodeIbsDid(0x40AE, Buffer.from([0x62, 0x40, 0xAE, 14])).sleepMa, 14);

    // ZF 8HP (GSZFBCE): 0x6000 ATF u8-40, 0x413A & 0x4140 LITTLE-ENDIAN signed 5x int16
    assert.strictEqual(D.decodeZf8hpDid(0x6000, Buffer.from([0x62, 0x60, 0x00, 118])).atfTempC, 78);
    assert.strictEqual(D.decodeZf8hpDid(0x6000, Buffer.from([0x62, 0x60, 0x00, 118, 0])), null); // wrong length rejected
    const kpf = Buffer.alloc(13);
    kpf[0] = 0x62; kpf[1] = 0x41; kpf[2] = 0x3A;
    [-45, 32, -18, 74, -12].forEach((v, i) => kpf.writeInt16LE(v, 3 + i * 2));
    assert.deepStrictEqual(D.decodeZf8hpDid(0x413A, kpf).fillPressMbar, [-45, 32, -18, 74, -12]);
    assert.strictEqual(D.decodeZf8hpDid(0x413A, kpf.slice(0, 11)), null); // wrong length rejected
    const ksf = Buffer.alloc(13);
    ksf[0] = 0x62; ksf[1] = 0x41; ksf[2] = 0x40;
    [-6, 8, -4, 11, 3].forEach((v, i) => ksf.writeInt16LE(v, 3 + i * 2));
    assert.deepStrictEqual(D.decodeZf8hpDid(0x4140, ksf).fillTimeMs, [-6, 8, -4, 11, 3]);

    // xDrive LMV_G11: 0xDFE8 angle & status, 0x4004 temp & work
    const dfe8 = Buffer.alloc(17);
    dfe8[0] = 0x62; dfe8[1] = 0xDF; dfe8[2] = 0xE8;
    dfe8.writeUInt16BE(1, 3);
    dfe8.writeInt16BE(Math.round(17.2 / 0.015625), 5);
    dfe8.writeInt16BE(Math.round(18.6 / 0.015625), 7);
    dfe8.writeUInt32BE(28, 13);
    const xd = D.decodeXdriveDid(0xDFE8, dfe8);
    assert.strictEqual(xd.calOk, true);
    assert(Math.abs(xd.wearDeltaDeg - 1.4) < 0.05, 'unexpected wear delta: ' + xd.wearDeltaDeg);
    assert.strictEqual(xd.calCount, 28);

    // SCR03 (2B) vs SCR04 (4B) D2E9 range decoding
    const scr03 = Buffer.alloc(5);
    scr03[0] = 0x62; scr03[1] = 0xD2; scr03[2] = 0xE9;
    scr03.writeUInt16BE(9500, 3);
    assert.strictEqual(D.decodeScrDid(0xD2E9, scr03).rangeKm, 9500);
    const scr04 = Buffer.alloc(7);
    scr04[0] = 0x62; scr04[1] = 0xD2; scr04[2] = 0xE9;
    scr04.writeUInt32BE(95000, 3);
    assert.strictEqual(D.decodeScrDid(0xD2E9, scr04).rangeKm, 9500);

    console.log('ok   UDS 0x22 diesel decoders (DPF/B47/IBS/ZF8HP A-E LE/xDrive/SCR03-04) + read-only guard');
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const p = srv.address().port;
            srv.close(() => resolve(p));
        });
        srv.on('error', reject);
    });
}

function httpJson(method, urlStr, body, headers) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const buf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const hdrs = Object.assign({}, headers || {});
        if (buf) {
            hdrs['Content-Type'] = 'application/json';
            hdrs['Content-Length'] = buf.length;
        }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: hdrs }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(raw) });
            });
        });
        req.on('error', reject);
        if (buf) req.write(buf);
        req.end();
    });
}

async function checkCloudIntegration() {
    const serverPy = path.join(CLOUD_DIR, 'server.py');
    if (!fs.existsSync(serverPy)) {
        console.log('skip CloudClient integration (mybmw-cloud/server.py not found)');
        return;
    }
    const tmpSrv = fs.mkdtempSync(path.join(os.tmpdir(), 'mybmw_srv_'));
    const tmpCar = fs.mkdtempSync(path.join(os.tmpdir(), 'mybmw_car_'));
    const port = await getFreePort();
    const proc = spawn('python3', [serverPy], {
        env: Object.assign({}, process.env, {
            MYBMW_HOST: '127.0.0.1',
            MYBMW_PORT: String(port),
            MYBMW_DATA_DIR: tmpSrv,
            MYBMW_BASE_PATH: '/mybmw',
            MYBMW_INSECURE_DEV: '1',
            MYBMW_BOOTSTRAP_PASSWORD: 'IntegrationPassword!',
            MYBMW_DISABLE_WEATHER_FETCH: '1',
        }),
        stdio: 'ignore',
    });
    const base = `http://127.0.0.1:${port}/mybmw`;
    try {
        let up = false;
        for (let i = 0; i < 30; i++) {
            try {
                const r = await httpJson('GET', base + '/api/v1/health');
                if (r.status === 200 && r.data.ok) { up = true; break; }
            } catch (e) {}
            await new Promise((r) => setTimeout(r, 100));
        }
        assert(up, 'mybmw-cloud server did not start');

        const { CloudClient } = require(path.join(APP_DIR, 'cloud.js'));
        const client = new CloudClient({
            dataDir: tmpCar,
            endpoint: { proto: 'http', host: '127.0.0.1', ip: '127.0.0.1', port, path: '/mybmw/api/v1/car/sync', servername: '127.0.0.1' },
        });

        // Unpaired sync -> 202 paired:false
        const r1 = await client.sync({ city: 'nn', telemetry: { odo: 100 } });
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(r1.paired, false);

        // Owner login + pair via PWA API
        const login = await httpJson('POST', base + '/api/v1/auth/login', { password: 'IntegrationPassword!' });
        assert.strictEqual(login.status, 200);
        const cookie = (login.headers['set-cookie'] || [])[0].split(';')[0];
        const csrf = login.data.csrfToken;
        const pair = await httpJson('POST', base + '/api/v1/pwa/pair', { pairCode: client.pairCode(), label: 'G20 Test' }, { Cookie: cookie, 'X-CSRF-Token': csrf });
        assert.strictEqual(pair.status, 200);

        // Enqueue a drive + send telemetry + faults (including a VIN that must be scrubbed!)
        client.enqueueDrive({ driveId: 'drv_test_1', start: 1000, end: 2000, km: 12.3, secs: 600, vAvg: 60, oilMax: 92, coolMax: 88, odo: 50000 });
        const r2 = await client.sync({
            city: 'nn',
            telemetry: { odo: 50000, rangeKm: 420, fuelL: 35, soc12: 81 },
            faults: { scannedAt: 1000, ecuCount: 23, totalCount: 1, activeCount: 1, items: [{ addr: '61', ecu: 'ATM', code: '03178A', status: 0x0D, active: true, textRu: 'Тест WBA5V71050FH50831' }] },
            diesel: require(path.join(ROOT, 'dist', 'my_bmw', 'source', 'javascript', 'diesel.js')).DEMO_DIESEL,
        });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.paired, true);
        assert.strictEqual(client.queue.length, 0, 'drive queue must drain after ACK');

        const st = await httpJson('GET', base + '/api/v1/pwa/state', undefined, { Cookie: cookie });
        assert.strictEqual(st.status, 200);
        assert.strictEqual(st.data.telemetry.rangeKm, 420);
        assert.strictEqual(st.data.diesel.dpf.sootG, 14.6);
        assert.strictEqual(st.data.diesel.zf8hp.packs.length, 5);
        assert.strictEqual(st.data.diesel.zf8hp.packs[0].pack, 'A');
        assert.strictEqual(st.data.diesel.zf8hp.packs[4].pack, 'E');
        assert.strictEqual(st.data.drives.length, 1);
        assert(!JSON.stringify(st.data).includes('WBA5V71050FH50831'), 'VIN must never be stored');

        // Verify real OpenSSL EPROTO -> sealed AES-256-GCM fallback end-to-end
        const fakeDpiPort = await getFreePort();
        const fakeDpi = net.createServer((sock) => {
            sock.once('data', () => {
                // Non-TLS plaintext reply triggers real OpenSSL EPROTO on https client
                sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
            });
        });
        await new Promise((resolve) => fakeDpi.listen(fakeDpiPort, '127.0.0.1', resolve));
        try {
            const sealedClient = new CloudClient({
                dataDir: tmpCar,
                endpoint: {
                    proto: 'https',
                    host: '127.0.0.1',
                    ip: '127.0.0.1',
                    port: fakeDpiPort,
                    altPort: false,
                    sealedPort: port,
                    path: '/mybmw/api/v1/car/sync',
                    sealedPath: '/mybmw/api/v1/car/sync-sealed',
                    servername: '127.0.0.1',
                },
            });
            // Keep same paired device auth as client
            sealedClient.auth = client.auth;
            sealedClient.enqueueDrive({ driveId: 'drv_fallback_1', start: 3000, end: 4000, km: 4.5, secs: 300, vAvg: 54, odo: 50010 });
            const rf = await sealedClient.sync({
                city: 'nn',
                telemetry: { odo: 50010, rangeKm: 415, fuelL: 34, soc12: 83 },
            });
            assert.strictEqual(rf.ok, true, 'sealed fallback must succeed after EPROTO');
            assert.strictEqual(rf.paired, true);
            assert.strictEqual(rf.route, 'sealed-80', 'expected sealed-80 route, got ' + rf.route);
            assert.strictEqual(sealedClient.queue.length, 0, 'drive queue must drain via sealed route');

            const st2 = await httpJson('GET', base + '/api/v1/pwa/state', undefined, { Cookie: cookie });
            assert.strictEqual(st2.data.telemetry.odo, 50010);
            assert.strictEqual(st2.data.telemetry.rangeKm, 415);
        } finally {
            fakeDpi.close();
        }

        console.log('ok   end-to-end CloudClient <-> mybmw-cloud integration (incl. EPROTO -> sealed AES-256-GCM)');
    } finally {
        proc.kill();
        fs.rmSync(tmpSrv, { recursive: true, force: true });
        fs.rmSync(tmpCar, { recursive: true, force: true });
    }
}

(async function () {
    checkNode8Syntax();
    checkCyrillicGlyphs();
    checkBuildArtifacts();
    checkDieselDecoders();
    if (process.argv.includes('--integration')) {
        await checkCloudIntegration();
    } else {
        console.log('note run with --integration to test loopback HTTP sync');
    }
})().catch((e) => {
    console.error('FAIL', e && e.stack || e);
    process.exit(1);
});
