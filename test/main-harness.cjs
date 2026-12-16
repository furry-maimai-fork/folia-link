'use strict';

// test/main-harness.cjs
// 不启 Electron，用假的 api 跑一遍 index.cjs：验证 rpc 名字、设置落地、状态转发、命令队列、关掉联动后端口释放。
// 跑法：node test/main-harness.cjs

const assert = require('assert');
const http = require('http');
const { createLinkServer } = require('../lib/server.cjs');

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

    // 控制端集成用假被控端：端口与扫描目标用环境变量注入（必须在 require index 前设置；生产默认 UDP 45870 + 45871..45880）。
    const fakePort = 45970 + Math.floor(Math.random() * 12);
    process.env.FOLIA_LINK_DISCOVERY_PORT = String(45930 + Math.floor(Math.random() * 20));
    process.env.FOLIA_LINK_SCAN_HOSTS = '127.0.0.1';
    process.env.FOLIA_LINK_SCAN_PORTS = String(fakePort);
    // 不碰真实 Folia 的 Stage（本文件只测主进程角色/控制端流程；Stage 投送由 test/stage.test.cjs 用临时假 Stage 覆盖）。
    process.env.FOLIA_LINK_STAGE_DISABLE = '1';
    const fakeStore = new Map();
    const fakePrefs = { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true, port: fakePort };
    const fakeHost = createLinkServer({
        log,
        getPrefs: () => fakePrefs,
        getIdentity: () => ({ id: 'fake-host', name: '假被控端', platform: 'win32', version: '0.3.0' }),
        store: { get: async key => fakeStore.get(key), set: async (key, value) => { fakeStore.set(key, value); } },
    });
    await fakeHost.start();
    fakeHost.setPairWindow(true);
    fakeHost.setState({ at: Date.now(), track: { key: 'f1', title: '假被控端曲目', artist: '假歌手' }, playing: true, position: 5, duration: 120, volume: 0.5, muted: false, loop: 'off', liked: false, canLike: true, theme: { name: '假主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#aaaaaa', backgroundColor: '#101010', isDaylight: false, wordColors: [] }, styles: { mode: 'sonnet', modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin' }, { id: 'machi', label: '街', kind: 'builtin' }], background: 'latent', backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }], intensity: 'normal', tuningValues: {} }, capabilities: { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true } });
    fakeHost.setQueue({ version: 'v1', kind: 'queue', currentIndex: 0, items: [{ i: 0, t: '假一', a: 'a' }, { i: 1, t: '假二', a: 'b' }] });
    fakeHost.setLyrics({ key: 'f1', title: '假被控端曲目', artist: '假歌手', source: '', lines: [{ s: 0, e: 1, t: '一', w: [] }, { s: 1, e: 2, t: '二', w: [] }] });

    require('../index.cjs')(api);
    await wait(400);

    ['status', 'prefs', 'state', 'commands', 'queue', 'lyrics', 'rotate', 'revoke', 'restart', 'revokeClient', 'controlStatus', 'controlData', 'scan', 'selectPeer', 'connect', 'connectLink', 'disconnect', 'controlCmd', 'pushLyrics', 'pushTheme', 'stageStatus', 'stageLyrics'].forEach((name) => {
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

    // 角色切换：被控端 → 控制端（本机服务端停、控制端起）；发现/配对/轮询/命令/回写；切回被控端。
    const switched = await handlers.get('prefs')({ role: 'control' });
    assert.strictEqual(switched.role, 'control', 'prefs 切角色后 status.role=control');
    assert.strictEqual(switched.running, false, '切到控制端后本机被控端服务停止');
    await assert.rejects(get(movedPort, '/api/ping'), '切到控制端后旧被控端端口应释放');
    await wait(500);
    let controlStatus = await handlers.get('controlStatus')();
    assert.strictEqual(controlStatus.role, 'control');
    assert.ok(controlStatus.stage && typeof controlStatus.stage === 'object', 'controlStatus 带 stage 状态');
    assert.strictEqual(typeof controlStatus.prefsRev, 'number', 'controlStatus 带 prefsRev');
    await handlers.get('scan')();
    for (let i = 0; i < 35; i += 1) {
        controlStatus = await handlers.get('controlStatus')();
        if (controlStatus.peers.some(peer => peer.id === 'fake-host')) break;
        await wait(100);
    }
    const fakePeer = controlStatus.peers.find(peer => peer.id === 'fake-host');
    assert.ok(fakePeer, '控制端应通过 HTTP 扫描兜底发现假被控端');
    assert.strictEqual(fakePeer.name, '假被控端');
    assert.strictEqual(fakePeer.platform, 'win32');
    assert.strictEqual(fakePeer.port, fakePort);
    console.log('ok  角色切到控制端：服务端释放端口，扫描发现假被控端');

    const wrongCode = String((Number(fakeHost.status().code) + 1) % 1000000).padStart(6, '0');
    const wrongConnect = await handlers.get('connect')({ peerId: 'fake-host', code: wrongCode });
    assert.strictEqual(wrongConnect.ok, false);
    assert.strictEqual(wrongConnect.error, 'code-mismatch');
    const connected = await handlers.get('connect')({ peerId: 'fake-host', code: fakeHost.status().code });
    assert.strictEqual(connected.ok, true, '正确配对码连接成功');
    assert.strictEqual(connected.status.connected, true);
    let data = null;
    for (let i = 0; i < 35; i += 1) {
        data = await handlers.get('controlData')();
        if (data.queue && data.queue.items.length === 2 && data.lyrics && data.lyrics.lines.length === 2) break;
        await wait(100);
    }
    assert.strictEqual(data.queue.items.length, 2, '控制端拿到队列');
    assert.strictEqual(data.queue.items[1].title, '假二');
    assert.strictEqual(data.lyrics.lines.length, 2, '控制端拿到歌词');
    controlStatus = await handlers.get('controlStatus')();
    assert.strictEqual(controlStatus.state.track.title, '假被控端曲目');
    assert.strictEqual(controlStatus.permissions.allowStyle, true);
    assert.strictEqual(controlStatus.capabilities.themeWrite, true);
    console.log('ok  控制端：配对 → 轮询 state/queue/lyrics');

    const fakeBase = Math.max(0, ...fakeHost.takeCommands(0).map(entry => entry.seq));
    assert.strictEqual((await handlers.get('controlCmd')('pause')).ok, true);
    assert.strictEqual((await handlers.get('controlCmd')('applyStyle', { mode: 'machi', intensity: 'calm' })).ok, true);
    const pushedTheme = { name: '本机主题', accentColor: '#112233', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#000000', isDaylight: false, wordColors: [] };
    assert.strictEqual((await handlers.get('pushTheme')(pushedTheme)).ok, true);
    assert.strictEqual((await handlers.get('pushLyrics')({ key: 'f1', title: '假被控端曲目', artist: '假歌手', source: 'test', lines: [{ s: 0, e: 1, t: '一', w: [] }, { s: 1, e: 2, t: '二', w: [] }] })).ok, true);
    const fakeCommands = fakeHost.takeCommands(fakeBase);
    assert.ok(fakeCommands.some(entry => entry.cmd === 'pause'), 'pause 转发到被控端');
    assert.deepStrictEqual(fakeCommands.find(entry => entry.cmd === 'applyStyle').value, { mode: 'machi', intensity: 'calm' }, 'applyStyle 转发到被控端');
    assert.deepStrictEqual(fakeCommands.find(entry => entry.cmd === 'setTheme').value, pushedTheme, 'pushTheme 转发 setTheme');
    assert.ok(fakeCommands.some(entry => entry.cmd === 'setLyrics'), 'pushLyrics 转发 setLyrics');
    // 被控端拒绝权限时控制端得到结构化错误（这里直接让假被控端关掉队列权限，再等 state 更新）。
    fakePrefs.allowQueue = false;
    await wait(1000);
    const deniedQueue = await handlers.get('controlCmd')('playIndex', 0);
    assert.strictEqual(deniedQueue.ok, false);
    assert.strictEqual(deniedQueue.error, 'permission');
    assert.strictEqual(deniedQueue.permission, 'queue');
    fakePrefs.allowQueue = true;
    console.log('ok  控制端命令/回写转发到被控端，权限拒绝结构化返回');

    // 已存 token：断开后 connectLink（二维码链接）直接重连，不需要配对窗口。
    fakeHost.setPairWindow(false);
    await handlers.get('disconnect')();
    const relink = await handlers.get('connectLink')(fakeHost.status().linkUrl);
    assert.strictEqual(relink.ok, true, '已存 token 时二维码链接直连');
    assert.strictEqual(relink.status.connected, true);
    console.log('ok  connectLink：二维码链接 + 已存 token 直连');

    // 切回被控端：控制端停、本机服务重新起。
    fakeHost.setPairWindow(true);
    const backHost = await handlers.get('prefs')({ role: 'host' });
    assert.strictEqual(backHost.role, 'host');
    assert.strictEqual(backHost.running, true, '切回被控端后服务重新启动');
    assert.strictEqual(backHost.port, movedPort);
    assert.ok(backHost.qr.startsWith('<svg'), '切回被控端后状态带回二维码');
    console.log('ok  角色切回被控端：服务重新启动并带二维码');

    const disposer = disposers[0];
    assert.ok(typeof disposer === 'function');
    await disposer();
    await assert.rejects(get(movedPort, '/api/ping'), 'dispose 后端口应该放掉');
    await fakeHost.stop();
    console.log('ok  dispose 收干净');

    // 旧 allowControl 迁移：旧版存了 allowControl=false → 首次渲染端默认同步不覆盖；显式改回/旧端推送才能恢复。
    const oldPort = 45940 + Math.floor(Math.random() * 20);
    const oldStore = new Map([['prefs', { allowControl: false, allowPair: true, port: oldPort }]]);
    const handlers2 = new Map();
    const disposers2 = [];
    const api2 = {
        log,
        manifest: { id: 'folia-link', version: '0.3.0', permissions: ['playback.read', 'playback.control', 'filesystem.data', 'theme.write', 'net.fetch'] },
        host: { folia: { major: 2, minor: 0, patch: 0 } },
        storage: {
            get: async key => oldStore.get(key),
            set: async (key, value) => { oldStore.set(key, value); },
        },
        rpc: {
            handle: (name, handler) => {
                if (handlers2.has(name)) throw new Error('duplicate handler ' + name);
                handlers2.set(name, handler);
            },
            send: () => {},
        },
        onDispose: (fn) => { disposers2.push(fn); },
    };
    require('../index.cjs')(api2);
    await wait(450);
    const oldStatus = await handlers2.get('status')();
    assert.strictEqual(oldStatus.running, true);
    assert.strictEqual(oldStatus.port, oldPort, '旧端口保留');
    assert.strictEqual(oldStatus.allowControl, false, '旧 allowControl=false 迁移为关闭');
    for (const key of ['allowTransport', 'allowVolume', 'allowQueue', 'allowLyrics', 'allowTheme', 'allowStyle']) {
        assert.strictEqual(oldStatus.permissions[key], false, '旧 allowControl=false → ' + key + ' 关闭');
    }
    assert.strictEqual(oldStatus.permissions.allowPair, true);
    // 新渲染端第一次同步：权限/接受/端口都是 schema 默认值 → 必须保留主进程已迁移的值。
    const rendererDefaults = { role: 'host', deviceName: '', allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true, acceptLyrics: true, acceptTheme: true, acceptStyle: false, port: 45871, pairCode: '', pairUrl: '' };
    const afterFirstSync = await handlers2.get('prefs')(rendererDefaults);
    assert.strictEqual(afterFirstSync.allowControl, false, '首次默认同步不冲掉旧 allowControl=false');
    assert.strictEqual(afterFirstSync.permissions.allowTransport, false);
    assert.strictEqual(afterFirstSync.permissions.allowLyrics, false);
    assert.strictEqual(afterFirstSync.port, oldPort, '首次默认同步不冲掉旧端口');
    await handlers2.get('pairWindow')(true);
    const oldCode = (await handlers2.get('status')()).code;
    const oldPair = await post(oldPort, '/api/pair', { code: oldCode, client: { id: 'old-renderer', name: '旧渲染端', platform: 'win32' } });
    assert.strictEqual(oldPair.status, 200);
    const oldToken = oldPair.json.token;
    assert.strictEqual((await post(oldPort, '/api/cmd', { cmd: 'next' }, oldToken)).status, 403, '迁移后旧 allowControl=false 仍拒绝播放控制');
    // 旧渲染端只推 allowControl（旧字段）：映射到全部写权限组。
    const legacyOn = await handlers2.get('prefs')({ allowControl: true });
    assert.strictEqual(legacyOn.allowControl, true, '旧字段 allowControl=true 迁移为全开');
    assert.strictEqual(legacyOn.permissions.allowTheme, true);
    assert.strictEqual((await post(oldPort, '/api/cmd', { cmd: 'next' }, oldToken)).status, 200, '旧字段打开后控制恢复');
    const legacyOff = await handlers2.get('prefs')({ allowControl: false });
    assert.strictEqual(legacyOff.allowControl, false);
    assert.strictEqual(legacyOff.permissions.allowStyle, false);
    assert.strictEqual((await post(oldPort, '/api/cmd', { cmd: 'next' }, oldToken)).status, 403);
    // 新字段显式打开：逐组生效。
    const explicit = await handlers2.get('prefs')({ allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true });
    assert.strictEqual(explicit.permissions.allowTransport, true);
    assert.strictEqual(explicit.permissions.allowStyle, true);
    assert.strictEqual((await post(oldPort, '/api/cmd', { cmd: 'next' }, oldToken)).status, 200);
    console.log('ok  旧 allowControl 迁移：首次同步不覆盖、旧字段推送映射、显式新字段生效');
    await disposers2[0]();
    await assert.rejects(get(oldPort, '/api/ping'), '第二个实例 dispose 后端口释放');
    console.log('ok  迁移场景 dispose 收干净');

    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
