'use strict';

// test/server.test.cjs
// 不启 Electron 也能测：直接跑局域网服务，用真的 HTTP 请求走一遍配对、状态、队列、SSE、命令，
// 再把下载二维码的 SVG 光栅化后交给 jsQR 解回来，确认手机相机扫到的是下载地址。
// 跑法：node test/server.test.cjs

const assert = require('assert');
const http = require('http');
const jsQR = require('./jsQR.js');

const { createLinkServer } = require('../lib/server.cjs');
const { qrSvg } = require('../lib/qrSvg.cjs');
const { parsePairLink } = require('../lib/pairLink.cjs');

const IDENTITY = { id: 'host-device-test', name: '测试主机', platform: 'win32', version: '0.3.0' };

const log = {
    info: () => {},
    warn: (...args) => console.error('[warn]', ...args),
    error: (...args) => console.error('[error]', ...args),
};

const call = (port, method, route, { body, token } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
        host: '127.0.0.1',
        port,
        method,
        path: route,
        headers: payload
            ? { 'content-type': 'application/json', 'content-length': payload.length, ...(token ? { 'x-folia-token': token } : {}) }
            : (token ? { 'x-folia-token': token } : {}),
    }, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                json = null;
            }
            resolve({ status: res.statusCode, text, json });
        });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
});

