'use strict';

// test/stage.test.cjs
// Stage API 歌词投送后端测试（不启 Electron、不碰真实舞台；用 127.0.0.1 随机端口的假 Stage）：
//   A. 连接文件定位（FOLIA_STAGE_CONNECTION_FILE / --user-data-dir / electron userData / APPDATA/Folia、APPDATA/folia）
//      与校验（回环、token）；真实测试 profile 的连接文件只做只读 GET /stage/status 冒烟（若存在）。
//   B. wire 歌词 → LRC / enhanced LRC（逐字）+ 翻译 LRC；缺省回退；与 Stage 的会话/时钟/清空/重试/错误节流。
//   C. index.cjs 端到端：控制端连假被控端 → Stage 收到 /stage/lyrics、/stage/lyrics/clock、DELETE /stage/state；
//      acceptLyrics=false + stageLyrics RPC 用本机匹配歌词；换歌/换歌词重推；断连/切角色/停用清空；
//      prefs 串行且立即返回新值（乐观设置后端）。
// 跑法：node test/stage.test.cjs

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const stagePush = require('../lib/stagePush.cjs');
const { createLinkServer } = require('../lib/server.cjs');
const { createHostResponder } = require('../lib/discovery.cjs');

const log = { info: () => {}, warn: (...args) => console.error('[warn]', ...args), error: (...args) => console.error('[error]', ...args) };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (check, timeoutMs = 4000, label = '') => {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
        try {
            if (await check()) return true;
        } catch (error) {
            lastError = error;
        }
        await wait(25);
    }
    throw new Error('waitFor 超时：' + label + (lastError ? ' (' + lastError.message + ')' : ''));
};

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const writeConnection = (dir, conn) => {
    const file = path.join(dir, 'stage', 'connection.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, ...conn }), 'utf8');
    return file;
};

/** 假 Stage API：记录请求，按需返回歌词会话 / 时钟 / 清空 / 错误。 */
const startFakeStage = async () => {
    const state = {
        requests: [],
        sessionUpdatedAt: 5000,
        port: 0,
        baseUrl: '',
        mode: { clockConflict: false },
        failLyricsCount: 0,
        failClockCount: 0,
        failClearCount: 0,
        failStatus: 0,
    };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body = null;
            try {
                body = text ? JSON.parse(text) : null;
            } catch {
                body = null;
            }
            const entry = {
                method: req.method,
                url: req.url,
                token: String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
                body,
                at: Date.now(),
            };
            state.requests.push(entry);
            const send = (status, payload) => {
                entry.status = status;
                const out = JSON.stringify(payload);
                res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
                res.end(out);
            };
            const base = { enabled: true, modeEnabled: true, source: 'stage-api', port: state.port };
            if (req.method === 'POST' && req.url === '/stage/lyrics') {
                if (state.failLyricsCount > 0) {
                    state.failLyricsCount -= 1;
                    send(500, { error: 'stage lyrics unavailable' });
                    return;
                }
                state.sessionUpdatedAt += 1;
                const session = { ...(body || {}), updatedAt: state.sessionUpdatedAt };
                send(200, { ...base, activeEntryKind: 'lyrics', lyricsSession: session, mediaSession: null });
                return;
            }
            if (req.method === 'POST' && req.url === '/stage/lyrics/clock') {
                if (state.failClockCount > 0) {
                    state.failClockCount -= 1;
                    send(500, { error: 'stage clock unavailable' });
                    return;
                }
                if (state.mode.clockConflict || (body && body.sessionUpdatedAt && Number(body.sessionUpdatedAt) !== state.sessionUpdatedAt)) {
                    send(409, { error: 'STAGE_LYRICS_SESSION_CHANGED', code: 'STAGE_LYRICS_SESSION_CHANGED', details: { sessionUpdatedAt: state.sessionUpdatedAt } });
                    return;
                }
                send(200, {
                    domain: 'stage-input',
                    direction: 'outside-in',
                    sessionUpdatedAt: state.sessionUpdatedAt,
                    clock: { positionMs: Number(body && body.positionMs) || 0, paused: Boolean(body && body.paused), sampledAtMs: Date.now() },
                    ...(body && body.durationMs ? { durationMs: body.durationMs } : {}),
                });
                return;
            }
            if (req.method === 'DELETE' && req.url === '/stage/state') {
                if (state.failClearCount > 0) {
                    state.failClearCount -= 1;
                    send(500, { error: 'stage clear unavailable' });
                    return;
                }
                state.sessionUpdatedAt += 1;
                send(200, { ...base, activeEntryKind: null, lyricsSession: null, mediaSession: null });
                return;
            }
            if (req.method === 'GET' && req.url === '/stage/status') {
                if (state.failStatus > 0) {
                    state.failStatus -= 1;
                    send(500, { error: 'stage status unavailable' });
                    return;
                }
                send(200, { ...base, activeEntryKind: state.requests.some(r => r.method === 'POST' && r.url === '/stage/lyrics') ? 'lyrics' : null, lyricsSession: null, mediaSession: null });
                return;
            }
            send(404, { error: 'not-found' });
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    state.port = server.address().port;
    state.baseUrl = 'http://127.0.0.1:' + state.port;
    const close = () => new Promise((resolve) => {
        try {
            server.closeAllConnections?.();
        } catch {
            /* ignore */
        }
        server.close(() => resolve());
    });
    return { state, server, close };
};

const isLyrics = req => req.method === 'POST' && req.url === '/stage/lyrics';
const isClock = req => req.method === 'POST' && req.url === '/stage/lyrics/clock';
const isClear = req => req.method === 'DELETE' && req.url === '/stage/state';

/* ============================================================ A. 连接与 LRC */

const testConnectionAndLrc = async () => {
    const dir = tempDir('folia-stage-unit-');
    // 1) FOLIA_STAGE_CONNECTION_FILE 显式指定时独占：只认它，不落到 APPDATA（避免测试误推真实舞台）。
    const explicit = path.join(dir, 'explicit.json');
    const appDataDir = path.join(dir, 'appdata');
    const appDataFile = writeConnection(path.join(appDataDir, 'Folia'), { port: 32107, token: 'appdata-token' });
    const explicitList = stagePush.connectionCandidates({ env: { FOLIA_STAGE_CONNECTION_FILE: explicit, APPDATA: appDataDir }, argv: ['node', 'x', '--user-data-dir=' + path.join(dir, 'profile')], appData: undefined, homedir: null, skipElectron: true });
    assert.deepStrictEqual(explicitList, [explicit], '显式连接文件应独占候选');
    assert.strictEqual(stagePush.findStageConnection({ env: { FOLIA_STAGE_CONNECTION_FILE: explicit }, argv: null, appData: appDataDir, homedir: null, skipElectron: true }).connection, null, '显式文件缺失时不回落到 APPDATA');
    // 2) --user-data-dir（= 形式与分写形式）→ stage/connection.json；--user-data-dir 优先于 APPDATA。
    const profileDir = path.join(dir, 'profile');
    const profileFile = writeConnection(profileDir, { port: 33210, token: 'profile-token' });
    const profileCandidates = stagePush.connectionCandidates({ env: { APPDATA: appDataDir }, argv: ['Folia.exe', '--no-sandbox', '--user-data-dir=' + profileDir], appData: undefined, homedir: null, skipElectron: true });
    assert.strictEqual(profileCandidates[0], profileFile, '--user-data-dir 的连接文件优先');
    assert.ok(profileCandidates.includes(appDataFile), 'APPDATA/Folia 仍作为后续兜底');
    assert.ok(profileCandidates.includes(path.join(appDataDir, 'folia', 'stage', 'connection.json')), 'APPDATA/folia 兜底');
    const splitArg = stagePush.connectionCandidates({ env: {}, argv: ['Folia.exe', '--user-data-dir', profileDir], appData: null, homedir: null, skipElectron: true });
    assert.strictEqual(splitArg[0], profileFile, '--user-data-dir 分写形式也认');
    const foundProfile = stagePush.findStageConnection({ env: {}, argv: ['Folia.exe', '--user-data-dir=' + profileDir], appData: null, homedir: null, skipElectron: true });
    assert.strictEqual(foundProfile.connection.filePath, profileFile);
    assert.strictEqual(foundProfile.connection.baseUrl, 'http://127.0.0.1:33210');
    assert.strictEqual(foundProfile.connection.token, 'profile-token');
    // 3) electron app.getPath('userData') 传入时也认；APPDATA/folia 单独可用。
    const electronDir = path.join(dir, 'electron-profile');
    const electronFile = writeConnection(electronDir, { baseUrl: 'http://127.0.0.1:33333', token: 'electron-token' });
    const electronCandidates = stagePush.connectionCandidates({ env: {}, argv: [], electronUserData: electronDir, appData: null, homedir: null, skipElectron: true });
    assert.strictEqual(electronCandidates[0], electronFile, 'electron userData 连接文件');
    const foliaLower = writeConnection(path.join(appDataDir, 'folia'), { port: 33444, token: 'lower-token' });
    const lowerFound = stagePush.findStageConnection({ env: { APPDATA: appDataDir }, argv: [], appData: undefined, homedir: null, skipElectron: true });
    assert.ok(lowerFound.connection && lowerFound.connection.filePath === appDataFile, 'APPDATA/Folia 先于 APPDATA/folia');
    // Windows 文件系统不区分大小写：APPDATA/Folia 与 APPDATA/folia 是同一目录，无法分别验证；非 Windows 上验证小写目录兜底。
    if (process.platform !== 'win32') {
        fs.rmSync(appDataFile, { force: true });
        const lowerOnly = stagePush.findStageConnection({ env: { APPDATA: appDataDir }, argv: [], appData: undefined, homedir: null, skipElectron: true });
        assert.strictEqual(lowerOnly.connection.filePath, foliaLower, 'APPDATA/folia 可单独兜底');
    } else {
        assert.ok(profileCandidates.includes(path.join(appDataDir, 'folia', 'stage', 'connection.json')), 'APPDATA/folia 仍在候选里');
    }
    // 4) 校验：回环限制、token 必填、port 回退、坏 JSON。
    assert.strictEqual(stagePush.readConnectionFile(writeConnection(path.join(dir, 'bad-host'), { baseUrl: 'http://192.168.1.9:32107', token: 'x' })), null, '非回环 baseUrl 拒绝');
    assert.strictEqual(stagePush.readConnectionFile(writeConnection(path.join(dir, 'no-token'), { baseUrl: 'http://127.0.0.1:32107' })), null, '缺 token 拒绝');
    const portOnly = stagePush.readConnectionFile(writeConnection(path.join(dir, 'port-only'), { port: 34567, token: 'p' }));
    assert.strictEqual(portOnly.baseUrl, 'http://127.0.0.1:34567', '只给 port 时补回环 baseUrl');
    const badFile = path.join(dir, 'bad.json');
    fs.writeFileSync(badFile, '{oops', 'utf8');
    assert.strictEqual(stagePush.readConnectionFile(badFile), null, '坏 JSON 忽略');
    // 5) 真实测试 profile：只读校验（存在才测），并 GET /stage/status 冒烟，不写入。
    const realProfile = 'D:/folia/.tmp-sync-e2e-profile';
    const realFile = path.join(realProfile, 'stage', 'connection.json');
    if (fs.existsSync(realFile)) {
        const realFound = stagePush.findStageConnection({ env: {}, argv: ['Folia.exe', '--user-data-dir=' + realProfile], appData: null, homedir: null, skipElectron: true });
        assert.ok(realFound.connection && realFound.connection.filePath === realFile, '真实测试 profile 的 --user-data-dir 连接文件可定位');
        const res = await stagePush.httpJson({ baseUrl: realFound.connection.baseUrl, method: 'GET', route: '/stage/status', token: realFound.connection.token, timeoutMs: 1500 });
        console.log('ok  真实 Stage profile 定位（' + realFound.connection.baseUrl + '），只读 /stage/status => ' + (res.ok ? '200' : ('status ' + res.status + ' / ' + res.error)));
    } else {
        console.log('ok  真实 Stage profile 不存在，跳过只读冒烟');
    }
    console.log('ok  连接文件定位：显式独占 / --user-data-dir（=与分写）/ electron userData / APPDATA/Folia、folia；回环与 token 校验');

    // 6) wire 歌词 → LRC / enhanced LRC / 翻译 LRC。
    const enhanced = stagePush.wireLyricsToStage({
        lines: [
            { s: 1.234, e: 4, t: 'hello world', tr: '你好世界', w: [{ t: 'hello ', s: 1.234, e: 2 }, { t: 'world', s: 2, e: 4 }] },
            { s: 4.5, e: 7, t: 'second', tr: '', w: [] },
        ],
    });
    assert.strictEqual(enhanced.formatHint, 'enhanced-lrc');
    assert.strictEqual(enhanced.lrcContent, '[00:01.23]<00:01.23>hello<00:02.00>world\n[00:04.50]second');
    assert.strictEqual(enhanced.tLrcContent, '[00:01.23]你好世界');
    assert.strictEqual(enhanced.lyricSource.type, 'local');
    assert.strictEqual(enhanced.lyricSource.formatHint, 'enhanced-lrc');
    assert.strictEqual(enhanced.lyricSource.tLrcContent, '[00:01.23]你好世界');
    const plain = stagePush.wireLyricsToStage({
        lines: [
            { s: 0, e: 2, t: '第一句', tr: '', w: [{ t: '第一句', s: 0, e: 2 }] },
            { s: 2, e: 4, t: '第二句', tr: 'second', w: [] },
        ],
    });
    assert.strictEqual(plain.formatHint, 'lrc', '单词跨整行不算逐字，仍用普通 LRC');
    assert.strictEqual(plain.lrcContent, '[00:00.00]第一句\n[00:02.00]第二句');
    assert.strictEqual(plain.tLrcContent, '[00:02.00]second');
    assert.ok(!plain.lrcContent.includes('<'));
    assert.strictEqual(stagePush.wireLyricsToStage({ lines: [{ s: 0, e: 1, t: 'only one', w: [] }] }), null, '不足 2 行不投歌词');
    assert.strictEqual(stagePush.wireLyricsToStage({ lines: [{ s: 0, e: 1, t: '', tr: '', w: [] }, { s: 1, e: 2, t: '', tr: '', w: [] }] }), null, '空文本不投');
    assert.strictEqual(stagePush.formatLrcTime(65.432), '[01:05.43]');
    assert.strictEqual(stagePush.formatLrcTime(0, '<', '>'), '<00:00.00>');

    // 7) 歌词来源选择：接受时被控端优先、本机兜底；不接受时只用本机；key 不对齐忽略。
    const hostDoc = { key: 'k1', lines: [{ s: 0, e: 1, t: 'a' }, { s: 1, e: 2, t: 'b' }], source: 'host' };
    const localDoc = { key: 'k1', lines: [{ s: 0, e: 1, t: 'la' }, { s: 1, e: 2, t: 'lb' }], source: 'lrclib' };
    const otherDoc = { key: 'k2', lines: [{ s: 0, e: 1, t: 'x' }, { s: 1, e: 2, t: 'y' }], source: 'host' };
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: true, hostLyrics: hostDoc, localLyrics: localDoc }, 'k1').source, 'host');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: true, hostLyrics: null, localLyrics: localDoc }, 'k1').source, 'local');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: true, hostLyrics: otherDoc, localLyrics: localDoc }, 'k1').source, 'local', '被控端歌词 key 不匹配则用本机匹配');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: true, hostLyrics: otherDoc, localLyrics: otherDoc }, 'k1').source, 'none');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: false, hostLyrics: hostDoc, localLyrics: null }, 'k1').source, 'none', '不接受歌词时不使用被控端歌词');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: false, hostLyrics: hostDoc, localLyrics: localDoc }, 'k1').source, 'local');
    assert.strictEqual(stagePush.pickStageLyrics({ acceptLyrics: false, hostLyrics: hostDoc, localLyrics: otherDoc }, 'k1').source, 'none');

    // 8) buildStagePayload：封面只收 http(s)、无歌词无标题兜底、时长/进度/暂停。
    const built = stagePush.buildStagePayload({
        acceptLyrics: true,
        track: { key: 'k1', title: '歌', artist: '手', album: '专', cover: 'file:///local.png' },
        positionMs: 1234.6,
        paused: true,
        durationMs: 0,
        hostLyrics: hostDoc,
        localLyrics: null,
    }, { key: 'k1', title: '歌', artist: '手', album: '专', cover: 'file:///local.png' }, 'k1');
    assert.strictEqual(built.payload.coverUrl, undefined, '非 http(s) 封面不传');
    assert.strictEqual(built.payload.positionMs, 1235);
    assert.strictEqual(built.payload.paused, true);
    assert.strictEqual(built.payload.durationMs, undefined, '0 时长不传');
    assert.strictEqual(built.lyricLines, 2);
    assert.strictEqual(built.lyricsSource, 'host');
    const noLyrics = stagePush.buildStagePayload({ acceptLyrics: true, track: { key: 'k2', title: '', artist: '' }, positionMs: 0, paused: false, durationMs: 1000, hostLyrics: null, localLyrics: null }, { key: 'k2', title: '', artist: '' }, 'k2');
    assert.strictEqual(noLyrics.payload.title, '未知曲目', '无歌词且无标题时给兜底标题（Stage 要求）');
    assert.strictEqual(noLyrics.payload.lyricSource, undefined);
    assert.strictEqual(noLyrics.lyricLines, 0);
    assert.notStrictEqual(built.sessionKey, noLyrics.sessionKey);
    console.log('ok  wire 歌词 → LRC / enhanced LRC（逐字）/ 翻译 LRC；来源选择与 Stage 载荷规则');
};

