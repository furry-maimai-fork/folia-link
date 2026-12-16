'use strict';

// test/control.test.cjs
// 控制端主进程客户端（lib/controlClient.cjs）无头集成测试：UDP 发现、HTTP 扫描兜底、配对/token 持久化、
// 状态/队列/歌词轮询（acceptLyrics 开关）、命令与 applyStyle 转发、权限/能力门控、token 失效重配、二维码链接与自忽略。
// 跑法：node test/control.test.cjs

const assert = require('assert');

const { createLinkServer } = require('../lib/server.cjs');
const { createControlClient } = require('../lib/controlClient.cjs');
const { createHostResponder, probeHosts, readHost, readProbe } = require('../lib/discovery.cjs');
const { parsePairLink, buildLinkUrl } = require('../lib/pairLink.cjs');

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
        await wait(40);
    }
    throw new Error('waitFor 超时：' + label + (lastError ? ' (' + lastError.message + ')' : ''));
};

const HOST_IDENTITY = { id: 'host-ctl-test', name: '客厅电脑', platform: 'win32', version: '0.3.0' };
const CLIENT_IDENTITY = { id: 'ctrl-device-test', name: '我的电脑', platform: 'win32' };
const FULL_CAPS = { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true };
const STYLES = {
    mode: 'sonnet',
    modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin', tunable: true, tuningCount: 1 }, { id: 'machi', label: '街', kind: 'builtin' }],
    background: 'latent',
    backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }],
    intensity: 'normal',
    tuningValues: { speed: 1 },
};
const THEME = { name: '客厅主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#aaaaaa', backgroundColor: '#101010', isDaylight: false, wordColors: [{ word: '爱', color: '#ff0000' }] };
const LYRICS_1 = { key: 'k1', title: '测试曲目', artist: '测试歌手', source: '', lines: [{ s: 0, e: 1, t: '第一行', tr: '', ro: '', w: [] }, { s: 1, e: 2, t: '第二行', tr: '', ro: '', w: [] }] };
const LYRICS_2 = { key: 'k1', title: '测试曲目', artist: '测试歌手', source: '', lines: [{ s: 0, e: 1, t: 'A', tr: '', ro: '', w: [] }, { s: 1, e: 2, t: 'B', tr: '', ro: '', w: [] }, { s: 2, e: 3, t: 'C', tr: '', ro: '', w: [] }] };