const readSseFrame = (port, token) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/api/events?t=${token}` }, (res) => {
        if (res.statusCode !== 200) {
            reject(new Error(`SSE 返回 ${res.statusCode}`));
            return;
        }
        let buffer = '';
        const onData = (chunk) => {
            buffer += chunk.toString('utf8');
            const match = /data: (.+)\n\n/.exec(buffer);
            if (match) {
                res.destroy();
                req.destroy();
                resolve(JSON.parse(match[1]));
            }
        };
        res.on('data', onData);
    });
    req.on('error', (error) => {
        if (error.code !== 'ECONNRESET') reject(error);
    });
    setTimeout(() => reject(new Error('SSE 超时')), 4000);
});

/** 把 qrSvg 的矩阵光栅化成 RGBA，放大 4 倍，交给 jsQR 解。 */
const decodeQr = (svg) => {
    const box = Number(/viewBox="0 0 (\d+) (\d+)"/.exec(svg)[1]);
    const dark = new Set();
    const re = /M(\d+) (\d+)h1v1h-1z/g;
    let match = re.exec(svg);
    while (match) {
        dark.add(`${match[1]},${match[2]}`);
        match = re.exec(svg);
    }
    const scale = 4;
    const size = (box + 4) * scale;
    const data = new Uint8ClampedArray(size * size * 4).fill(255);
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const cellX = Math.floor(x / scale) - 2;
            const cellY = Math.floor(y / scale) - 2;
            const isDark = dark.has(`${cellX},${cellY}`);
            const index = (y * size + x) * 4;
            const value = isDark ? 0 : 255;
            data[index] = value;
            data[index + 1] = value;
            data[index + 2] = value;
            data[index + 3] = 255;
        }
    }
    const result = jsQR(data, size, size);
    return result ? result.data : null;
};

const main = async () => {
    const store = new Map();
    const prefs = { enabled: true, allowControl: true, allowPair: true, port: 45999 };
    const server = createLinkServer({
        log,
        getPrefs: () => prefs,
        getIdentity: () => IDENTITY,
        store: {
            get: async key => store.get(key),
            set: async (key, value) => {
                store.set(key, value);
            },
        },
    });

    const status = await server.start();
    const port = status.port;
    assert.ok(port > 0, '服务应该监听上一个端口');
    console.log(`ok  服务起在 ${port}`);

    const ping = await call(port, 'GET', '/api/ping');
    assert.strictEqual(ping.json.needsPair, true, '还没配对时 needsPair 应为 true');
    console.log('ok  ping 需要配对');

    const page = await call(port, 'GET', '/');
    assert.strictEqual(page.status, 404, '不提供任何网页，只给 JSON 接口');
    console.log('ok  没有网页，只有接口');

    const badPair = await call(port, 'POST', '/api/pair', { body: { code: '000000' } });
    assert.strictEqual(badPair.status, 403, '错的配对码应被拒绝');
    console.log('ok  错码被拒');

    // 配对窗口：面板没开时 /api/pair 必须拒绝；打开后才允许配对。
    const closedPair = await call(port, 'POST', '/api/pair', { body: { code: '000000' } });
    assert.strictEqual(closedPair.status, 403);
    assert.strictEqual(closedPair.json.error, 'pair-window-closed', '面板没开时不能配对');
    server.setPairWindow(true);
    console.log('ok  配对窗口只在打开时允许配对');

    const statusNow = server.status();
    assert.ok(statusNow.linkUrl.startsWith('https://dl.folia-ce.cn/#'), '二维码参数应放在 # 片段里');
    const goodPair = await call(port, 'POST', '/api/pair', { body: { code: statusNow.code } });
    assert.strictEqual(goodPair.status, 200);
    const token = goodPair.json.token;
    assert.ok(token && token.length >= 20, '应发出一个 token');
    assert.notStrictEqual(server.status().code, statusNow.code, '配对成功后应换码');
    console.log('ok  扫码配对成功，配对码已轮换');

    const noToken = await call(port, 'GET', '/api/state');
    assert.strictEqual(noToken.status, 401, '没 token 不该读到状态');
    console.log('ok  无 token 被挡');

    server.setState({
        at: Date.now(),
        track: { key: 'a', title: '测试曲目', artist: '测试歌手' },
        playing: true,
        position: 12.5,
        duration: 200,
        volume: 0.8,
        muted: false,
        lyric: { i: 0, start: 10, end: 14, text: '第一行', words: [{ t: '第一行', s: 10, e: 14 }], next: { start: 14, text: '第二行' } },
    });
    const state = await call(port, 'GET', '/api/state', { token });
    assert.strictEqual(state.status, 200);
    assert.strictEqual(state.json.track.title, '测试曲目');
    assert.strictEqual(state.json.rev, 1, '推一次快照 rev 应加一');
    assert.strictEqual(state.json.queue.length, 0, '没推过队列时条数是 0');
    console.log('ok  状态读得到，rev 正确，队列正文不在状态里');

    // 完整队列：单独推、单独取
    server.setQueue({
        version: 'v1',
        kind: 'queue',
        currentIndex: 1,
        items: [{ i: 0, t: 'A', a: 'x' }, { i: 1, t: 'B', a: 'y' }, { i: 2, t: 'C', a: 'z' }],
    });
    const queueAnswer = await call(port, 'GET', '/api/queue', { token });
    assert.strictEqual(queueAnswer.status, 200);
    assert.strictEqual(queueAnswer.json.items.length, 3, '队列应完整返回');
    assert.strictEqual(queueAnswer.json.index, 1);
    const stateAfter = await call(port, 'GET', '/api/state', { token });
    assert.strictEqual(stateAfter.json.queue.length, 3, '状态里应带上队列条数');
    assert.strictEqual(stateAfter.json.queue.index, 1, '状态里应带上当前第几首');
    assert.ok(stateAfter.json.queue.rev >= 1, '队列版本号要能变');
    console.log('ok  完整队列单独可取，状态里只带版本与条数');

    const noTokenQueue = await call(port, 'GET', '/api/queue');
    assert.strictEqual(noTokenQueue.status, 401);
    console.log('ok  队列接口同样要 token');

    // 歌词：电脑上正在显示的那份，整份可取
    server.setLyrics({
        key: 'k1',
        title: '测试曲目',
        artist: '测试歌手',
        lines: [
            { s: 0, e: 1, t: '第一行', tr: '', ro: '', w: [{ t: '第', s: 0, e: 0.5 }] },
            { s: 1, e: 2, t: '第二行', tr: 'second', ro: '', w: [] },
        ],
    });
    const lyricAnswer = await call(port, 'GET', '/api/lyrics', { token });
    assert.strictEqual(lyricAnswer.status, 200);
    assert.strictEqual(lyricAnswer.json.lines.length, 2, '歌词应整份返回');
    assert.strictEqual(lyricAnswer.json.lines[0].w[0].t, '第', '逐字时间要带上');
    assert.strictEqual(lyricAnswer.json.title, '测试曲目');
    const stateWithLyrics = await call(port, 'GET', '/api/state', { token });
    assert.strictEqual(stateWithLyrics.json.lyrics.lines, 2, '状态里只带歌词行数与版本');
    console.log('ok  歌词整份可取，状态里只带版本');

    const noTokenLyrics = await call(port, 'GET', '/api/lyrics');
    assert.strictEqual(noTokenLyrics.status, 401);
    console.log('ok  歌词接口同样要 token');

    // 握手：手机收到歌词后回执，电脑据此判断要不要重推
    const ackAnswer = await call(port, 'POST', '/api/ack', { token, body: { kind: 'lyrics', rev: 3 } });
    assert.strictEqual(ackAnswer.status, 200);
    assert.strictEqual(server.ackState().lyrics, 3, '回执版本要记下来');
    const ackUnauthorized = await call(port, 'POST', '/api/ack', { body: { kind: 'lyrics', rev: 4 } });
    assert.strictEqual(ackUnauthorized.status, 401);
    console.log('ok  歌词回执（握手）');

    const sse = await readSseFrame(port, token);
    assert.strictEqual(sse.track.title, '测试曲目', 'SSE 第一帧应是完整快照');
    console.log('ok  SSE 推到手机');

    const cmd = await call(port, 'POST', '/api/cmd', { token, body: { cmd: 'toggle' } });
    assert.strictEqual(cmd.status, 200);
    const pending = server.takeCommands(0);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].cmd, 'toggle');
    assert.strictEqual(server.takeCommands(pending[0].seq).length, 0, '取过的命令不该再出现');
    console.log('ok  命令进队列并被取走');

    const control = await call(port, 'POST', '/api/cmd', { token, body: { cmd: 'seek', value: 42 } });
    assert.strictEqual(control.status, 200);
    assert.strictEqual(server.takeCommands(1)[0].value, 42);
    console.log('ok  带参数的命令');

    /* ============================================================ v2 协议覆盖 */
    const pingV2 = await call(port, 'GET', '/api/ping');
    assert.strictEqual(pingV2.json.app, 'folia-link', 'ping 继续带 app:folia-link 兼容旧端');
    assert.strictEqual(pingV2.json.product, 'folia-sync');
    assert.strictEqual(pingV2.json.proto, 2);
    assert.strictEqual(pingV2.json.id, IDENTITY.id);
    assert.strictEqual(pingV2.json.name, IDENTITY.name);
    assert.strictEqual(pingV2.json.platform, 'win32');
    assert.strictEqual(pingV2.json.version, '0.3.0');
    assert.strictEqual(pingV2.json.allowControl, true);
    assert.strictEqual(pingV2.json.allowPair, true);
    assert.strictEqual(typeof pingV2.json.pairWindowOpen, 'boolean');
    console.log('ok  ping v2 带 id/name/platform/proto，保留 app:folia-link');

    // 多客户端配对：pair 接收 client 信息；同 client.id 重配替换旧 token；按设备撤销。
    server.rotateCode();
    const codeA = server.status().code;
    const pairA = await call(port, 'POST', '/api/pair', { body: { code: codeA, client: { id: 'client-a', name: '手机 A', platform: 'android' } } });
    assert.strictEqual(pairA.status, 200);
    assert.ok(pairA.json.token && pairA.json.token.length >= 20);
    assert.deepStrictEqual(pairA.json.host, { id: IDENTITY.id, name: IDENTITY.name });
    assert.ok(pairA.json.permissions && pairA.json.permissions.allowTransport === true && pairA.json.permissions.allowPair === true);
    assert.ok(Number(pairA.json.now) > 0);
    const tokenA = pairA.json.token;
    const codeB = server.status().code;
    assert.notStrictEqual(codeB, codeA, '配对成功后换码，一码一设备');
    const pairB = await call(port, 'POST', '/api/pair', { body: { code: codeB, client: { id: 'client-b', name: '电脑 B', platform: 'win32' } } });
    assert.strictEqual(pairB.status, 200);
    const tokenB = pairB.json.token;
    const list1 = server.status().clientList;
    assert.ok(list1.some(entry => entry.id === 'client-a' && entry.name === '手机 A' && entry.platform === 'android'), 'token 记录客户端 id/name/platform');
    assert.ok(list1.some(entry => entry.id === 'client-b' && entry.name === '电脑 B' && entry.platform === 'win32'));
    // 同一台设备重配：旧 token 作废，token 数不增加。
    const countBefore = server.status().paired;
    server.rotateCode();
    const pairA2 = await call(port, 'POST', '/api/pair', { body: { code: server.status().code, client: { id: 'client-a', name: '手机 A', platform: 'android' } } });
    assert.strictEqual(pairA2.status, 200);
    const tokenA2 = pairA2.json.token;
    assert.strictEqual((await call(port, 'GET', '/api/state', { token: tokenA })).status, 401, '同设备重配后旧 token 失效');
    assert.strictEqual((await call(port, 'GET', '/api/state', { token: tokenA2 })).status, 200);
    assert.strictEqual(server.status().paired, countBefore, '同设备重配不增加设备数');
    // 按设备撤销：只影响该设备。
    const revokedA = server.revokeClient('client-a');
    assert.strictEqual(revokedA.removed, 1);
    assert.strictEqual((await call(port, 'GET', '/api/state', { token: tokenA2 })).status, 401);
    assert.strictEqual((await call(port, 'GET', '/api/state', { token: tokenB })).status, 200, '撤销 A 不影响 B');
    console.log('ok  pair 接收客户端信息，多客户端、同设备重配、按设备撤销');

    const pingWithToken = await call(port, 'GET', '/api/ping', { token: tokenB });
    assert.strictEqual(pingWithToken.json.needsPair, false, '带有效 token 时 needsPair=false');

    // 配对窗口关闭时 /api/pair 拒绝。
    server.setPairWindow(false);
    const closedPairV2 = await call(port, 'POST', '/api/pair', { body: { code: server.status().code, client: { id: 'client-c', name: 'C', platform: 'linux' } } });
    assert.strictEqual(closedPairV2.status, 403);
    assert.strictEqual(closedPairV2.json.error, 'pair-window-closed');
    server.setPairWindow(true);
    console.log('ok  配对窗口关闭时拒绝新配对');

    // v2 state：样式/主题内容变化才递增版本；权限/能力/客户端数/队列与歌词元信息齐备。
    const baseStyles = {
        mode: 'sonnet',
        modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin', tunable: true, tuningCount: 1 }, { id: 'machi', label: '街', kind: 'builtin' }],
        background: 'latent',
        backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }, { id: 'monet', label: 'Monet', kind: 'builtin' }],
        intensity: 'normal',
        tuningValues: { speed: 1 },
    };
    const baseTheme = { name: '桌面主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#aaaaaa', backgroundColor: '#101010', isDaylight: false, wordColors: [{ word: '爱', color: '#ff0000' }] };
    const fullCaps = { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true };
    const revBefore = (await call(port, 'GET', '/api/state', { token: tokenB })).json.rev;
    server.setState({ at: Date.now(), track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 3, duration: 200, volume: 0.6, muted: false, loop: 'all', liked: true, canLike: true, theme: baseTheme, styles: baseStyles, capabilities: fullCaps });
    const stateV2 = (await call(port, 'GET', '/api/state', { token: tokenB })).json;
    assert.strictEqual(stateV2.proto, 2);
    assert.strictEqual(stateV2.rev, revBefore + 1);
    assert.deepStrictEqual(stateV2.host, { id: IDENTITY.id, name: IDENTITY.name, platform: 'win32', version: '0.3.0' });
    assert.deepStrictEqual(stateV2.permissions, { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true });
    assert.deepStrictEqual(stateV2.capabilities, fullCaps);
    assert.deepStrictEqual(stateV2.theme, baseTheme);
    assert.deepStrictEqual(stateV2.styles, baseStyles);
    assert.strictEqual(stateV2.themeRev, 1, '首次有主题内容 themeRev=1');
    assert.strictEqual(stateV2.styleRev, 1, '首次有样式内容 styleRev=1');
    assert.ok(stateV2.clients && stateV2.clients.online >= 1, 'state.clients.online 在线数');
    assert.strictEqual(stateV2.queue.kind, 'queue');
    assert.ok(stateV2.lyrics && typeof stateV2.lyrics.lines === 'number');
    // 相同内容（即使 rev 增加）不递增 styleRev/themeRev。
    server.setState({ at: Date.now(), track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 4, duration: 200, theme: baseTheme, styles: baseStyles, capabilities: fullCaps });
    const stateSame = (await call(port, 'GET', '/api/state', { token: tokenB })).json;
    assert.strictEqual(stateSame.styleRev, 1, '样式内容没变 styleRev 不涨');
    assert.strictEqual(stateSame.themeRev, 1, '主题内容没变 themeRev 不涨');
    // 内容变化才递增。
    server.setState({ at: Date.now(), theme: baseTheme, styles: { ...baseStyles, mode: 'machi', intensity: 'chaotic' }, capabilities: fullCaps });
    const stateStyleChanged = (await call(port, 'GET', '/api/state', { token: tokenB })).json;
    assert.strictEqual(stateStyleChanged.styleRev, 2, '样式变化 styleRev+1');
    assert.strictEqual(stateStyleChanged.themeRev, 1, '主题没变 themeRev 不变');
    server.setState({ at: Date.now(), theme: { ...baseTheme, accentColor: '#00ffff' }, styles: { ...baseStyles, mode: 'machi', intensity: 'chaotic' }, capabilities: fullCaps });
    const stateThemeChanged = (await call(port, 'GET', '/api/state', { token: tokenB })).json;
    assert.strictEqual(stateThemeChanged.themeRev, 2, '主题变化 themeRev+1');
    console.log('ok  v2 state：权限/能力/主机信息/主题样式版本只随内容变化');

    // 权限组门控：按命令归组返回 403 {error:"permission", permission}。
    prefs.allowTransport = false;
    const pingNoTransport = await call(port, 'GET', '/api/ping');
    assert.strictEqual(pingNoTransport.json.allowControl, false, 'allowControl = allowTransport && allowVolume && allowQueue');
    const deniedNext = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'next' } });
    assert.strictEqual(deniedNext.status, 403);
    assert.strictEqual(deniedNext.json.error, 'permission');
    assert.strictEqual(deniedNext.json.permission, 'transport');
    prefs.allowVolume = false;
    const deniedVolume = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'mute', value: true } });
    assert.strictEqual(deniedVolume.status, 403);
    assert.strictEqual(deniedVolume.json.permission, 'volume');
    const allowedQueue = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'shuffle' } });
    assert.strictEqual(allowedQueue.status, 200, '未关闭的权限组仍可用');
    prefs.allowStyle = false;
    const deniedStyle = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'setStyle', value: 'sonnet' } });
    assert.strictEqual(deniedStyle.status, 403);
    assert.strictEqual(deniedStyle.json.permission, 'style');
    prefs.allowTransport = true;
    prefs.allowVolume = true;
    prefs.allowStyle = true;
    const unknownCmd = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'not-a-command' } });
    assert.strictEqual(unknownCmd.status, 409, '未知命令 409');
    assert.strictEqual(unknownCmd.json.error, 'unsupported');
    console.log('ok  命令权限映射：transport/volume/queue/style 各自 403，未知命令 409');

    // 能力（capabilities）门控：宿主说做不到 → 409 unsupported。
    const limitedCaps = { ...fullCaps, lyricsWrite: false, themeWrite: false, queueShuffle: false };
    server.setState({ at: Date.now(), theme: { ...baseTheme, accentColor: '#00ffff' }, styles: { ...baseStyles, mode: 'machi', intensity: 'chaotic' }, capabilities: limitedCaps });
    for (const cmd of ['setLyrics', 'setTheme', 'shuffle']) {
        const res = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd } });
        assert.strictEqual(res.status, 409, cmd + ' 应因能力不足被拒');
        assert.strictEqual(res.json.error, 'unsupported');
    }
    const playIndexOk = await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'playIndex', value: 0 } });
    assert.strictEqual(playIndexOk.status, 200, '队列点播能力仍开');
    console.log('ok  能力门控：不可用能力 409 unsupported');

    // setTheme / setLyrics / applyStyle 命令入队（值原样传给渲染端校验/应用）。
    server.setState({ at: Date.now(), theme: baseTheme, styles: baseStyles, capabilities: fullCaps });
    const maxSeq = Math.max(0, ...server.takeCommands(0).map(entry => entry.seq));
    const themeValue = { name: '手机主题', accentColor: '#00ff00', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#000000', isDaylight: false, wordColors: [{ word: '光', color: '#ffff00' }] };
    const lyricsValue = { key: 'k2', title: '另一首', artist: '歌手', source: 'remote', lines: [{ s: 0, e: 1, t: '第一行', tr: 'one', ro: '', w: [{ t: '第一', s: 0, e: 0.5 }] }, { s: 1, e: 2, t: '第二行', tr: '', ro: '', w: [] }] };
    const styleValue = { mode: 'sonnet', background: 'monet', intensity: 'chaotic', tuning: { speed: 2, unknownKey: 'ignored-later' } };
    assert.strictEqual((await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'setTheme', value: themeValue } })).status, 200);
    assert.strictEqual((await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'setLyrics', value: lyricsValue } })).status, 200);
    assert.strictEqual((await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'applyStyle', value: styleValue } })).status, 200);
    assert.strictEqual((await call(port, 'POST', '/api/cmd', { token: tokenB, body: { cmd: 'clearLyrics' } })).status, 200);
    const queuedV2 = server.takeCommands(maxSeq);
    const byCmd = cmd => queuedV2.find(entry => entry.cmd === cmd);
    assert.deepStrictEqual(byCmd('setTheme').value, themeValue, 'setTheme 原样入队');
    assert.deepStrictEqual(byCmd('setLyrics').value, lyricsValue, 'setLyrics 原样入队');
    assert.deepStrictEqual(byCmd('applyStyle').value, styleValue, 'applyStyle 原样入队');
    assert.ok(byCmd('clearLyrics'), 'clearLyrics 入队');
    console.log('ok  setTheme/setLyrics/applyStyle/clearLyrics 命令入队');

    // 二维码 v2：https://dl.folia-ce.cn/#v=2&h=&p=&c=&n=&d=&r=host；解码后能按链接协议解析。
    const v2Link = server.status().linkUrl;
    const decodedV2 = decodeQr(qrSvg(v2Link));
    assert.strictEqual(decodedV2, v2Link, 'v2 二维码应能解回链接');
    const parsedV2 = parsePairLink(decodedV2);
    assert.strictEqual(parsedV2.ok, true);
    assert.strictEqual(parsedV2.link.host, v2Link.includes('h=127.0.0.1') ? '127.0.0.1' : parsedV2.link.host);
    assert.strictEqual(parsedV2.link.port, port);
    assert.strictEqual(parsedV2.link.code, server.status().code);
    assert.strictEqual(parsedV2.link.name, IDENTITY.name);
    assert.strictEqual(parsedV2.link.deviceId, IDENTITY.id);
    assert.strictEqual(parsedV2.link.role, 'host');
    assert.strictEqual(parsedV2.link.version, 2);
    assert.ok(v2Link.startsWith('https://dl.folia-ce.cn/#v=2&'), '二维码参数在 # 片段里且带 v=2');
    assert.ok(!v2Link.includes('token'), '二维码里不放 token');
    console.log('ok  v2 配对链接与二维码：' + v2Link.replace(/c=\d+/, 'c=******'));

    const downloadUrl = 'https://dl.folia-ce.cn';
    const svg = qrSvg(downloadUrl);
    assert.ok(svg.startsWith('<svg'), '应产出 SVG');
    const decoded = decodeQr(svg);
    assert.strictEqual(decoded, downloadUrl, '下载二维码扫出来应正好是下载地址');
    console.log(`ok  下载二维码可解：${decoded}`);

    // 连续猜错 5 次：立刻换码并暂停配对，避免 6 位码被穷举。
    server.setPairWindow(true);
    const bruteCode = server.status().code;
    const wrongBase = (Number(bruteCode) + 1) % 1000000;
    let lastBrute;
    for (let i = 0; i < 5; i += 1) {
        const wrong = String((wrongBase + i) % 1000000).padStart(6, '0');
        lastBrute = await call(port, 'POST', '/api/pair', { body: { code: wrong } });
    }
    assert.strictEqual(lastBrute.status, 429, '连续猜错后应暂停配对');
    assert.ok(server.status().pairBlockedUntil > Date.now(), '应记录封禁截止时间');
    assert.notStrictEqual(server.status().code, bruteCode, '连续猜错后应换码');
    console.log('ok  连续猜错换码并暂停配对');

    server.rotateCode();
    const rotated = server.status().code;
    assert.strictEqual(rotated.length, 6);
    server.revokeAll();
    const afterRevoke = await call(port, 'GET', '/api/state', { token });
    assert.strictEqual(afterRevoke.status, 401, '清空配对后旧 token 应失效');
    console.log('ok  换码与清空配对');

    await server.stop();
    console.log('\n全部通过');
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exitCode = 1;
});