/* ============================================================ B. Stage 推送器 */

const testPusher = async () => {
    const stage = await startFakeStage();
    const dir = tempDir('folia-stage-pusher-');
    const connFile = writeConnection(dir, { port: stage.state.port, baseUrl: stage.state.baseUrl, token: 'push-token' });
    const logs = [];
    const logger = { info: (...a) => logs.push(['info', a.join(' ')]), warn: (...a) => logs.push(['warn', a.join(' ')]), error: (...a) => logs.push(['error', a.join(' ')]) };
    let desired = {
        role: 'control',
        connected: true,
        acceptLyrics: true,
        track: { key: 'k1', title: '歌一', artist: '手一', album: '专一', cover: 'https://img.example/cover.jpg' },
        positionMs: 1000,
        paused: false,
        durationMs: 120000,
        hostLyrics: {
            key: 'k1',
            lines: [
                { s: 1, e: 4, t: '第一句', tr: 'line one', w: [{ t: '第一', s: 1, e: 2 }, { t: '句', s: 2, e: 4 }] },
                { s: 4, e: 7, t: '第二句', tr: '', w: [] },
            ],
        },
        localLyrics: null,
    };
    const pusher = stagePush.createStagePusher({
        log: logger,
        getDesired: () => desired,
        options: {
            env: { FOLIA_STAGE_CONNECTION_FILE: connFile },
            tickMs: 45,
            clockIntervalMs: 220,
            retryMs: 70,
            requestTimeoutMs: 800,
            connectionRefreshMs: 150,
            logThrottleMs: 60000,
        },
    });
    const state = stage.state;
    const lyricsReqs = () => state.requests.filter(isLyrics);
    const clockReqs = () => state.requests.filter(isClock);
    const clearReqs = () => state.requests.filter(isClear);
    // 本测试不启定时器，手动驱动 tick 直到条件满足（避免定时抖动/竞态）。
    const drive = async (check, timeoutMs = 2500, label = '') => {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            await pusher.tick();
            if (await check()) return true;
            await wait(30);
        }
        throw new Error('drive 超时：' + label);
    };

    // 首次：POST /stage/lyrics（含位置/暂停 → 有 clock 的会话）。tick 可手动驱动，避免定时抖动。
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 1, '首次 tick 应 POST /stage/lyrics');
    const first = lyricsReqs()[0];
    assert.strictEqual(first.token, 'push-token', '带 Bearer token');
    assert.strictEqual(first.body.title, '歌一');
    assert.strictEqual(first.body.artist, '手一');
    assert.strictEqual(first.body.album, '专一');
    assert.strictEqual(first.body.coverUrl, 'https://img.example/cover.jpg');
    assert.strictEqual(first.body.durationMs, 120000);
    assert.strictEqual(first.body.positionMs, 1000);
    assert.strictEqual(first.body.paused, false);
    assert.strictEqual(first.body.lyricSource.type, 'local');
    assert.strictEqual(first.body.lyricSource.formatHint, 'enhanced-lrc');
    assert.ok(first.body.lyricSource.lrcContent.includes('<00:01.00>第一<00:02.00>句'));
    assert.strictEqual(first.body.lyricSource.tLrcContent, '[00:01.00]line one');
    let st = pusher.status();
    assert.strictEqual(st.available, true);
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.lyricLines, 2);
    assert.strictEqual(st.lyricsSource, 'host');
    assert.strictEqual(st.trackKey, 'k1');
    assert.strictEqual(st.sessionUpdatedAt, state.sessionUpdatedAt);
    assert.strictEqual(st.lastError, '');
    assert.strictEqual(st.connectionFile, connFile);
    console.log('ok  Stage 推送器：首次 POST /stage/lyrics（曲目/封面/时长/位置/暂停/enhanced LRC+翻译）');

    // 同一会话：进度/暂停用 clock（周期纠偏），不重复 POST lyrics。
    await drive(() => clockReqs().length >= 1, 2500, '周期 clock');
    const firstClock = clockReqs()[0];
    assert.strictEqual(firstClock.body.sessionUpdatedAt, state.sessionUpdatedAt);
    assert.strictEqual(firstClock.body.positionMs, 1000);
    assert.strictEqual(firstClock.body.paused, false);
    assert.strictEqual(lyricsReqs().length, 1, '同一会话不重复 POST lyrics');
    // 播放推进：把期望位置改到 1300，再等周期 clock。
    desired.positionMs = 1300;
    await drive(() => clockReqs().some(req => req.body.positionMs === 1300), 2500, '进度 clock 1300');
    // 暂停 → 立即 clock paused=true。
    desired.paused = true;
    await drive(() => clockReqs().some(req => req.body.paused === true), 2500, '暂停 clock');
    // 暂停中拖动 → clock 位置跳变。
    desired.positionMs = 45000;
    await drive(() => clockReqs().some(req => req.body.paused === true && req.body.positionMs === 45000), 2500, '拖动 clock');
    // 恢复播放 → clock paused=false。
    desired.paused = false;
    desired.positionMs = 46000;
    await drive(() => clockReqs().some(req => req.body.paused === false && req.body.positionMs === 46000), 2500, '恢复 clock');
    console.log('ok  Stage 推送器：同一会话用 /stage/lyrics/clock 纠偏（进度/暂停/拖动/恢复），不重复 POST');

    // 换歌：新会话 + 新歌词；换歌词（同曲）也重推。
    desired.track = { key: 'k2', title: '歌二', artist: '手二', album: '', cover: '' };
    desired.hostLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '二一', w: [] }, { s: 2, e: 4, t: '二二', w: [] }] };
    desired.positionMs = 0;
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 2, '换歌重推 /stage/lyrics');
    assert.strictEqual(lyricsReqs()[1].body.title, '歌二');
    assert.strictEqual(lyricsReqs()[1].body.lyricSource.formatHint, 'lrc');
    assert.ok(lyricsReqs()[1].body.lyricSource.lrcContent.includes('二一'));
    assert.ok(lyricsReqs()[1].body.lyricSource.tLrcContent === undefined);
    assert.strictEqual(pusher.status().trackKey, 'k2');
    desired.hostLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '改词一', w: [] }, { s: 2, e: 4, t: '改词二', w: [] }] };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 3, '换歌词重推 /stage/lyrics');
    assert.ok(lyricsReqs()[2].body.lyricSource.lrcContent.includes('改词一'));
    console.log('ok  Stage 推送器：换歌/换歌词重推新会话');

    // 不接受歌词：忽略被控端歌词；本机匹配歌词优先；没有则只投曲目（不传 lyricSource）。
    desired.acceptLyrics = false;
    desired.hostLyrics = { key: 'k2', lines: [{ s: 0, e: 1, t: '被控端不该用', w: [] }, { s: 1, e: 2, t: 'x', w: [] }] };
    desired.localLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '本机一', w: [] }, { s: 2, e: 4, t: '本机二', w: [] }], source: 'lrclib' };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 4, '不接受歌词时用本机匹配歌词重推');
    assert.ok(lyricsReqs()[3].body.lyricSource.lrcContent.includes('本机一'));
    assert.ok(!lyricsReqs()[3].body.lyricSource.lrcContent.includes('被控端不该用'));
    assert.strictEqual(pusher.status().lyricsSource, 'local');
    assert.strictEqual(pusher.status().lyricLines, 2);
    desired.localLyrics = null;
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 5, '没有本机歌词时只投曲目（新会话无 lyricSource）');
    assert.strictEqual(lyricsReqs()[4].body.lyricSource, undefined);
    assert.strictEqual(pusher.status().active, true);
    assert.strictEqual(pusher.status().lyricLines, 0);
    assert.strictEqual(pusher.status().lyricsSource, 'none');
    // 接受歌词 + 被控端无词 + 本机匹配有词 → 本机兜底。
    desired.acceptLyrics = true;
    desired.hostLyrics = null;
    desired.localLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '兜底一', w: [] }, { s: 2, e: 4, t: '兜底二', w: [] }], source: 'lrclib' };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 6);
    assert.ok(lyricsReqs()[5].body.lyricSource.lrcContent.includes('兜底一'));
    assert.strictEqual(pusher.status().lyricsSource, 'local');
    // key 不匹配的本机歌词不投。
    desired.localLyrics = { key: 'other', lines: [{ s: 0, e: 1, t: 'wrong', w: [] }, { s: 1, e: 2, t: 'wrong2', w: [] }] };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 7, 'key 不匹配 → 回到只投曲目');
    assert.strictEqual(lyricsReqs()[6].body.lyricSource, undefined);
    console.log('ok  Stage 推送器：acceptLyrics=false 用本机匹配歌词、无词只投曲目；接受时被控端优先、本机兜底；key 对齐');

    // 断连 / 无歌 / 切角色 → DELETE /stage/state。
    desired.localLyrics = null;
    desired.hostLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '二一', w: [] }, { s: 2, e: 4, t: '二二', w: [] }] };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 8, '恢复有词会话');
    desired.connected = false;
    await pusher.tick();
    assert.strictEqual(clearReqs().length, 1, '断连清空 Stage');
    assert.strictEqual(pusher.status().active, false);
    assert.strictEqual(pusher.status().available, true);
    assert.strictEqual(pusher.status().lastError, '');
    await pusher.tick();
    assert.strictEqual(clearReqs().length, 1, '清空后不重复 DELETE');
    desired.connected = true;
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 9, '重连重新投送');
    desired.track = null;
    await pusher.tick();
    assert.strictEqual(clearReqs().length, 2, '无歌清空 Stage');
    desired.track = { key: 'k2', title: '歌二', artist: '手二' };
    desired.hostLyrics = { key: 'k2', lines: [{ s: 0, e: 2, t: '二一', w: [] }, { s: 2, e: 4, t: '二二', w: [] }] };
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 10, '有歌重新投送');
    desired.role = 'host';
    await pusher.tick();
    assert.strictEqual(clearReqs().length, 3, '切到被控端清空 Stage');
    desired.role = 'control';
    await pusher.tick();
    assert.strictEqual(lyricsReqs().length, 11, '切回控制端重新投送');
    console.log('ok  Stage 推送器：断连/无歌/切角色清空，恢复后重新投送');

    // 时钟 409（舞台会话被换/清了）→ 重新 POST；不刷屏。
    state.mode.clockConflict = true;
    desired.paused = true;
    await drive(() => lyricsReqs().length >= 12, 3000, 'clock 409 后重新 POST');
    state.mode.clockConflict = false;
    assert.strictEqual(pusher.status().active, true);
    console.log('ok  Stage 推送器：clock 409 会话失效后重新投送');

    // 错误降级：500 不抛异常、有限重试、日志节流；恢复后清错。
    const logsBeforeFail = logs.length;
    state.failLyricsCount = 2;
    desired.track = { key: 'k3', title: '歌三', artist: '手三' };
    desired.hostLyrics = { key: 'k3', lines: [{ s: 0, e: 1, t: '三一', w: [] }, { s: 1, e: 2, t: '三二', w: [] }] };
    desired.positionMs = 0;
    desired.paused = false;
    await pusher.tick();
    assert.ok(pusher.status().lastError, '失败后 status.lastError 非空');
    const failLogs1 = logs.slice(logsBeforeFail).filter(entry => entry[1].includes('Stage 投送失败')).length;
    assert.ok(failLogs1 >= 1 && failLogs1 <= 1, '同一错误只记一次（本次 ' + failLogs1 + '）');
    // 再失败一次：节流窗口内不再刷日志。
    await wait(80);
    await pusher.tick();
    const failLogs2 = logs.slice(logsBeforeFail).filter(entry => entry[1].includes('Stage 投送失败')).length;
    assert.strictEqual(failLogs2, 1, '重复失败不刷日志');
    await drive(() => lyricsReqs().some(req => req.body.title === '歌三' && req.status === 200), 3000, '失败后重试成功');
    assert.strictEqual(pusher.status().lastError, '', '恢复后清错');
    console.log('ok  Stage 推送器：500 错误安静降级、重试恢复、日志节流');

    // 连接文件消失：不抛异常、available=false、只提示一次；恢复后重新投送。
    const missingBefore = logs.filter(entry => entry[1].includes('未找到 Stage 连接文件')).length;
    const lyricsBeforeMissing = lyricsReqs().length;
    fs.rmSync(connFile, { force: true });
    await wait(220);
    await pusher.tick();
    assert.strictEqual(pusher.status().available, false);
    const missingAfter = logs.filter(entry => entry[1].includes('未找到 Stage 连接文件')).length;
    assert.ok(missingAfter - missingBefore <= 1, '连接缺失只提示一次');
    writeConnection(dir, { port: state.port, baseUrl: state.baseUrl, token: 'push-token' });
    await wait(220);
    await drive(() => lyricsReqs().slice(lyricsBeforeMissing).some(req => req.body.title === '歌三' && req.status === 200), 3000, '连接恢复后重新投送');
    assert.strictEqual(lyricsReqs()[lyricsReqs().length - 1].body.title, '歌三');
    assert.strictEqual(pusher.status().available, true);
    console.log('ok  Stage 推送器：连接文件缺失/恢复安静处理');

    // 停用清空。
    const clearBeforeStop = clearReqs().length;
    await pusher.stop({ clear: true });
    assert.ok(clearReqs().length >= clearBeforeStop + 1, '停用清空 Stage');
    await stage.close();
    console.log('ok  Stage 推送器：停止时清空 Stage');
};

