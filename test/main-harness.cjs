'use strict';

// test/main-harness.cjs
// 不启 Electron，用假的 api 跑一遍 index.cjs：验证 rpc 名字、设置落地、状态转发、命令队列、关掉联动后端口释放。
// 跑法：node test/main-harness.cjs

const assert = require('assert');
const http = require('http');

const log = {
    info: () => {},
    warn: (...args) => console.error('[warn]', ...args),
    error: (...args) => console.error('[error]', ...args),
};

const post = (port, route, body, token) => new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: route,
        headers: {
            'content-type': 'application/json',
            'content-length': payload.length,
            ...(token ? { 'x-folia-token': token } : {}),
        },
    }, (res) => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                json = null;
            }
            resolve({ status: res.statusCode, json });
        });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
});

const get = (port, route, token) => new Promise((resolve, reject) => {
    const req = http.get({
        host: '127.0.0.1',
        port,
        path: route,
        headers: token ? { 'x-folia-token': token } : {},
    }, (res) => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const main = async () => {
    const store = new Map();
    const handlers = new Map();
    const disposers = [];
    let disposed = false;

    const api = {
        log,
        manifest: { id: 'folia-link', version: '0.1.0', permissions: ['playback.read', 'playback.control', 'filesystem.data'] },
        host: { folia: { major: 0, minor: 8, patch: 2 } },
        storage: {
            get: async key => store.get(key),
            set: async (key, value) => { store.set(key, value); },
        },
        rpc: {
            handle: (name, handler) => {
                if (handlers.has(name)) throw new Error(`duplicate handler ${name}`);
                if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error(`bad rpc name ${name}`);
                handlers.set(name, handler);
            },
            send: () => {},
        },
        onDispose: (fn) => { disposers.push(fn); },
    };

    require('../index.cjs')(api);
    await wait(400);

    ['status', 'prefs', 'state', 'commands', 'queue', 'lyrics', 'rotate', 'revoke', 'restart'].forEach((name) => {
        assert.ok(handlers.has(name), `应该注册 rpc ${name}`);
    });
    console.log('ok  rpc 名字齐全');

    const status = await handlers.get('status')();
    assert.strictEqual(status.running, true, '模组被启用时服务就该起来');
    assert.ok(status.qr.startsWith('<svg'), '状态里应带回二维码 SVG');
    assert.ok(status.linkUrl.startsWith('https://dl.folia-ce.cn/#'), '二维码内容应是下载页链接，参数放 # 后面');
    assert.ok(status.linkUrl.includes('h=') && status.linkUrl.includes('c='), '链接里要带局域网地址和配对码');
    const port = status.port;
    console.log(`ok  服务由 index.cjs 起在 ${port}，二维码是 ${status.linkUrl}`);

    const snapshot = {
        at: Date.now(),
        track: { key: 'k', title: '联动测试', artist: '歌手' },
        playing: true,
        position: 3,
        duration: 180,
        volume: 0.5,
        muted: false,
        lyric: null,
        queue: null,
    };
    const pushed = await handlers.get('state')(snapshot);
    assert.deepStrictEqual(pushed, { ok: true });
    console.log('ok  状态从 rpc 进到服务');

    await handlers.get('pairWindow')(true);
    const pair = await post(port, '/api/pair', { code: status.code });
    assert.strictEqual(pair.status, 200);
    const token = pair.json.token;

    const stateAnswer = await get(port, '/api/state', token);
    assert.strictEqual(stateAnswer.status, 200);
    assert.ok(stateAnswer.text.includes('联动测试'));
    console.log('ok  配对后手机能读到状态');

    // 完整队列单独走 rpc → /api/queue
    const queued = await handlers.get('queue')({
        version: 'v1',
        kind: 'queue',
        currentIndex: 2,
        items: [
            { i: 0, t: '一', a: 'a' },
            { i: 1, t: '二', a: 'b' },
            { i: 2, t: '三', a: 'c' },
        ],
    });
    assert.deepStrictEqual(queued, { ok: true });
    const queueAnswer = await get(port, '/api/queue', token);
    assert.strictEqual(queueAnswer.status, 200);
    const queueJson = JSON.parse(queueAnswer.text);
    assert.strictEqual(queueJson.items.length, 3);
    assert.strictEqual(queueJson.index, 2);
    console.log('ok  完整队列从 rpc 进到服务');

    const lyricPushed = await handlers.get('lyrics')({
        key: 'k1',
        title: '联动测试',
        artist: '歌手',
        lines: [
            { s: 0, e: 1, t: '一', w: [{ t: '一', s: 0, e: 0.4 }] },
            { s: 1, e: 2, t: '二', w: [] },
        ],
    });
    assert.strictEqual(lyricPushed.ok, true);
    assert.ok(Number(lyricPushed.rev) > 0, '推歌词应回一个版本号（手机据此回执）');
    const lyricAnswer = await get(port, '/api/lyrics', token);
    assert.strictEqual(lyricAnswer.status, 200);
    assert.strictEqual(JSON.parse(lyricAnswer.text).lines.length, 2);
    console.log('ok  歌词从 rpc 进到服务');

    const command = await post(port, '/api/cmd', { cmd: 'pause' }, token);
    assert.strictEqual(command.status, 200);
    const pending = await handlers.get('commands')(0);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].cmd, 'pause');
    console.log('ok  命令轮到客户端取走');

    // 端口改了：服务要搬过去，旧端口放掉。总开关在 Folia 的模组面板，不在这里。
    const moved = await handlers.get('prefs')({ port: 45998 });
    assert.strictEqual(moved.running, true);
    assert.strictEqual(moved.port, 45998, '改端口要真的搬过去');
    await assert.rejects(get(port, '/api/ping'), '旧端口应该已经释放');
    console.log('ok  改端口搬过去了，旧端口释放');

    // 不允许控制时，命令必须被拒（这个开关仍然在面板上）。
    const movedPort = moved.port;
    await handlers.get('pairWindow')(true);
    const token2 = (await post(movedPort, '/api/pair', { code: (await handlers.get('status')()).code })).json.token;
    await handlers.get('prefs')({ allowControl: false });
    const blocked = await post(movedPort, '/api/cmd', { cmd: 'next' }, token2);
    assert.strictEqual(blocked.status, 403, '关掉控制权后命令应被拒');
    console.log('ok  关掉控制权立刻生效');

    disposed = true;
    await handlers.get('revoke')();
    const revoked = await get(movedPort, '/api/state', token2);
    assert.strictEqual(revoked.status, 401);
    console.log('ok  清空配对后 token 失效');

    const disposer = disposers[0];
    assert.ok(typeof disposer === 'function');
    await disposer();
    await assert.rejects(get(movedPort, '/api/ping'), 'dispose 后端口应该放掉');
    console.log('ok  dispose 收干净');

    console.log('\n全部通过');
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exitCode = 1;
});
