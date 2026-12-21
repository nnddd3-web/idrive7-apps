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
        });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.paired, true);
        assert.strictEqual(client.queue.length, 0, 'drive queue must drain after ACK');

        const st = await httpJson('GET', base + '/api/v1/pwa/state', undefined, { Cookie: cookie });
        assert.strictEqual(st.status, 200);
        assert.strictEqual(st.data.telemetry.rangeKm, 420);
        assert.strictEqual(st.data.drives.length, 1);
        assert(!JSON.stringify(st.data).includes('WBA5V71050FH50831'), 'VIN must never be stored');
        console.log('ok   end-to-end CloudClient <-> mybmw-cloud integration');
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
    if (process.argv.includes('--integration')) {
        await checkCloudIntegration();
    } else {
        console.log('note run with --integration to test loopback HTTP sync');
    }
})().catch((e) => {
    console.error('FAIL', e && e.stack || e);
    process.exit(1);
});
