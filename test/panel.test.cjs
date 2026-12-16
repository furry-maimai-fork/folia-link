'use strict';

// test/panel.test.cjs
// 用 jsdom 把桌面设置面板/播放器页签挂一遍（不启 Electron）：
//   - 被控端：二维码、6 位码、权限开关、在线设备/按设备撤销、配对窗口开关、设备名/权限乐观回显与回滚；
//   - 控制端：设备搜索（按名称过滤）、6 位码兜底连接、选择二维码图片（jsQR 真解码）、粘贴链接、接受开关默认值、
//     被控端权限状态与控件禁用、远程曲目/队列/播放控制/音量、显式回写按钮、角色切换；
//   - 歌词正文由 Folia 舞台显示，面板只显示紧凑的舞台歌词状态（不渲染歌词框/逐行歌词）；
//   - 设置开关/设备名先写本地设置并立即回显，旧状态不覆盖；设置回滚后控件跟随。
// 跑法：node test/panel.test.cjs

const assert = require('assert');
const { JSDOM } = require('D:/folia/folia-major/node_modules/jsdom');
const jsQR = require('./jsQR.js');
const { qrSvg } = require('../lib/qrSvg.cjs');

const log = { info: () => {}, warn: (...a) => console.error('[warn]', ...a), error: (...a) => console.error('[error]', ...a) };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, timeoutMs = 4000, label = '') => {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
        try {
            if (await check()) return true;
        } catch (error) {
            lastError = error;
        }
        await wait(35);
    }
    throw new Error('until 超时：' + label + (lastError ? ' (' + lastError.message + ')' : ''));
};

const LOCAL_THEME = { name: '本机主题', accentColor: '#8b7bff', primaryColor: '#ffffff', secondaryColor: '#b0b0c0', backgroundColor: '#101014', isDaylight: false, wordColors: [{ word: '光', color: '#ffcc00' }] };
const HOST_THEME = { name: '被控端主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#aaaaaa', backgroundColor: '#101010', isDaylight: false, wordColors: [{ word: '爱', color: '#ff0000' }] };
const STYLES = {
    mode: 'machi',
    modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin', tunable: true, tuningCount: 1 }, { id: 'machi', label: '街', kind: 'builtin' }],
    background: 'latent',
    backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }, { id: 'monet', label: 'Monet', kind: 'builtin' }],
    intensity: 'normal',
    tuningValues: {},
};
const CAPS = { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true };
const REMOTE_LYRICS = {
    rev: 1, key: 'rk1', title: '远程曲目', artist: '远程歌手', source: 'host',
    lines: [
        { s: 0, e: 5, t: '第一句', tr: 'first line', ro: '', w: [] },
        { s: 5, e: 10, t: '第二句', tr: '', ro: '', w: [] },
        { s: 10, e: 20, t: '第三句', tr: '', ro: '', w: [] },
    ],
};
const REMOTE_QUEUE = { rev: 1, index: 0, kind: 'queue', items: [{ index: 0, title: '远程一', artist: '歌手甲' }, { index: 1, title: '远程二', artist: '歌手乙' }] };

/** 把 qrSvg 光栅化成 RGBA，给 jsQR 解码（纯函数测试 + 面板选图流程 mock 用）。 */
const rasterizeQr = (svg) => {
    const box = Number(/viewBox="0 0 (\d+) (\d+)"/.exec(svg)[1]);
    const dark = new Set();
    const re = /M(\d+) (\d+)h1v1h-1z/g;
    let match = re.exec(svg);
    while (match) {
        dark.add(match[1] + ',' + match[2]);
        match = re.exec(svg);
    }
    const scale = 4;
    const size = box * scale;
    const data = new Uint8ClampedArray(size * size * 4).fill(255);
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const cellX = Math.floor(x / scale);
            const cellY = Math.floor(y / scale);
            const value = dark.has(cellX + ',' + cellY) ? 0 : 255;
            const index = (y * size + x) * 4;
            data[index] = value;
            data[index + 1] = value;
            data[index + 2] = value;
            data[index + 3] = 255;
        }
    }
    return { data, width: size, height: size };
};

const makeLink = () => 'https://dl.folia-ce.cn/#v=2&h=192.168.1.50&p=45871&c=246810&n=' + encodeURIComponent('书房电脑') + '&d=peer-link-1&r=host';