const main = async () => {
    const wantedPort = 45920 + Math.floor(Math.random() * 40);
    const hostStore = new Map();
    const hostPrefs = {
        allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true,
        port: wantedPort,
    };
    const host = createLinkServer({ log, getPrefs: () => hostPrefs, getIdentity: () => HOST_IDENTITY, store: { get: async key => hostStore.get(key), set: async (key, value) => { hostStore.set(key, value); } } });
    await host.start();
    const hostPort = host.status().port;
    host.setPairWindow(true);
    host.setState({ at: Date.now(), track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 12, duration: 200, volume: 0.7, muted: false, loop: 'all', liked: false, canLike: true, theme: THEME, styles: STYLES, capabilities: FULL_CAPS });
    host.setQueue({ version: 'v1', kind: 'queue', currentIndex: 0, items: [{ i: 0, t: 'A', a: 'x', k: 'k1' }, { i: 1, t: 'B', a: 'y' }, { i: 2, t: 'C', a: 'z' }] });
    host.setLyrics(LYRICS_1);
    console.log('ok  假被控端起在 ' + hostPort);

    // UDP 应答器：随机端口（测试不占 45870）。
    let currentState = { track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 12, duration: 200, volume: 0.7, muted: false, loop: 'all', liked: false, canLike: true, theme: THEME, styles: STYLES, capabilities: FULL_CAPS };
    const responder = createHostResponder({
        log,
        port: 0,
        getInfo: () => {
            const st = host.status();
            return st.running ? { id: st.id, name: st.name, platform: st.platform, port: st.port, pairWindowOpen: st.pairWindowOpen, allowPair: st.allowPair } : null;
        },
    });
    const responderStart = await responder.start();
    assert.strictEqual(responderStart.ok, true);
    const udpPort = responder.info().port;
    assert.ok(udpPort > 0);
    console.log('ok  UDP 发现应答器起在 ' + udpPort);

    // 基本包校验：非法探测/回包被忽略；回包不带 code/token。
    assert.strictEqual(readProbe(Buffer.from('not-json')), null);
    assert.strictEqual(readProbe(Buffer.from(JSON.stringify({ folia: 'sync', v: 2, op: 'host' }))), null);
    assert.strictEqual(readHost(Buffer.from(JSON.stringify({ folia: 'sync', v: 2, op: 'probe' }))), null);
    const directSeen = [];
    await probeHosts({ clientId: 'probe-test', port: udpPort, waitMs: 420, targets: ['127.0.0.1'], onHost: (info) => { if (!directSeen.some(seen => seen.id === info.id)) directSeen.push(info); }, log });
    assert.strictEqual(directSeen.length, 1, '探测应收到 UDP 回包（同一设备去重）');
    assert.strictEqual(directSeen[0].id, HOST_IDENTITY.id);
    assert.strictEqual(directSeen[0].name, HOST_IDENTITY.name);
    assert.strictEqual(directSeen[0].port, hostPort);
    assert.strictEqual(directSeen[0].pairWindowOpen, true);
    assert.strictEqual(directSeen[0].allowPair, true);
    assert.ok(!('code' in directSeen[0]) && !('token' in directSeen[0]), '发现回包不带配对码/token');
    console.log('ok  UDP 探测/回包形状正确，不含配对码与 token');

    // 控制端（UDP 发现）。
    const controlStore = new Map();
    const controlPrefs = { acceptLyrics: true, acceptTheme: true, acceptStyle: false };
    const identity = { ...CLIENT_IDENTITY };
    const makeControl = (extra = {}, store = controlStore, own = identity) => createControlClient({
        log,
        getPrefs: () => controlPrefs,
        getIdentity: () => own,
        store: { get: async key => store.get(key), set: async (key, value) => { store.set(key, value); } },
        options: { discoveryPort: udpPort, autoScan: false, udpWaitMs: 350, scanPorts: [hostPort], scanTimeoutMs: 250, ...extra },
    });
    const control = makeControl();
    await control.start();
    const scanResult = await control.scan();
    assert.strictEqual(scanResult.ok, true);
    let status = control.status();
    assert.strictEqual(status.peers.length, 1, 'UDP 发现应找到 1 台被控端');
    const peer = status.peers[0];
    assert.strictEqual(peer.id, HOST_IDENTITY.id);
    assert.strictEqual(peer.name, HOST_IDENTITY.name);
    assert.strictEqual(peer.platform, 'win32');
    assert.ok(peer.host === '127.0.0.1' || host.status().addresses.includes(peer.host), '发现地址应是本机回环/局域网地址，实际 ' + peer.host);
    assert.strictEqual(peer.port, hostPort);
    assert.strictEqual(peer.paired, false);
    assert.strictEqual(status.connected, false);
    console.log('ok  UDP 发现按设备 id/名字/平台/端口列出设备');

    // HTTP /24 扫描兜底（这里用 scanHosts 直接指定 127.0.0.1，避免真的扫全网）。
    const fallback = makeControl({ scanHosts: ['127.0.0.1'], scanPorts: [hostPort] }, new Map());
    await fallback.start();
    await fallback.scan();
    const fallbackPeers = fallback.status().peers;
    assert.strictEqual(fallbackPeers.length, 1, 'HTTP 扫描兜底应找到被控端');
    assert.strictEqual(fallbackPeers[0].id, HOST_IDENTITY.id);
    assert.strictEqual(fallbackPeers[0].source, 'http');
    assert.strictEqual(fallbackPeers[0].name, HOST_IDENTITY.name);
    await fallback.stop();
    console.log('ok  HTTP 扫描兜底（/24 + 端口）按 /api/ping 认出被控端');

    // 没 token 也没配对码：needs-pair，不连接。
    const needsPair = await control.connect({ peerId: HOST_IDENTITY.id });
    assert.strictEqual(needsPair.ok, false);
    assert.strictEqual(needsPair.error, 'needs-pair');
    assert.strictEqual(control.status().connected, false);
    assert.strictEqual(control.status().needsPair, true);
    console.log('ok  无 token 无码时提示需要配对');

    // 错码：code-mismatch；正确码：配对成功并保存 token。
    host.rotateCode();
    const goodCode = host.status().code;
    const wrongCode = String((Number(goodCode) + 1) % 1000000).padStart(6, '0');
    const badPair = await control.connect({ peerId: HOST_IDENTITY.id, code: wrongCode });
    assert.strictEqual(badPair.ok, false);
    assert.strictEqual(badPair.error, 'code-mismatch');
    const pairResult = await control.connect({ peerId: HOST_IDENTITY.id, code: goodCode });
    assert.strictEqual(pairResult.ok, true, '正确配对码应连上');
    assert.strictEqual(pairResult.connected, true);
    status = control.status();
    assert.strictEqual(status.connected, true);
    assert.strictEqual(status.needsPair, false);
    assert.strictEqual(status.selectedPeerId, HOST_IDENTITY.id);
    assert.strictEqual(status.host && status.host.name, HOST_IDENTITY.name);
    await wait(260);
    const savedTokens = controlStore.get('controlTokens');
    assert.ok(Array.isArray(savedTokens) && savedTokens.some(entry => entry.hostId === HOST_IDENTITY.id && entry.token && entry.port === hostPort), 'token 按被控端持久化');
    const hostClients = host.status().clientList;
    const pairedClient = hostClients.find(entry => entry.id === CLIENT_IDENTITY.id);
    assert.ok(pairedClient, '被控端 token 记录控制端 id');
    assert.strictEqual(pairedClient.name, CLIENT_IDENTITY.name);
    assert.strictEqual(pairedClient.platform, 'win32');
    console.log('ok  错码被拒、正确码配对成功，token 持久化且被控端记录客户端信息');

    // 轮询 state/queue/lyrics（acceptLyrics=true 时拉歌词并回执）。
    await waitFor(() => {
        const st = control.status();
        const data = control.data();
        return st.state && st.state.track && data.queue && data.queue.items.length === 3 && data.lyrics && data.lyrics.lines.length === 2;
    }, 4000, '首轮 state/queue/lyrics');
    let ctlState = control.status().state;
    assert.strictEqual(ctlState.proto, 2);
    assert.deepStrictEqual(ctlState.host, { id: HOST_IDENTITY.id, name: HOST_IDENTITY.name, platform: 'win32', version: '0.3.0' });
    assert.strictEqual(ctlState.permissions.allowTransport, true);
    assert.strictEqual(ctlState.capabilities.themeWrite, true);
    assert.strictEqual(ctlState.theme.name, '客厅主题');
    assert.strictEqual(ctlState.styles.mode, 'sonnet');
    assert.ok(ctlState.styleRev >= 1 && ctlState.themeRev >= 1);
    assert.strictEqual(control.data().queue.items[0].key, 'k1', '队列 item 带 key');
    assert.ok(host.ackState().lyrics >= 1, '控制端拉到歌词后回执');
    assert.ok(host.ackState().queue >= 1, '控制端拉到队列后回执');
    console.log('ok  控制端轮询 state/queue/lyrics 并回执');

    // 队列/歌词变化后自动重取。
    host.setQueue({ version: 'v2', kind: 'queue', currentIndex: 1, items: [{ i: 0, t: 'X', a: 'a' }, { i: 1, t: 'Y', a: 'b' }] });
    host.setLyrics(LYRICS_2);
    await waitFor(() => control.data().queue.items.length === 2 && control.data().queue.index === 1 && control.data().lyrics.lines.length === 3, 4000, '队列/歌词更新');
    console.log('ok  队列/歌词版本变化后自动重取');

    // acceptLyrics=false：不再拉取并清掉缓存；重新打开后恢复拉取。
    controlPrefs.acceptLyrics = false;
    await waitFor(() => control.data().lyrics === null, 2500, '关闭接受后清空歌词缓存');
    const lyricsCallsBefore = host.status().commands;
    host.setLyrics({ ...LYRICS_1, key: 'k1' });
    await wait(1100);
    assert.strictEqual(control.data().lyrics, null, '不接受歌词时不拉 /api/lyrics');
    controlPrefs.acceptLyrics = true;
    await waitFor(() => control.data().lyrics && control.data().lyrics.lines.length === 2, 3000, '重新接受后恢复歌词');
    console.log('ok  acceptLyrics=false 不拉歌词并清缓存，打开后恢复');

    // 命令 + setTheme/setLyrics/applyStyle 转发。
    const maxSeq = () => Math.max(0, ...host.takeCommands(0).map(entry => entry.seq));
    let base = maxSeq();
    const pauseRes = await control.exec('pause');
    assert.strictEqual(pauseRes.ok, true, 'pause 命令应入队');
    const pauseEntry = host.takeCommands(base).find(entry => entry.cmd === 'pause');
    assert.ok(pauseEntry, '被控端收到 pause');
    base = maxSeq();
    const flatTheme = { name: '控制端主题', accentColor: '#123456', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#000000', isDaylight: false, wordColors: [] };
    const stylePatch = { mode: 'machi', background: 'latent', intensity: 'calm', tuning: { speed: 2 } };
    const lyricsDoc = { key: 'k1', title: '测试曲目', artist: '测试歌手', source: 'ctrl', lines: [{ s: 0, e: 1, t: '一', tr: 'one', ro: '', w: [{ t: '一', s: 0, e: 0.5 }] }, { s: 1, e: 2, t: '二', tr: '', ro: '', w: [] }] };
    assert.strictEqual((await control.pushTheme(flatTheme)).ok, true);
    assert.strictEqual((await control.exec('applyStyle', stylePatch)).ok, true);
    assert.strictEqual((await control.pushLyrics(lyricsDoc)).ok, true);
    const queued = host.takeCommands(base);
    assert.deepStrictEqual(queued.find(entry => entry.cmd === 'setTheme').value, flatTheme, 'setTheme flat 原样转发');
    assert.deepStrictEqual(queued.find(entry => entry.cmd === 'applyStyle').value, stylePatch, 'applyStyle 原样转发');
    assert.deepStrictEqual(queued.find(entry => entry.cmd === 'setLyrics').value, lyricsDoc, 'setLyrics 歌词文档原样转发');
    console.log('ok  控制命令与 setTheme/applyStyle/setLyrics 转发到被控端命令队列');

    // 权限被撤：控制端按最近 state 本地拒绝；服务端仍会 403（server.test 覆盖）。
    hostPrefs.allowTransport = false;
    await waitFor(() => control.status().state && control.status().state.permissions.allowTransport === false, 3000, '权限更新');
    base = maxSeq();
    const denied = await control.exec('next');
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(denied.error, 'permission');
    assert.strictEqual(denied.permission, 'transport');
    assert.strictEqual(host.takeCommands(base).length, 0, '被拒命令不应进入队列');
    hostPrefs.allowTransport = true;
    await waitFor(() => control.status().state && control.status().state.permissions.allowTransport === true, 3000, '权限恢复');
    console.log('ok  权限被撤后控制端本地拒绝对应命令');

    // 能力不足：setTheme 在 themeWrite=false 时本地拒绝。
    host.setState({ at: Date.now(), track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 12, duration: 200, volume: 0.7, muted: false, loop: 'all', liked: false, canLike: true, theme: THEME, styles: STYLES, capabilities: { ...FULL_CAPS, themeWrite: false } });
    await waitFor(() => control.status().state && control.status().state.capabilities && control.status().state.capabilities.themeWrite === false, 3000, '能力更新');
    const unsupported = await control.exec('setTheme', flatTheme);
    assert.strictEqual(unsupported.ok, false);
    assert.strictEqual(unsupported.error, 'unsupported');
    assert.strictEqual(unsupported.capability, 'themeWrite');
    host.setState({ at: Date.now(), track: { key: 'k1', title: '测试曲目', artist: '测试歌手' }, playing: true, position: 12, duration: 200, volume: 0.7, muted: false, loop: 'all', liked: false, canLike: true, theme: THEME, styles: STYLES, capabilities: FULL_CAPS });
    console.log('ok  能力不足时控制端本地拒绝 setTheme');

    // token 直连：新控制端实例用已存 token（无需配对码、无需配对窗口）。
    await control.stop();
    host.setPairWindow(false);
    const control2 = makeControl({}, controlStore);
    await control2.start();
    const directResult = await control2.connect({ host: '127.0.0.1', port: hostPort });
    assert.strictEqual(directResult.ok, true, '已存 token 可直接连接（即使配对窗口关闭）');
    assert.strictEqual(control2.status().connected, true);
    await waitFor(() => control2.status().state && control2.data().lyrics, 3000, 'token 直连后轮询');
    console.log('ok  已存 token 直连（不需要配对码/配对窗口）');

    // 被控端按设备撤销 → 401 → 清 token、提示重新配对；重新输入新码可恢复。
    host.revokeClient(CLIENT_IDENTITY.id);
    await waitFor(() => control2.status().needsPair === true && control2.status().connected === false, 3000, '401 后回到 needsPair');
    assert.strictEqual(control2.status().error, 'token');
    await wait(220);
    const tokensAfterRevoke = controlStore.get('controlTokens') || [];
    assert.ok(!tokensAfterRevoke.some(entry => entry.hostId === HOST_IDENTITY.id), '401 后清掉本地 token');
    host.setPairWindow(true);
    host.rotateCode();
    const reconnect = await control2.connect({ host: '127.0.0.1', port: hostPort, code: host.status().code });
    assert.strictEqual(reconnect.ok, true, '重新配对应恢复连接');
    assert.strictEqual(control2.status().connected, true);
    console.log('ok  token 失效（401）后清 token 提示重配，重新配对恢复');

    // 二维码链接：同设备自己的码忽略；公网地址拒绝；旧式 ?h= 链接/二维码可连。
    const selfControl = makeControl({}, new Map(), { id: HOST_IDENTITY.id, name: '同机', platform: 'win32' });
    const selfRes = await selfControl.connectLink(host.status().linkUrl);
    assert.strictEqual(selfRes.ok, false);
    assert.strictEqual(selfRes.error, 'self', '自己的二维码应被忽略');
    assert.strictEqual(selfControl.status().connected, false);
    const publicRes = await selfControl.connectLink('https://dl.folia-ce.cn/#v=2&h=8.8.8.8&p=45871&c=123456&d=other&r=host');
    assert.strictEqual(publicRes.ok, false);
    assert.strictEqual(publicRes.error, 'not-lan', '公网地址拒绝');
    const badRes = await selfControl.connectLink('not a link');
    assert.strictEqual(badRes.ok, false);
    assert.strictEqual(badRes.error, 'invalid-link');
    await selfControl.stop();

    // 旧式链接（?h=&p=&c=）也能连；新二维码链接带 d/r 参数也能连。
    host.setPairWindow(true);
    host.rotateCode();
    const oldLink = 'https://dl.folia-ce.cn/?h=127.0.0.1&p=' + hostPort + '&c=' + host.status().code + '&n=' + encodeURIComponent('旧链接主机');
    const oldControl = makeControl({}, new Map(), { id: 'ctrl-old-link', name: '旧链接控制端', platform: 'linux' });
    const oldRes = await oldControl.connectLink(oldLink);
    assert.strictEqual(oldRes.ok, true, '旧式 ?h= 链接应可配对连接');
    assert.strictEqual(oldControl.status().connected, true);
    assert.ok(oldControl.status().host && oldControl.status().host.id === HOST_IDENTITY.id);
    await oldControl.stop();
    console.log('ok  二维码链接：自己的码忽略、公网地址拒绝、旧式链接兼容');

    // 链接构造/解析：v2 片段、旧 query、folialite://、非私网拒绝。
    const v2 = buildLinkUrl({ host: '192.168.1.9', port: 45871, code: '123456', name: '书房电脑', deviceId: 'dev-1' });
    const parsed = parsePairLink(v2);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.link.host, '192.168.1.9');
    assert.strictEqual(parsed.link.port, 45871);
    assert.strictEqual(parsed.link.code, '123456');
    assert.strictEqual(parsed.link.name, '书房电脑');
    assert.strictEqual(parsed.link.deviceId, 'dev-1');
    assert.strictEqual(parsed.link.role, 'host');
    assert.strictEqual(parsed.link.version, 2);
    assert.strictEqual(parsePairLink('folialite://pair?h=10.0.0.2&p=45872&c=654321').link.code, '654321');
    assert.strictEqual(parsePairLink('http://192.168.1.5:45871/?c=111111').link.host, '192.168.1.5');
    assert.strictEqual(parsePairLink('https://dl.folia-ce.cn/#h=8.8.8.8&p=1&c=1').error, 'not-lan');
    console.log('ok  链接解析：v2 片段 / 旧 query / folialite:// / 私网校验');

    // 清理。
    await control2.stop();
    await responder.stop();
    await host.stop();
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