/* ============================================================ C. index 端到端 */

const testIndexIntegration = async () => {
    const stage = await startFakeStage();
    const dir = tempDir('folia-stage-index-');
    const connFile = writeConnection(dir, { port: stage.state.port, baseUrl: stage.state.baseUrl, token: 'index-token' });
    const hostStore = new Map();
    const hostPrefs = { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true, port: 45910 + Math.floor(Math.random() * 12) };
    const HOST_ID = { id: 'stage-host', name: '手机被控端', platform: 'android', version: '0.3.0' };
    const fakeHost = createLinkServer({
        log,
        getPrefs: () => hostPrefs,
        getIdentity: () => HOST_ID,
        store: { get: async key => hostStore.get(key), set: async (key, value) => { hostStore.set(key, value); } },
    });
    await fakeHost.start();
    const hostPort = fakeHost.status().port;
    fakeHost.setPairWindow(true);
    const FULL_CAPS = { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true };
    const initialLyrics = {
        key: 'k1', title: '远程歌', artist: '歌手甲', source: '',
        lines: [
            { s: 1, e: 4, t: '远程一', tr: '译一', ro: '', w: [{ t: '远程', s: 1, e: 2 }, { t: '一', s: 2, e: 4 }] },
            { s: 4, e: 8, t: '远程二', tr: '', ro: '', w: [] },
        ],
    };
    fakeHost.setState({
        at: Date.now(),
        track: { key: 'k1', title: '远程歌', artist: '歌手甲', album: '专辑甲', cover: 'https://img.example/cover.jpg', source: 'netease' },
        playing: true, state: 'playing', position: 10, duration: 100, volume: 0.6, muted: false, loop: 'off', liked: false, canLike: true,
        theme: { name: '主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#101010', isDaylight: false, wordColors: [] },
        styles: { mode: 'sonnet', modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin' }], background: 'latent', backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }], intensity: 'normal', tuningValues: {} },
        capabilities: FULL_CAPS,
    });
    fakeHost.setLyrics(initialLyrics);

    // 环境：只在测试里缩短 Stage 轮询/时钟；扫描指向假被控端；连接文件用显式 env（独占）。
    const keys = ['FOLIA_STAGE_CONNECTION_FILE', 'FOLIA_LINK_STAGE_DISABLE', 'FOLIA_LINK_STAGE_TICK_MS', 'FOLIA_LINK_STAGE_CLOCK_MS', 'FOLIA_LINK_STAGE_RETRY_MS', 'FOLIA_LINK_STAGE_REQUEST_TIMEOUT_MS', 'FOLIA_LINK_SCAN_HOSTS', 'FOLIA_LINK_SCAN_PORTS', 'FOLIA_LINK_AUTOSCAN', 'FOLIA_LINK_DISCOVERY_PORT'];
    const previousEnv = {};
    keys.forEach((key) => { previousEnv[key] = process.env[key]; });
    process.env.FOLIA_STAGE_CONNECTION_FILE = connFile;
    delete process.env.FOLIA_LINK_STAGE_DISABLE;
    process.env.FOLIA_LINK_STAGE_TICK_MS = '90';
    process.env.FOLIA_LINK_STAGE_CLOCK_MS = '450';
    process.env.FOLIA_LINK_STAGE_RETRY_MS = '120';
    process.env.FOLIA_LINK_STAGE_REQUEST_TIMEOUT_MS = '900';
    process.env.FOLIA_LINK_SCAN_HOSTS = '127.0.0.1';
    process.env.FOLIA_LINK_SCAN_PORTS = String(hostPort);
    process.env.FOLIA_LINK_AUTOSCAN = '0';
    process.env.FOLIA_LINK_DISCOVERY_PORT = String(45940 + Math.floor(Math.random() * 15));

    const handlers = new Map();
    const disposers = [];
    const api = {
        log,
        manifest: { id: 'folia-link', version: '0.3.0', permissions: ['playback.read', 'playback.control', 'filesystem.data', 'theme.write', 'net.fetch'] },
        host: { folia: { major: 2, minor: 0, patch: 0 } },
        storage: { get: async key => hostStore.get('mod:' + key), set: async (key, value) => { hostStore.set('mod:' + key, value); } },
        rpc: {
            handle: (name, handler) => {
                if (handlers.has(name)) throw new Error('duplicate handler ' + name);
                handlers.set(name, handler);
            },
            send: () => undefined,
        },
        onDispose: (fn) => { disposers.push(fn); },
    };
    require('../index.cjs')(api);
    await wait(500);
    const lyricsReqs = () => stage.state.requests.filter(isLyrics);
    const clockReqs = () => stage.state.requests.filter(isClock);
    const clearReqs = () => stage.state.requests.filter(isClear);
    const lastLyrics = () => lyricsReqs()[lyricsReqs().length - 1];

    const status0 = await handlers.get('status')();
    assert.strictEqual(status0.role, 'host');
    assert.ok(status0.stage && status0.stage.available === true, '启动后即发现 Stage 连接文件');
    assert.strictEqual(status0.stage.active, false, '被控端角色不投送 Stage');
    assert.strictEqual(typeof status0.prefsRev, 'number');
    assert.strictEqual(lyricsReqs().length, 0, 'host 角色不应写 Stage');
    console.log('ok  index：启动时定位 Stage 连接文件，host 角色不投送');

    // 切到控制端 + 连假被控端（connectLink 自动切角色、配对；Stage 开始投送）。
    const linkRes = await handlers.get('connectLink')(fakeHost.status().linkUrl);
    assert.strictEqual(linkRes.ok, true, 'connectLink 应连上假被控端');
    await waitFor(() => lyricsReqs().length >= 1, 4000, 'index → Stage POST /stage/lyrics');
    const first = lyricsReqs()[0];
    assert.strictEqual(first.token, 'index-token');
    assert.strictEqual(first.body.title, '远程歌');
    assert.strictEqual(first.body.artist, '歌手甲');
    assert.strictEqual(first.body.album, '专辑甲');
    assert.strictEqual(first.body.coverUrl, 'https://img.example/cover.jpg');
    assert.strictEqual(first.body.durationMs, 100000);
    assert.ok(first.body.positionMs >= 9500 && first.body.positionMs <= 15000, '位置≈10s（实际 ' + first.body.positionMs + 'ms）');
    assert.strictEqual(first.body.paused, false);
    assert.strictEqual(first.body.lyricSource.formatHint, 'enhanced-lrc');
    assert.ok(first.body.lyricSource.lrcContent.includes('<00:01.00>远程<00:02.00>一'));
    assert.strictEqual(first.body.lyricSource.tLrcContent, '[00:01.00]译一');
    let cs = await handlers.get('controlStatus')();
    assert.strictEqual(cs.stage.active, true);
    assert.strictEqual(cs.stage.lyricLines, 2);
    assert.strictEqual(cs.stage.lyricsSource, 'host');
    assert.strictEqual(cs.stage.trackKey, 'k1');
    const stageStatusRpc = await handlers.get('stageStatus')();
    assert.strictEqual(stageStatusRpc.active, true);
    assert.strictEqual(stageStatusRpc.lyricLines, 2);
    console.log('ok  index：控制端连上后 Stage 收到曲目/封面/位置/逐字歌词+翻译');

    // 乐观设置后端：prefs 立即返回新值；并发 status/controlStatus 等 prefs 落完后返回新值。
    const firstRev = status0.prefsRev;
    const p1 = handlers.get('prefs')({ deviceName: '改名电脑', allowTransport: false, allowPair: false });
    const s1 = handlers.get('status')();
    const [p1Res, s1Res] = await Promise.all([p1, s1]);
    assert.strictEqual(p1Res.deviceName, '改名电脑', 'prefs 立即返回新设备名');
    assert.strictEqual(p1Res.permissions.allowTransport, false);
    assert.strictEqual(p1Res.allowPair, false);
    assert.ok(p1Res.prefsRev > firstRev, 'prefsRev 递增');
    assert.strictEqual(s1Res.deviceName, '改名电脑', '并发 status 也不返回旧设备名');
    assert.strictEqual(s1Res.permissions.allowTransport, false, '并发 status 返回新权限');
    assert.strictEqual(s1Res.permissions.allowPair, false, '并发 status 返回新 allowPair');
    assert.strictEqual(s1Res.allowPair, false);
    assert.strictEqual(s1Res.prefsRev, p1Res.prefsRev, 'status 与 prefs 同一 prefsRev');
    // accept 即时生效并反映在 controlStatus；allowPair 恢复。
    const p2 = handlers.get('prefs')({ acceptLyrics: false, acceptTheme: false, acceptStyle: true, allowTransport: true, allowPair: true });
    const c2 = handlers.get('controlStatus')();
    const [p2Res, c2Res] = await Promise.all([p2, c2]);
    assert.strictEqual(p2Res.accept.lyrics, false);
    assert.strictEqual(p2Res.accept.theme, false);
    assert.strictEqual(p2Res.accept.style, true);
    assert.strictEqual(c2Res.accept.lyrics, false, '并发 controlStatus 返回新 accept');
    assert.strictEqual(c2Res.accept.style, true);
    assert.strictEqual(c2Res.prefsRev, p2Res.prefsRev, 'controlStatus 与 prefs 同一 prefsRev');
    assert.strictEqual(c2Res.state && c2Res.state.track && c2Res.state.track.title, '远程歌', 'controlStatus 仍带远程 state');
    // 快速连续切角色：按顺序落地，最后一次生效，不来回弹。
    const r1 = handlers.get('prefs')({ role: 'host' });
    const r2 = handlers.get('prefs')({ role: 'control' });
    const [r1Res, r2Res] = await Promise.all([r1, r2]);
    assert.strictEqual(r1Res.role, 'host');
    assert.strictEqual(r2Res.role, 'control');
    const afterToggle = await handlers.get('status')();
    assert.strictEqual(afterToggle.role, 'control', '最后一次角色设置生效');
    assert.strictEqual(afterToggle.running, false);
    // 恢复默认接受开关，继续阶段测试。
    await handlers.get('prefs')({ acceptLyrics: true, acceptTheme: true, acceptStyle: false });
    console.log('ok  index：prefs 串行并立即返回新值；并发 status/controlStatus 不弹旧值；快速切角色按序落地');
    // 连续切角色会重启控制端（连接断开）；重新连接后继续验证 Stage 投送。
    const reconnectAfterRoleToggle = await handlers.get('connectLink')(fakeHost.status().linkUrl);
    assert.strictEqual(reconnectAfterRoleToggle.ok, true, '切角色后重新连接');
    await waitFor(() => lastLyrics() && lastLyrics().body.lyricSource && lastLyrics().body.lyricSource.lrcContent.includes('远程<00:02.00>一'), 5000, '重连后恢复 Stage 投送');

    // acceptLyrics=false：不取被控端歌词 → Stage 先只投曲目；stageLyrics RPC 交本机匹配歌词 → Stage 用本机词。
    await handlers.get('prefs')({ acceptLyrics: false });
    await waitFor(() => lastLyrics() && lastLyrics().body.title === '远程歌' && !lastLyrics().body.lyricSource, 5000, 'acceptLyrics=false 后 Stage 只投曲目');
    cs = await handlers.get('controlStatus')();
    assert.strictEqual(cs.stage.active, true);
    assert.strictEqual(cs.stage.lyricLines, 0);
    assert.strictEqual(cs.stage.lyricsSource, 'none');
    const localDoc = { key: 'k1', title: '远程歌', artist: '歌手甲', source: 'lrclib', lines: [{ s: 0, e: 2, t: '本机词一', tr: 'local one', ro: '', w: [] }, { s: 2, e: 4, t: '本机词二', tr: '', ro: '', w: [] }] };
    const slRes = await handlers.get('stageLyrics')(localDoc);
    assert.strictEqual(slRes.ok, true);
    await waitFor(() => lastLyrics() && lastLyrics().body.lyricSource && lastLyrics().body.lyricSource.lrcContent.includes('本机词一'), 4000, 'stageLyrics RPC → Stage 用本机歌词');
    assert.strictEqual(lastLyrics().body.lyricSource.formatHint, 'lrc');
    assert.strictEqual(lastLyrics().body.lyricSource.tLrcContent, '[00:00.00]local one');
    cs = await handlers.get('controlStatus')();
    assert.strictEqual(cs.stage.lyricsSource, 'local');
    assert.strictEqual(cs.stage.lyricLines, 2);
    // 再接受歌词：被控端歌词回来后切回被控端（host 优先于本机）。
    await handlers.get('prefs')({ acceptLyrics: true });
    await waitFor(() => lastLyrics() && lastLyrics().body.lyricSource && lastLyrics().body.lyricSource.lrcContent.includes('远程<00:02.00>一'), 5000, '重新接受歌词 → Stage 切回被控端歌词');
    assert.strictEqual((await handlers.get('controlStatus')()).stage.lyricsSource, 'host');
    console.log('ok  index：acceptLyrics=false → 只投曲目 + stageLyrics 本机匹配；接受后切回被控端歌词');

    // 换歌 + 换歌词重推（新会话）；舞台时钟随暂停/进度更新。
    const sessionBefore = (await handlers.get('controlStatus')()).stage.sessionUpdatedAt;
    fakeHost.setLyrics({ key: 'k2', title: '第二首', artist: '歌手乙', source: '', lines: [{ s: 0, e: 3, t: '二一', tr: '', ro: '', w: [] }, { s: 3, e: 6, t: '二二', tr: '', ro: '', w: [] }] });
    fakeHost.setState({ at: Date.now(), track: { key: 'k2', title: '第二首', artist: '歌手乙', album: '', cover: '', source: 'netease' }, playing: true, state: 'playing', position: 5, duration: 80, volume: 0.6, muted: false, loop: 'off', liked: false, canLike: true, capabilities: FULL_CAPS });
    await waitFor(() => lastLyrics() && lastLyrics().body.title === '第二首' && lastLyrics().body.lyricSource && lastLyrics().body.lyricSource.lrcContent.includes('二一'), 6000, '换歌/换歌词重推');
    cs = await handlers.get('controlStatus')();
    assert.strictEqual(cs.stage.trackKey, 'k2');
    assert.notStrictEqual(cs.stage.sessionUpdatedAt, sessionBefore, '换歌产生新会话');
    // 暂停 → clock paused=true；恢复 + 拖动 → clock paused=false 且位置跳变。
    fakeHost.setState({ at: Date.now(), track: { key: 'k2', title: '第二首', artist: '歌手乙', album: '', cover: '', source: 'netease' }, playing: false, state: 'paused', position: 20, duration: 80, volume: 0.6, muted: false, loop: 'off', liked: false, canLike: true, capabilities: FULL_CAPS });
    await waitFor(() => clockReqs().some(req => req.body.paused === true && req.body.positionMs >= 19500 && req.body.positionMs <= 22000), 5000, '暂停 clock');
    assert.strictEqual(lyricsReqs().filter(req => req.body.title === '第二首').length, 1, '暂停只发 clock 不重推歌词');
    fakeHost.setState({ at: Date.now(), track: { key: 'k2', title: '第二首', artist: '歌手乙', album: '', cover: '', source: 'netease' }, playing: true, state: 'playing', position: 50, duration: 80, volume: 0.6, muted: false, loop: 'off', liked: false, canLike: true, capabilities: FULL_CAPS });
    await waitFor(() => clockReqs().some(req => req.body.paused === false && req.body.positionMs >= 49500 && req.body.positionMs <= 53000), 5000, '恢复/拖动 clock');
    assert.strictEqual(lyricsReqs().filter(req => req.body.title === '第二首').length, 1, '进度变化不重推歌词');
    console.log('ok  index：换歌/换歌词重推新会话；暂停/恢复/拖动只发 clock');

    // 断开 → 清空 Stage。
    const clearBefore = clearReqs().length;
    await handlers.get('disconnect')();
    await waitFor(() => clearReqs().length >= clearBefore + 1, 3000, '断开清空 Stage');
    cs = await handlers.get('controlStatus')();
    assert.strictEqual(cs.stage.active, false);
    assert.strictEqual(cs.stage.available, true);
    assert.strictEqual(cs.stage.lastError, '');
    console.log('ok  index：断开被控端 → DELETE /stage/state');

    // 重新连上（已存 token 直连）；切到被控端角色 → 清空。
    const lyricsBeforeRe = lyricsReqs().length;
    const re = await handlers.get('connectLink')(fakeHost.status().linkUrl);
    assert.strictEqual(re.ok, true);
    await waitFor(() => lyricsReqs().length > lyricsBeforeRe && lastLyrics().body.title === '第二首' && lastLyrics().body.lyricSource, 5000, '重连后重新投送');
    const clearBeforeHost = clearReqs().length;
    const backHost = await handlers.get('prefs')({ role: 'host' });
    assert.strictEqual(backHost.role, 'host');
    assert.strictEqual(backHost.running, true);
    await waitFor(() => clearReqs().length >= clearBeforeHost + 1, 3000, '切到被控端清空 Stage');
    assert.strictEqual((await handlers.get('controlStatus')()).stage.active, false);
    console.log('ok  index：重连重新投送；切到被控端 → 清空 Stage');

    // 再切回控制端并连接；停用模组 → 清空 Stage、收干净。
    const backControl = await handlers.get('prefs')({ role: 'control' });
    assert.strictEqual(backControl.role, 'control');
    const lyricsBeforeRe2 = lyricsReqs().length;
    const re2 = await handlers.get('connectLink')(fakeHost.status().linkUrl);
    assert.strictEqual(re2.ok, true);
    await waitFor(() => lyricsReqs().length > lyricsBeforeRe2 && lastLyrics().body.title === '第二首' && lastLyrics().body.lyricSource, 5000, '再次连接后投送');
    await wait(200);
    const clearBeforeDispose = clearReqs().length;
    await disposers[0]();
    await waitFor(() => clearReqs().length >= clearBeforeDispose + 1, 3500, '停用清空 Stage');
    const afterDispose = await handlers.get('status')();
    assert.strictEqual(afterDispose.running, false, '停用后本机服务停止');
    console.log('ok  index：停用模组 → 清空 Stage 并 dispose');

    // 还原环境（测试进程随后退出；保持干净）。
    keys.forEach((key) => {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
    });
    await fakeHost.stop().catch(() => undefined);
    await stage.close();
};

const main = async () => {
    await testConnectionAndLrc();
    await testPusher();
    await testIndexIntegration();
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
