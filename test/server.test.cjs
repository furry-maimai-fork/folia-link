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
    const server = createLinkServer({
        log,
        getPrefs: () => ({ enabled: true, allowControl: true, allowPair: true, port: 45999 }),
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