const createEnv = () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const document = dom.window.document;
    // 渲染端用 globalThis.document 挂粘贴监听/画 canvas：jsdom 环境下提前接上（浏览器里本来就有）。
    const previousDocument = globalThis.document;
    globalThis.document = document;
    const container = document.getElementById('root');

    const calls = [];
    const extra = {};
    const values = {
        role: 'control',
        deviceName: '测试电脑',
        allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true,
        acceptLyrics: true, acceptTheme: true, acceptStyle: false,
        port: 45871, pairCode: '', pairUrl: '',
    };
    const changeListeners = new Set();
    let currentRole = 'control';
    const sectionHandle = {
        id: 'link',
        settings: {
            get: () => ({ ...values }),
            set: (patch) => {
                Object.assign(values, patch);
                if (patch.role === 'host' || patch.role === 'control') currentRole = patch.role;
                changeListeners.forEach(listener => listener());
            },
            reset: () => undefined,
            onChange: (listener) => {
                changeListeners.add(listener);
                return () => changeListeners.delete(listener);
            },
            schema: [],
        },
    };

    const hostStatus = () => ({
        running: currentRole === 'host',
        port: currentRole === 'host' ? 47123 : 0,
        role: 'host',
        id: 'host-device-1',
        name: '测试电脑',
        platform: 'win32',
        version: '0.3.0',
        device: { id: 'host-device-1', name: '测试电脑', platform: 'win32', version: '0.3.0' },
        deviceId: 'host-device-1',
        deviceName: '测试电脑',
        code: '246810',
        codeExpiresInMs: 240000,
        pairWindowOpen: true,
        pairWindowUntil: Date.now() + 600000,
        pairBlockedUntil: 0,
        allowControl: true,
        allowPair: true,
        permissions: { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true },
        paired: 1,
        clients: 1,
        clientList: [{ id: 'client-a', name: '手机 A', platform: 'android', online: true, lastSeen: Date.now(), at: Date.now() }],
        addresses: ['192.168.1.50'],
        pairUrl: 'http://192.168.1.50:47123/?c=246810',
        linkUrl: 'https://dl.folia-ce.cn/#v=2&h=192.168.1.50&p=47123&c=246810&n=' + encodeURIComponent('测试电脑') + '&d=host-device-1&r=host',
        qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M1 1h8v8h-8z"/></svg>',
        accept: { lyrics: values.acceptLyrics, theme: values.acceptTheme, style: values.acceptStyle },
        discovery: { running: true, port: 45870, error: '' },
    });

    const controlState = {
        proto: 2,
        rev: 5,
        now: Date.now(),
        stale: false,
        host: { id: 'peer-host', name: '客厅电脑', platform: 'win32', version: '0.3.0' },
        permissions: { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: false, allowPair: true },
        capabilities: { ...CAPS },
        track: { key: 'rk1', title: '远程曲目', artist: '远程歌手', album: '远程专辑', cover: '', source: 'netease' },
        playing: true,
        state: 'playing',
        position: 10,
        duration: 100,
        volume: 0.4,
        muted: false,
        loop: 'all',
        liked: false,
        canLike: true,
        theme: HOST_THEME,
        themeRev: 1,
        styles: STYLES,
        styleRev: 1,
        queue: { rev: 1, length: 2, index: 0, kind: 'queue' },
        lyrics: { rev: 1, lines: 3, key: 'rk1', title: '远程曲目', artist: '远程歌手', source: 'host' },
        clients: { online: 1 },
    };
    const controlData = { dataRev: 2, queue: REMOTE_QUEUE, lyrics: REMOTE_LYRICS };
    const stageNow = () => {
        if (!control.connected) return null;
        if (extra.stageOverride) {
            return {
                available: true, active: false, lyricLines: 0, lyricsSource: 'none', trackKey: '',
                sessionUpdatedAt: null, lastOkAt: 0, lastClockAt: 0, lastError: '', lastErrorAt: 0, connectionFile: null,
                ...extra.stageOverride,
            };
        }
        if (values.acceptLyrics !== false) {
            return { available: true, active: true, lyricLines: 3, lyricsSource: 'host', lastError: '', lastErrorAt: 0 };
        }
        if (extra.localMatchReady) {
            return { available: true, active: true, lyricLines: 2, lyricsSource: 'local', lastError: '', lastErrorAt: 0 };
        }
        return { available: true, active: true, lyricLines: 0, lyricsSource: 'none', lastError: '', lastErrorAt: 0 };
    };
    const control = {
        selectedPeerId: 'peer-1',
        peers: [
            { id: 'peer-1', name: '书房电脑', host: '192.168.1.20', port: 45871, platform: 'win32', paired: false, pairWindowOpen: true, allowPair: true, source: 'udp' },
            { id: 'peer-2', name: '客厅电脑', host: '192.168.1.21', port: 45871, platform: 'win32', paired: false, pairWindowOpen: true, allowPair: true, source: 'udp' },
        ],
        scanning: false,
        connected: true,
        connecting: false,
        needsPair: false,
        error: '',
        state: controlState,
        dataRev: 2,
    };
    const controlStatus = () => ({
        role: 'control',
        deviceId: 'host-device-1',
        deviceName: '测试电脑',
        self: { id: 'host-device-1', name: '测试电脑', platform: 'win32' },
        scanning: control.scanning,
        scanKind: '',
        scannedAt: Date.now(),
        peers: control.peers.map(peer => ({ ...peer, paired: peer.id === 'peer-1' ? false : peer.paired })),
        selectedPeerId: control.selectedPeerId,
        connected: control.connected,
        connecting: control.connecting,
        host: control.connected ? { id: 'peer-host', name: '客厅电脑', platform: 'win32', version: '0.3.0', host: '192.168.1.21', port: 45871 } : (control.selectedPeerId ? { id: 'peer-2', name: '客厅电脑', platform: 'win32', version: '', host: '192.168.1.21', port: 45871 } : null),
        needsPair: control.needsPair,
        tokenSaved: true,
        error: control.error,
        errorAt: 0,
        permissions: control.connected ? controlState.permissions : null,
        capabilities: control.connected ? controlState.capabilities : null,
        state: control.connected ? controlState : null,
        stateAt: Date.now(),
        queue: control.connected ? controlState.queue : null,
        lyrics: control.connected ? controlState.lyrics : null,
        stage: stageNow(),
        dataRev: control.dataRev,
        accept: { lyrics: values.acceptLyrics, theme: values.acceptTheme, style: values.acceptStyle },
        discovery: { port: 45870, udpWaitMs: 1300, scanPorts: [45871], httpFallback: true, scanHosts: null },
    });

    const hostPlayback = {
        getState: () => ({ song: { id: 'local-1', title: '本机歌', artist: '本机歌手' }, state: 'playing', position: 3, duration: 100, liked: false, canLike: true }),
        getVolume: () => ({ volume: 0.8, muted: false }),
        getLoopMode: () => 'off',
        getQueue: () => ({ items: [], length: 0, currentIndex: -1, version: 'v0', kind: 'queue' }),
    };
    const visualizer = {
        modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin', tuning: { speed: { type: 'number', min: 0.5, max: 2, step: 0.1, defaultValue: 1 } } }, { id: 'machi', label: '街', kind: 'builtin', tuning: {} }],
        backgrounds: [{ id: 'latent', label: 'Latent', kind: 'builtin' }, { id: 'monet', label: 'Monet', kind: 'builtin' }],
        current: { mode: 'sonnet', background: 'latent', intensity: 'normal', tuning: { speed: 1 } },
        writes: [],
        getMode() { return this.current.mode; },
        setMode(id) { this.writes.push(['mode', id]); this.current.mode = id; return { ok: true, mode: id }; },
        listModes() { return this.modes; },
        getTuning(mode) { return mode === 'sonnet' ? { ...this.current.tuning } : {}; },
        setTuning(mode, patch) { this.writes.push(['tuning', mode, patch]); Object.assign(this.current.tuning, patch); return { ok: true, tuning: { ...this.current.tuning }, ignored: [] }; },
        getBackground() { return this.current.background; },
        setBackground(id) { this.writes.push(['background', id]); this.current.background = id; return { ok: true, background: id }; },
        listBackgrounds() { return this.backgrounds; },
        getAnimationIntensity() { return this.current.intensity; },
        setAnimationIntensity(value) { this.writes.push(['intensity', value]); this.current.intensity = value; return { ok: true, intensity: value }; },
    };
    let themeOverride = { modId: null, writable: true };
    const themeApi = {
        applyCalls: [],
        releaseCalls: 0,
        getCurrent: () => ({ ...LOCAL_THEME, wordColors: LOCAL_THEME.wordColors.map(entry => ({ ...entry })) }),
        getOverride: () => ({ ...themeOverride }),
        apply: (input) => {
            themeApi.applyCalls.push(input);
            themeOverride = { modId: 'folia-link', writable: true };
            return { ok: true, override: { ...themeOverride } };
        },
        release: () => {
            themeApi.releaseCalls += 1;
            themeOverride = { modId: null, writable: true };
            return true;
        },
    };
    const events = new Map();
    const eventBus = {
        on: (type, handler) => {
            if (!events.has(type)) events.set(type, []);
            events.get(type).push(handler);
            return () => {
                const list = events.get(type) || [];
                const index = list.indexOf(handler);
                if (index >= 0) list.splice(index, 1);
            };
        },
        emit: (type, payload) => {
            (events.get(type) || []).slice().forEach(handler => handler(payload));
        },
    };
    const omni = {
        searchCalls: [],
        searchSongs: async (query) => {
            omni.searchCalls.push(query);
            return { items: [{ id: 'omni-1', source: 'netease', ref: 'r1', title: '远程曲目', artist: '远程歌手' }], nextCursor: null, total: 1 };
        },
        getLyrics: async () => ({
            ...(extra.localMatchReady = true, {}),
            isPureMusic: false,
            isWordByWord: false,
            lines: [
                { fullText: '匹配一', startTime: 0, endTime: 5, translation: '', romanization: '', words: [] },
                { fullText: '匹配二', startTime: 5, endTime: 10, translation: 'matched two', romanization: '', words: [] },
            ],
        }),
    };
    const pickFileCalls = [];
    const toasts = [];
    const folium = {
        modId: 'folia-link',
        env: { context: 'main' },
        host: { folia: { major: 2, minor: 0, patch: 0 } },
        log,
        rpc: { call: (name, ...args) => rpcCall(name, ...args), on: () => () => undefined },
        registries: {
            settingsSections: { register: () => sectionHandle },
            playerPanelTabs: { register: () => ({ unregister: () => undefined }) },
        },
        ui: {
            toast: (message, options) => { toasts.push({ message, options }); },
            pickFile: async (options) => { pickFileCalls.push(options); return extra.pickFileResult || null; },
        },
        playback: hostPlayback,
        lyrics: { getLines: () => [], refresh: () => undefined },
        visualizer,
        theme: themeApi,
        events: eventBus,
        omni,
        i18n: undefined,
    };

    async function rpcCall(name, ...args) {
        calls.push([name, ...args]);
        switch (name) {
            case 'status':
                return currentRole === 'host' ? { ...hostStatus(), role: 'host' } : { ...hostStatus(), role: 'control', running: false, port: 0, qr: '', linkUrl: '', pairUrl: '', clientList: [], paired: 0, clients: 0, pairWindowOpen: false };
            case 'prefs': {
                const patch = args[0] && typeof args[0] === 'object' ? args[0] : {};
                if (patch.role === 'host' || patch.role === 'control') currentRole = patch.role;
                if (patch.allowTransport !== undefined) values.allowTransport = patch.allowTransport;
                if (patch.allowPair !== undefined) values.allowPair = patch.allowPair;
                if (patch.acceptLyrics !== undefined) values.acceptLyrics = patch.acceptLyrics;
                if (patch.allowStyle !== undefined) values.allowStyle = patch.allowStyle;
                if (patch.acceptTheme !== undefined) values.acceptTheme = patch.acceptTheme;
                if (patch.acceptStyle !== undefined) values.acceptStyle = patch.acceptStyle;
                if (patch.deviceName !== undefined) values.deviceName = patch.deviceName;
                if (patch.allowVolume !== undefined) values.allowVolume = patch.allowVolume;
                if (patch.allowQueue !== undefined) values.allowQueue = patch.allowQueue;
                if (patch.allowLyrics !== undefined) values.allowLyrics = patch.allowLyrics;
                if (patch.allowTheme !== undefined) values.allowTheme = patch.allowTheme;
                return currentRole === 'host' ? { ...hostStatus(), role: 'host' } : { ...hostStatus(), role: 'control', running: false, port: 0, qr: '', linkUrl: '', pairUrl: '', clientList: [], paired: 0, clients: 0, pairWindowOpen: false };
            }
            case 'pairWindow':
                return { ok: true, open: Boolean(args[0]) };
            case 'rotate':
                return { ...hostStatus(), role: 'host' };
            case 'revoke':
                return { ...hostStatus(), role: 'host', paired: 0, clients: 0, clientList: [] };
            case 'revokeClient': {
                const id = String(args[0] || '');
                const list = hostStatus().clientList.filter(entry => entry.id !== id);
                extra.revokedClients = [...(extra.revokedClients || []), id];
                extra.hostClientListOverride = list;
                return { ...hostStatus(), role: 'host', clientList: list };
            }
            case 'restart':
                return { ...hostStatus(), role: 'host' };
            case 'state':
            case 'queue':
            case 'lyrics':
                return { ok: true, rev: 1 };
            case 'commands':
                return [];
            case 'ackState':
                return { lyrics: 0, queue: 0, lyricsRev: 0, queueRev: 0, at: 0 };
            case 'controlStatus':
                return controlStatus();
            case 'controlData':
                return { dataRev: control.dataRev, queue: controlData.queue, lyrics: values.acceptLyrics === false ? (controlData.lyricsForcedNull ? null : null) : controlData.lyrics };
            case 'scan':
                control.scanning = true;
                return { ok: true, started: true };
            case 'selectPeer': {
                control.selectedPeerId = String(args[0] || '');
                return { ok: true, ...controlStatus() };
            }
            case 'connect':
                extra.connectCalls = [...(extra.connectCalls || []), args[0]];
                control.connected = true;
                control.needsPair = false;
                control.error = '';
                return { ok: true, connected: true, host: { id: 'peer-host', name: '客厅电脑', platform: 'win32', version: '0.3.0', host: '192.168.1.21', port: 45871 }, status: controlStatus() };
            case 'connectLink':
                extra.connectLinkCalls = [...(extra.connectLinkCalls || []), args[0]];
                return { ok: true, connected: true, host: { id: 'peer-host', name: '客厅电脑' }, status: controlStatus() };
            case 'disconnect':
                control.connected = false;
                return { ok: true, status: controlStatus() };
            case 'controlCmd': {
                extra.controlCmds = [...(extra.controlCmds || []), [args[0], args[1]]];
                if (extra.failNextCmd && extra.failNextCmd === args[0]) {
                    extra.failNextCmd = null;
                    return { ok: false, error: 'network', message: '连接中断，命令未送达。' };
                }
                // 模拟被控端执行后的状态回写，供乐观回显/对齐测试。
                if (args[0] === 'toggle') {
                    controlState.playing = !controlState.playing;
                    controlState.state = controlState.playing ? 'playing' : 'paused';
                } else if (args[0] === 'like') {
                    controlState.liked = !controlState.liked;
                } else if (args[0] === 'loop') {
                    controlState.loop = String(args[1] || 'off');
                } else if (args[0] === 'mute') {
                    controlState.muted = Boolean(args[1]);
                } else if (args[0] === 'volume') {
                    controlState.volume = Number(args[1]) || 0;
                } else if (args[0] === 'setStyle') {
                    controlState.styles.mode = String(args[1] || '');
                } else if (args[0] === 'setBackground') {
                    controlState.styles.background = String(args[1] || '');
                } else if (args[0] === 'setIntensity') {
                    controlState.styles.intensity = String(args[1] || '');
                }
                return { ok: true, seq: 1 };
            }
            case 'pushLyrics':
                extra.pushedLyrics = [...(extra.pushedLyrics || []), args[0]];
                return { ok: true, seq: 2 };
            case 'pushTheme':
                extra.pushedThemes = [...(extra.pushedThemes || []), args[0]];
                return { ok: true, seq: 3 };
            default:
                return null;
        }
    }

    return { dom, document, previousDocument, container, folium, values, calls, sectionHandle, control, controlData, controlState, currentRole: () => currentRole, env: extra, visualizer, themeApi, themeOverride: () => themeOverride, omni, toasts, pickFileCalls, hostStatus };
};

const mountPanel = async (env, surface = 'settings') => {
    const ctx = {
        every: (ms, listener) => {
            const timer = setInterval(listener, ms);
            return () => clearInterval(timer);
        },
        onChange: () => () => undefined,
        onFrame: () => () => undefined,
        onResize: () => () => undefined,
        onDispose: () => undefined,
        locale: 'zh-CN',
        getTheme: () => ({}),
        settings: env.sectionHandle.settings,
    };
    const cleanup = await env.registered.settingsPanel(env.container, ctx);
    return { cleanup, ctx };
};
const switchToControlTab = async (env) => {
    // 播放器页签用同一个 mount 回调，但 surface='player'。
    const ctx = {
        every: (ms, listener) => {
            const timer = setInterval(listener, ms);
            return () => clearInterval(timer);
        },
        locale: 'zh-CN',
        getTheme: () => ({}),
        settings: env.sectionHandle.settings,
    };
    return env.playerTab.mount(env.container, ctx);
};

const main = async () => {
    const env = createEnv();
    env.folium.registries.settingsSections.register = (definition) => { env.registered = definition; return env.sectionHandle; };
    env.folium.registries.playerPanelTabs.register = (definition) => { env.playerTab = definition; return { unregister: () => undefined }; };
    const mod = await import('file:///D:/folia/folia-link/client.mjs');
    const stopClient = mod.default(env.folium);
    await wait(220);
    assert.ok(env.registered, '应该注册了设置分类');
    assert.strictEqual(env.registered.id, 'link');
    assert.deepStrictEqual(env.registered.label['zh-CN'], 'Folia 多端同步', '显示名改为 Folia 多端同步');
    assert.deepStrictEqual(env.playerTab.label['zh-CN'], 'Folia 多端同步', '播放器页签同名');
    assert.ok(typeof env.registered.settingsPanel === 'function');
    assert.ok(env.playerTab && typeof env.playerTab.mount === 'function');

    /* =============================================================== 控制端面板 */
    // 控制端播放器页签：远程曲目/歌词/队列/控制 + 权限禁用 + 接受开关 + 回写 + 二维码。
    const playerCleanup = await switchToControlTab(env);
    await until(() => env.container.querySelector('[data-fk="control-panel"]'), 3000, '控制端面板挂载');
    await until(() => (env.container.querySelector('[data-fk="remote-title"]') || {}).textContent === '远程曲目', 3000, '远程曲目显示');
    const panel = env.container.querySelector('[data-fk="control-panel"]');
    assert.strictEqual(panel.getAttribute('data-surface'), 'player');
    assert.ok(env.container.textContent.includes('远程歌手'), '远程歌手显示');
    assert.ok(env.container.textContent.includes('远程专辑'), '远程专辑显示');
    // 歌词正文交给 Folia 舞台：面板只显示紧凑状态，不再自绘歌词框。
    await until(() => (env.container.querySelector('[data-fk="stage-status"]') || {}).getAttribute('data-state') === 'sent', 3000, '舞台歌词状态 sent');
    const stageRow = env.container.querySelector('[data-fk="stage-status"]');
    const stageText = env.container.querySelector('[data-fk="lyrics-status"]');
    assert.ok(stageText.textContent.includes('歌词已送到舞台'), '舞台状态显示歌词已送到');
    assert.ok(env.container.querySelector('[data-fk="stage-meta"]').textContent.includes('被控端'), '舞台来源标注被控端');
    assert.ok(env.container.querySelector('[data-fk="stage-meta"]').textContent.includes('3 行'), '舞台显示歌词行数');
    assert.strictEqual(env.container.querySelector('[data-fk="lyrics-lines"]'), null, '控制面板不再有歌词框');
    assert.strictEqual(env.container.querySelectorAll('[data-fk="lyric-line"]').length, 0, '不再渲染逐行歌词');
    assert.strictEqual(env.container.textContent.includes('第一句'), false, '歌词正文不出现在面板');
    assert.strictEqual(env.container.querySelector('[data-fk="retry-match"]').style.display, 'none', '默认不显示重新匹配');
    assert.ok(!/[▶⏸⏮⏭♡♥]/.test(env.container.textContent), '播放控件不使用字符图标');
    assert.ok(stageRow.getAttribute('data-state') === 'sent');
    console.log('ok  控制端播放器页签：远程曲目/舞台歌词状态（无歌词框）/队列');

    // 队列：点击曲目 → playIndex；不会碰本机播放。
    assert.strictEqual(env.container.querySelectorAll('[data-fk="queue-row"]').length, 2, '远程队列 2 首');
    env.container.querySelectorAll('[data-fk="queue-row"]')[1].click();
    await until(() => (env.env.controlCmds || []).some(([cmd, value]) => cmd === 'playIndex' && value === 1), 2000, '点击队列发送 playIndex');
    assert.strictEqual(env.container.querySelector('[data-fk="queue-row"]').textContent.includes('远程一'), true);
    console.log('ok  队列点击发送 playIndex');

    // 播放控制：pointerdown 单击即发；toggle 乐观翻转；其余传输按钮单击只发一次。
    const click = async (fk) => {
        const node = env.container.querySelector('[data-fk="' + fk + '"]');
        assert.ok(node, '找不到控件 ' + fk);
        node.click();
        await wait(60);
    };
    const tap = async (fk) => {
        const node = env.container.querySelector('[data-fk="' + fk + '"]');
        assert.ok(node, '找不到控件 ' + fk);
        node.dispatchEvent(new env.dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
        node.click();
        await wait(60);
    };
    const countCmd = (name) => (env.env.controlCmds || []).filter(([cmd]) => cmd === name).length;
    const toggleBtn = env.container.querySelector('[data-fk="remote-toggle"]');
    assert.strictEqual(toggleBtn.getAttribute('aria-label'), '暂停', '初始播放中显示暂停');
    const togglesBefore = countCmd('toggle');
    toggleBtn.dispatchEvent(new env.dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    assert.strictEqual(toggleBtn.getAttribute('aria-label'), '播放', 'pointerdown 后立即乐观回显暂停/播放');
    toggleBtn.click();
    await until(() => countCmd('toggle') === togglesBefore + 1, 2000, '单击只发一次 toggle');
    await wait(320);
    assert.strictEqual(countCmd('toggle'), togglesBefore + 1, 'pointerdown + click 不重复发 toggle');
    assert.strictEqual(toggleBtn.getAttribute('aria-label'), '播放', '状态回写后保持暂停回显');
    for (const fk of ['remote-prev', 'remote-next', 'remote-like', 'remote-loop', 'remote-shuffle']) {
        const before = (env.env.controlCmds || []).length;
        await tap(fk);
        assert.strictEqual((env.env.controlCmds || []).length, before + 1, fk + ' 单击只发一次命令');
    }
    const cmds = env.env.controlCmds || [];
    for (const cmd of ['toggle', 'prev', 'next', 'like', 'loop', 'shuffle']) {
        assert.ok(cmds.some(([name]) => name === cmd), '应发送 ' + cmd);
    }
    const loopCmd = cmds.find(([name]) => name === 'loop');
    assert.strictEqual(loopCmd[1], 'one', '循环 all → one');
    console.log('ok  远程播放控制：pointerdown 单击即发、toggle 即时回显，其余按钮单击只发一次');

    // 音量：range change → volume；mute → mute（单击只发一次）。
    const volume = env.container.querySelector('[data-fk="remote-volume"]');
    volume.value = '70';
    volume.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    await wait(80);
    assert.ok((env.env.controlCmds || []).some(([cmd, value]) => cmd === 'volume' && Math.abs(value - 0.7) < 1e-9), '音量 change 发送 0.7');
    const muteBefore = countCmd('mute');
    await tap('remote-mute');
    await until(() => countCmd('mute') === muteBefore + 1, 2000, '静音单击只发一次');
    assert.ok((env.env.controlCmds || []).some(([cmd, value]) => cmd === 'mute' && value === true), '静音发送 muted=true');
    console.log('ok  远程音量/静音');

    // toggle 失败回滚：先乐观翻转，失败后回到原图标并给短错误；再次单击成功。
    const beforeFail = env.controlState.playing;
    const labelBefore = toggleBtn.getAttribute('aria-label');
    const failBefore = countCmd('toggle');
    env.env.failNextCmd = 'toggle';
    toggleBtn.dispatchEvent(new env.dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    assert.notStrictEqual(toggleBtn.getAttribute('aria-label'), labelBefore, '失败前先乐观翻转');
    toggleBtn.click();
    await until(() => toggleBtn.getAttribute('aria-label') === labelBefore, 2500, '失败后图标回滚');
    await until(() => {
        const box = env.container.querySelector('[data-fk="control-error"]');
        return box && box.style.display !== 'none' && /连接中断|连接异常|失败/.test(box.textContent);
    }, 2500, '失败出现短错误');
    assert.strictEqual(env.controlState.playing, beforeFail, '失败不改变被控端播放状态');
    assert.strictEqual(countCmd('toggle'), failBefore + 1, '失败也只发一次 toggle');
    await tap('remote-toggle');
    await wait(350);
    assert.strictEqual(env.controlState.playing, !beforeFail, '再次单击成功翻转');
    console.log('ok  播放/暂停失败回滚图标并显示短错误，再次单击恢复');

    // 接受开关：默认歌词开、主题开、样式关；点击切换写入 settings。
    const acceptLyrics = env.container.querySelector('[data-fk="accept-lyrics"]');
    const acceptTheme = env.container.querySelector('[data-fk="accept-theme"]');
    const acceptStyle = env.container.querySelector('[data-fk="accept-style"]');
    assert.strictEqual(acceptLyrics.getAttribute('aria-checked'), 'true', '接受歌词默认开');
    assert.strictEqual(acceptTheme.getAttribute('aria-checked'), 'true', '接受主题默认开');
    assert.strictEqual(acceptStyle.getAttribute('aria-checked'), 'false', '同步两端样式默认关');
    const acceptStyleRow = acceptStyle.closest('.fk-switch-row') || acceptStyle.parentElement;
    assert.ok(acceptStyleRow && acceptStyleRow.textContent.includes('同步两端样式'), '样式开关文案改为同步两端样式');
    assert.strictEqual(env.container.textContent.includes('接受样式'), false, '面板不再出现接受样式口径');
    acceptStyle.click();
    assert.strictEqual(acceptStyle.getAttribute('aria-checked'), 'true', '同步两端样式点击后立即回显');
    assert.strictEqual(env.values.acceptStyle, true, '同步两端样式立即写入本地设置');
    await until(() => env.values.acceptStyle === true, 1500, '同步两端样式写入设置');
    assert.strictEqual(acceptStyle.getAttribute('aria-checked'), 'true');
    console.log('ok  接受开关默认逻辑正确（歌词开/主题开/样式同步关），点击立即回显并写入设置');

    // 被控端权限状态：只读 chip；allowStyle=false → 只读灰态，样式控件禁用。
    const modeTrigger = env.container.querySelector('[data-fk="host-style-mode"]');
    const resetStyleBtn = env.container.querySelector('[data-fk="reset-host-style"]');
    assert.strictEqual(env.container.querySelectorAll('select').length, 0, '样式下拉改用自定义菜单，不再使用原生 select');
    assert.strictEqual(modeTrigger.tagName, 'BUTTON', '下拉触发是按钮，菜单为自绘 DOM');
    assert.strictEqual(modeTrigger.disabled, true, 'allowStyle=false 时被控端样式下拉禁用');
    assert.strictEqual(resetStyleBtn.disabled, true, 'allowStyle=false 时恢复默认禁用');
    const permStyleChip = env.container.querySelector('[data-fk="remote-perm-allowStyle"]');
    const permTransportChip = env.container.querySelector('[data-fk="remote-perm-allowTransport"]');
    assert.strictEqual(permStyleChip.getAttribute('data-allowed'), 'false');
    assert.strictEqual(permStyleChip.tagName, 'SPAN', '只读权限 chip 不可点');
    assert.ok(permStyleChip.className.includes('is-off'), '关闭的权限 chip 为灰态');
    assert.strictEqual(permTransportChip.getAttribute('data-allowed'), 'true');
    assert.ok(permTransportChip.className.includes('is-on'), '允许的权限 chip 为主题色选中态');
    assert.strictEqual(env.container.querySelectorAll('[data-fk="remote-perm-chips"] [role="switch"]').length, 0, '只读权限不再用一排 switch');
    assert.strictEqual(env.container.querySelectorAll('[data-fk="remote-perm-chips"] [role="checkbox"]').length, 0, '只读权限 chip 不是可点 checkbox');
    assert.strictEqual(env.container.querySelector('[data-fk="remote-perm-count"]').textContent, '6/7', '权限计数显示 6/7');
    assert.strictEqual(loadStyle(env, 'allowStyle', true), true);
    function loadStyle(env2, key, value) {
        env2.controlState.permissions[key] = value;
        return true;
    }
    await until(() => env.container.querySelector('[data-fk="host-style-mode"]').disabled === false, 3500, '权限恢复后样式控件启用');
    assert.strictEqual(env.container.querySelector('[data-fk="remote-perm-allowStyle"]').getAttribute('data-allowed'), 'true', '权限恢复后只读 chip 变为允许');
    // 自定义下拉：点击展开、选项可读可点，选中回显并发送 setStyle。
    modeTrigger.click();
    const modeMenu = env.container.querySelector('[data-fk="host-style-mode-menu"]');
    assert.strictEqual(modeMenu.hidden, false, '点击后展开样式菜单');
    assert.strictEqual(modeMenu.getAttribute('role'), 'listbox');
    const modeOptions = Array.from(env.container.querySelectorAll('[data-fk="host-style-mode-option"]'));
    assert.deepStrictEqual(modeOptions.map(option => option.getAttribute('data-value')), ['sonnet', 'machi'], '被控端模式目录填入');
    assert.deepStrictEqual(modeOptions.map(option => option.textContent.trim()), ['十四行', '街'], '下拉选项文字可读');
    modeOptions.find(option => option.getAttribute('data-value') === 'sonnet').click();
    await until(() => (env.env.controlCmds || []).some(([cmd, value]) => cmd === 'setStyle' && value === 'sonnet'), 2000, '选择模式发送 setStyle');
    assert.strictEqual(modeMenu.hidden, true, '选中后收起菜单');
    assert.ok(modeTrigger.textContent.includes('十四行'), '选中项回显在触发按钮上');
    // 动画强度下拉同样展开可读，选中后发送 setIntensity。
    const intensityTrigger = env.container.querySelector('[data-fk="host-style-intensity"]');
    intensityTrigger.click();
    const intensityMenu = env.container.querySelector('[data-fk="host-style-intensity-menu"]');
    assert.strictEqual(intensityMenu.hidden, false, '强度菜单展开');
    const intensityOptions = Array.from(env.container.querySelectorAll('[data-fk="host-style-intensity-option"]'));
    assert.deepStrictEqual(intensityOptions.map(option => option.getAttribute('data-value')), ['calm', 'normal', 'chaotic'], '强度选项齐全');
    intensityOptions.find(option => option.getAttribute('data-value') === 'calm').click();
    await until(() => (env.env.controlCmds || []).some(([cmd, value]) => cmd === 'setIntensity' && value === 'calm'), 2000, '选择强度发送 setIntensity');
    assert.ok(intensityTrigger.textContent.includes('舒缓'), '强度选中项回显');
    env.container.querySelector('[data-fk="apply-local-style"]').click();
    await until(() => (env.env.controlCmds || []).some(([cmd, value]) => cmd === 'applyStyle' && value && value.mode === 'machi' && value.background === 'latent'), 2000, '应用本机样式发送 applyStyle（本机当前样式，不是被控端选中项）');
    console.log('ok  只读权限 chip 状态与控件禁用；自定义下拉展开/选中/回显；样式操作发送 setStyle / setIntensity / applyStyle');

    // 控制端命令被权限拒绝时：权限恢复并让 allowTransport=false → 传输按钮禁用。
    env.controlState.permissions.allowTransport = false;
    await until(() => env.container.querySelector('[data-fk="remote-toggle"]').disabled === true, 3500, 'allowTransport=false 时播放按钮禁用');
    assert.strictEqual(env.container.querySelector('[data-fk="remote-prev"]').disabled, true);
    env.controlState.permissions.allowTransport = true;
    await until(() => env.container.querySelector('[data-fk="remote-toggle"]').disabled === false, 3500, '权限恢复后播放按钮启用');
    console.log('ok  权限被撤后播放控件即时禁用，恢复后重新启用');

    // 主题回写：接受主题关 → 用本机主题覆盖按钮出现；点击发送本机 flat theme。
    acceptTheme.click();
    await until(() => env.values.acceptTheme === false, 1500, '关闭接受主题');
    await until(() => {
        const btn = env.container.querySelector('[data-fk="push-theme-btn"]');
        return btn && btn.style.display !== 'none';
    }, 3500, '显式主题回写按钮出现');
    env.container.querySelector('[data-fk="push-theme-btn"]').click();
    await until(() => (env.env.pushedThemes || []).length === 1, 2500, 'pushTheme 被调用');
    assert.strictEqual(env.env.pushedThemes[0].name, '本机主题');
    assert.strictEqual(env.env.pushedThemes[0].accentColor, '#8b7bff');
    console.log('ok  接受主题关闭后显式回写本机主题（pushTheme，flat）');

    // 歌词回写：关闭接受歌词 → 本机联网匹配（omni）→ 舞台状态切到本机匹配 → 按钮可回写。
    acceptLyrics.click();
    assert.strictEqual(acceptLyrics.getAttribute('aria-checked'), 'false', '关闭接受歌词立即回显');
    assert.strictEqual(env.values.acceptLyrics, false, '关闭接受歌词立即写入设置');
    await until(() => env.values.acceptLyrics === false, 1500, '关闭接受歌词');
    await until(() => env.omni.searchCalls.length > 0, 3500, '本机联网匹配触发');
    await until(() => {
        const meta = env.container.querySelector('[data-fk="stage-meta"]');
        return meta && meta.textContent.includes('本机匹配') && meta.textContent.includes('2 行');
    }, 3500, '舞台歌词切到本机匹配');
    assert.strictEqual(env.container.querySelectorAll('[data-fk="lyric-line"]').length, 0, '本机匹配歌词也不自绘');
    assert.strictEqual(env.container.textContent.includes('匹配一'), false, '本机匹配歌词正文不出现在面板');
    assert.ok(env.container.querySelector('[data-fk="stage-status"]').getAttribute('data-state') === 'sent', '本机匹配也经舞台显示');
    await until(() => {
        const retry = env.container.querySelector('[data-fk="retry-match"]');
        return retry && retry.style.display !== 'none';
    }, 2500, '关闭接受歌词后显示重新匹配');
    await until(() => {
        const btn = env.container.querySelector('[data-fk="push-lyrics-btn"]');
        return btn && btn.style.display !== 'none' && !btn.disabled;
    }, 3500, '本机歌词回写按钮可用');
    env.container.querySelector('[data-fk="push-lyrics-btn"]').click();
    await until(() => (env.env.pushedLyrics || []).length === 1, 2500, 'pushLyrics 被调用');
    assert.strictEqual(env.env.pushedLyrics[0].key, 'rk1', '回写歌词 key 对齐被控端当前曲');
    assert.strictEqual(env.env.pushedLyrics[0].lines.length, 2);
    assert.strictEqual(env.env.pushedLyrics[0].source, 'omni:netease');
    console.log('ok  不接受歌词时本机联网匹配（omni）并投到舞台；显式回写 pushLyrics');

    // 舞台异常：短状态提示，不占歌词框；恢复后回到已投送状态。
    env.env.stageOverride = { available: true, active: false, lastError: 'http-500', lastErrorAt: Date.now() };
    await until(() => env.container.querySelector('[data-fk="stage-status"]').getAttribute('data-state') === 'error', 3500, '舞台投送失败状态');
    assert.ok(env.container.querySelector('[data-fk="lyrics-status"]').textContent.includes('舞台投送失败'), '舞台失败短提示');
    env.env.stageOverride = { available: false };
    await until(() => env.container.querySelector('[data-fk="stage-status"]').getAttribute('data-state') === 'unavailable', 3500, '舞台未开启状态');
    assert.ok(env.container.querySelector('[data-fk="lyrics-status"]').textContent.includes('舞台未开启'), '舞台未开启短提示');
    delete env.env.stageOverride;
    await until(() => {
        const meta = env.container.querySelector('[data-fk="stage-meta"]');
        return env.container.querySelector('[data-fk="stage-status"]').getAttribute('data-state') === 'sent' && meta && meta.textContent.includes('本机匹配');
    }, 3500, '舞台状态恢复');
    console.log('ok  舞台投送失败/未开启只显示短状态，恢复后回到已投送');

    // 设备名：乐观保存并立即回显，旧 hostStatus.deviceName 不覆盖输入框；设置回滚后跟随。
    const nameInput = env.container.querySelector('[data-fk="device-name"]');
    assert.ok(nameInput, '控制端页签有设备名输入');
    nameInput.value = '控制端 A';
    nameInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(env.values.deviceName, '控制端 A', '设备名立即写入本地设置');
    await wait(900);
    assert.strictEqual(nameInput.value, '控制端 A', '旧 hostStatus 不把设备名弹回');
    env.sectionHandle.settings.set({ deviceName: '测试电脑' });
    await until(() => nameInput.value === '测试电脑', 2500, '设置回滚后设备名跟随');
    console.log('ok  控制端设备名乐观保存、不被旧状态覆盖，回滚后跟随');

    // 设备搜索：按名称过滤、选中、6 位码兜底连接。
    const peerSearch = env.container.querySelector('[data-fk="peer-search"]');
    peerSearch.value = '客厅';
    peerSearch.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    await wait(80);
    let rows = Array.from(env.container.querySelectorAll('[data-fk="peer-row"]'));
    assert.strictEqual(rows.length, 1, '按设备名过滤后只剩 1 台');
    assert.ok(rows[0].textContent.includes('客厅电脑'));
    rows[0].click();
    await until(() => (env.calls || []).some(([name, id]) => name === 'selectPeer' && id === 'peer-2'), 2000, '点击设备调用 selectPeer');
    const codeInput = env.container.querySelector('[data-fk="code-input"]');
    codeInput.value = '654321';
    env.container.querySelector('[data-fk="connect-btn"]').click();
    await until(() => (env.env.connectCalls || []).some(call => call && call.peerId === 'peer-2' && call.code === '654321'), 2500, '6 位码兜底连接');
    console.log('ok  设备名搜索过滤、选中设备、6 位码兜底连接');

    // 选择二维码图片：jsQR 真解码 + 走 connectLink。
    const link = makeLink();
    const pixels = rasterizeQr(qrSvg(link, { margin: 8 }));
    assert.strictEqual(jsQR(pixels.data, pixels.width, pixels.height) ? jsQR(pixels.data, pixels.width, pixels.height).data : null, link, '测试二维码应可被 jsQR 解出');
    const oldDocument = env.document;
    const oldFetch = globalThis.fetch;
    const oldBitmap = globalThis.createImageBitmap;
    const oldQr = globalThis.jsQR;
    globalThis.document = env.document;
    globalThis.jsQR = jsQR;
    globalThis.fetch = async () => ({ ok: true, blob: async () => ({ fake: 'blob' }) });
    globalThis.createImageBitmap = async () => ({ width: pixels.width, height: pixels.height, close: () => undefined });
    env.dom.window.HTMLCanvasElement.prototype.getContext = function getContext() {
        return { drawImage: () => undefined, getImageData: () => ({ data: pixels.data, width: pixels.width, height: pixels.height }) };
    };
    env.env.pickFileResult = { url: 'folia-mod://qr/test.png', name: 'qr.png', size: 1234 };
    env.container.querySelector('[data-fk="pick-qr"]').click();
    await until(() => (env.env.connectLinkCalls || []).length === 1, 4000, '选择二维码图片 → connectLink');
    assert.strictEqual(env.env.connectLinkCalls[0], link, '解码结果应原样交给 connectLink');
    // 粘贴链接（Ctrl+V 文本）：面板打开时 document paste → connectLink。
    const pasteEvent = new env.dom.window.Event('paste', { bubbles: true });
    pasteEvent.clipboardData = { items: [], getData: () => link };
    env.document.dispatchEvent(pasteEvent);
    await until(() => (env.env.connectLinkCalls || []).length === 2, 3000, '粘贴链接 → connectLink');
    assert.strictEqual(env.env.connectLinkCalls[1], link);
    globalThis.document = oldDocument;
    globalThis.fetch = oldFetch;
    globalThis.createImageBitmap = oldBitmap;
    globalThis.jsQR = oldQr;
    console.log('ok  选择二维码图片（jsQR 解码）与粘贴链接都交给 connectLink');

    // 角色切换：控制端 → 被控端（面板重建），再切回控制端。
    env.container.querySelector('[data-fk="role-host"]').click();
    await until(() => env.container.querySelector('[data-fk="host-panel"]'), 5000, '切到被控端后重建为被控端面板');
    assert.strictEqual(env.values.role, 'host', '角色写入设置');
    env.container.querySelector('[data-fk="role-control"]').click();
    await until(() => env.container.querySelector('[data-fk="control-panel"]'), 5000, '切回控制端后重建为控制端面板');
    assert.strictEqual(env.values.role, 'control');
    console.log('ok  角色切换：控制端 ↔ 被控端，面板按角色重建');

    // 断开：控制端面板显示未连接、远程内容消失。
    env.container.querySelector('[data-fk="disconnect-btn"]').click();
    await until(() => env.container.querySelector('[data-fk="control-status"]').textContent.includes('未连接') || env.container.querySelector('[data-fk="control-status"]').textContent.includes('需要配对'), 4000, '断开后状态更新');
    await until(() => env.container.querySelector('[data-fk="remote-title"]').textContent.includes('没有在播放') || env.container.querySelector('[data-fk="remote-title"]').textContent.includes('连接被控端'), 4000, '断开后远程曲目清空');
    await until(() => env.container.querySelector('[data-fk="stage-status"]').style.display === 'none', 2500, '断开后隐藏舞台状态');
    console.log('ok  断开后远程内容与舞台状态清空');
    playerCleanup?.();
    await wait(80);

    /* =============================================================== 被控端面板 */
    // 确保当前是 host 角色（上一段已切回控制端，这里用 prefs 再切一次即可）。
    env.sectionHandle.settings.set({ role: 'host' });
    await wait(200);
    const hostMount = await mountPanel(env, 'settings');
    await until(() => env.container.querySelector('[data-fk="host-panel"]'), 4000, '被控端面板挂载');
    await until(() => (env.container.querySelector('[data-fk="host-code"]') || {}).textContent === '246810', 3000, '配对码显示');
    // 桌面卡片布局：二维码 + 配对码 + 状态行，不再放三步引导与长说明。
    assert.strictEqual(env.container.querySelectorAll('ol li').length, 0, '不再显示三步引导');
    assert.ok(env.container.querySelector('[data-fk="host-qr"] svg'), '二维码 SVG 渲染');
    assert.ok(env.container.querySelector('[data-fk="host-code"]').closest('.fk-card'), '配对码在卡片内');
    assert.ok(env.container.textContent.includes('局域网服务运行中'), '运行状态显示');
    assert.ok(env.container.textContent.includes('47123'), '端口显示');
    // 配对窗口：挂载即打开（并续期），卸载即关闭。
    assert.ok((env.calls || []).some(([name, value]) => name === 'pairWindow' && value === true), '打开面板时开启配对窗口');
    // 7 个权限紧凑 chip（与 Lite「强制横屏→用到」同款 role=checkbox），默认全开；不再是一排 switch。
    assert.strictEqual(env.container.querySelectorAll('[data-fk="perm-chips"] [role="switch"]').length, 0, '权限不再用 7 行 switch');
    const permChips = Array.from(env.container.querySelectorAll('[data-fk="perm-chips"] [role="checkbox"]'));
    assert.strictEqual(permChips.length, 7, '应有 7 个权限 chip');
    for (const node of permChips) assert.strictEqual(node.getAttribute('aria-checked'), 'true', '权限默认全开');
    assert.strictEqual(env.container.querySelector('[data-fk="perm-count"]').textContent, '7/7', '权限计数 7/7');
    const transportChip = env.container.querySelector('[data-fk="perm-allowTransport"]');
    assert.strictEqual(transportChip.textContent.trim(), '播放控制', '权限 chip 使用短标签');
    assert.ok(transportChip.className.includes('fk-chip'), '权限为紧凑 chip');
    transportChip.click();
    assert.strictEqual(transportChip.getAttribute('aria-checked'), 'false', '权限 chip 点击后立即回显');
    assert.strictEqual(env.container.querySelector('[data-fk="perm-count"]').textContent, '6/7', '权限计数立即更新');
    await until(() => env.values.allowTransport === false, 1500, '权限开关写入设置');
    await until(() => (env.calls || []).some(([name, patch]) => name === 'prefs' && patch && patch.allowTransport === false), 2500, '权限变化同步到主进程');
    await wait(900);
    await until(() => !transportChip.hasAttribute('aria-busy'), 1500, '权限 pending 在确认后清除');
    assert.strictEqual(transportChip.getAttribute('aria-checked'), 'false', '旧 hostStatus 权限不把 chip 弹回');
    env.sectionHandle.settings.set({ allowTransport: true });
    await until(() => env.container.querySelector('[data-fk="perm-allowTransport"]').getAttribute('aria-checked') === 'true', 2500, '设置回滚后权限 chip 跟随');
    await until(() => env.container.querySelector('[data-fk="perm-count"]').textContent === '7/7', 2500, '权限计数回滚');
    console.log('ok  被控端面板：权限 chip（role=checkbox、短标签、计数、乐观回显/回滚），无 7 行 switch');

    // 设备名：乐观保存；hostStatus.deviceName 仍是旧值时不覆盖输入框。
    const hostNameInput = env.container.querySelector('[data-fk="device-name"]');
    assert.ok(hostNameInput, '被控端面板有设备名输入');
    hostNameInput.value = '书房主机';
    hostNameInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(env.values.deviceName, '书房主机', '设备名立即写入本地设置');
    await wait(900);
    assert.strictEqual(hostNameInput.value, '书房主机', '旧 hostStatus 不覆盖设备名');
    env.sectionHandle.settings.set({ deviceName: '测试电脑' });
    await until(() => hostNameInput.value === '测试电脑', 2500, '设置回滚后设备名跟随');
    console.log('ok  被控端设备名乐观保存、不被旧状态覆盖，回滚后跟随');

    // 在线设备列表 + 按设备撤销。
    const clientRow = env.container.querySelector('[data-fk="client-row"]');
    assert.ok(clientRow && clientRow.textContent.includes('手机 A'), '已配对设备显示名称');
    env.container.querySelector('[data-fk="revoke-client"]').click();
    await until(() => (env.env.revokedClients || []).includes('client-a'), 2500, '撤销设备调用 revokeClient');
    await until(() => !env.container.querySelector('[data-fk="client-row"]'), 3000, '撤销后列表移除');
    console.log('ok  被控端在线设备展示与按设备撤销');

    // 卸载：关闭配对窗口、清掉面板。
    const cleanup = hostMount.cleanup;
    cleanup?.();
    await until(() => (env.calls || []).filter(([name, value]) => name === 'pairWindow' && value === false).length >= 1, 2000, '卸载时关闭配对窗口');
    assert.strictEqual(env.container.querySelector('[data-fk="host-panel"]'), null, '卸载后面板移除');
    console.log('ok  面板卸载关闭配对窗口');

    stopClient?.();
    globalThis.document = env.previousDocument;
    await wait(50);
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
