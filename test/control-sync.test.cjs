'use strict';

// test/control-sync.test.cjs
// 渲染端同步编排（client.mjs）无头测试：不启 Electron/不挂面板，用 fake folium + fake rpc 验证真实落地逻辑。
//   控制端：接受主题（folium.theme.apply/release/被用户抢占后重新跟随）、同步两端样式（快照/恢复、远端应用、
//           本机修改在 allowStyle 时 applyStyle 回传、被拒/未允许时回弹、防回环、远端变化跟随）、
//           接受歌词（被控端歌词 → 无歌词等约 6 秒后本机联网匹配 → 补到后切回；不接受时立即本机匹配）；
//   被控端：setLyrics（lyrics.transform 覆盖 + refresh；本机换歌词/空歌词的优先级）、setTheme（theme.apply + 覆盖状态）、
//           applyStyle（限流合并写入 visualizer）、旧式 setTuning、resetStyle、本机样式/主题变化推 state。
// 跑法：node test/control-sync.test.cjs

process.env.FOLIA_LINK_LYRICS_WAIT_MS = '120';
globalThis.__FOLIA_LINK_LYRICS_WAIT_MS__ = 120;

const assert = require('assert');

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
        await wait(30);
    }
    throw new Error('until 超时：' + label + (lastError ? ' (' + lastError.message + ')' : ''));
};
const log = { info: () => {}, warn: (...args) => console.error('[warn]', ...args), error: (...args) => console.error('[error]', ...args) };

const LOCAL_THEME = { name: '本机主题', accentColor: '#8b7bff', primaryColor: '#ffffff', secondaryColor: '#b0b0c0', backgroundColor: '#101014', isDaylight: false, wordColors: [{ word: '光', color: '#ffcc00' }] };
const LOCAL_THEME_2 = { ...LOCAL_THEME, name: '本机主题二', accentColor: '#112233' };
const HOST_THEME = { name: '被控端主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#aaaaaa', backgroundColor: '#101010', isDaylight: false, wordColors: [{ word: '爱', color: '#ff0000' }] };
const HOST_THEME_2 = { ...HOST_THEME, name: '被控端主题二', accentColor: '#00ffcc' };
const LOCAL_STYLES = {
    mode: 'sonnet',
    modes: [
        { id: 'm1', label: 'M1', kind: 'builtin', tuning: { speed: { type: 'number', min: 0.5, max: 2, step: 0.1, defaultValue: 1 } } },
        { id: 'm2', label: 'M2', kind: 'builtin', tuning: { level: { type: 'number', min: 0, max: 3, step: 1, defaultValue: 1 } } },
        { id: 'sonnet', label: '十四行', kind: 'builtin', tuning: { speed: { type: 'number', min: 0.5, max: 2, step: 0.1, defaultValue: 1 } } },
        { id: 'machi', label: '街', kind: 'builtin', tuning: {} },
    ],
    background: 'b1',
    backgrounds: [{ id: 'b1', label: 'B1' }, { id: 'b2', label: 'B2' }, { id: 'latent', label: 'Latent' }, { id: 'monet', label: 'Monet' }],
    intensity: 'normal',
    tuningValues: {},
};
const REMOTE_STYLES = {
    mode: 'sonnet',
    modes: [{ id: 'sonnet', label: '十四行', kind: 'builtin' }, { id: 'machi', label: '街', kind: 'builtin' }],
    background: 'latent',
    backgrounds: [{ id: 'latent', label: 'Latent' }, { id: 'monet', label: 'Monet' }],
    intensity: 'calm',
    tuningValues: { speed: 1.5 },
};
const CAPS = { transport: true, seek: true, volume: true, loop: true, like: true, queuePlayIndex: true, queueShuffle: true, styleWrite: true, themeWrite: true, lyricsWrite: true };
const plainLine = (text, start) => ({ fullText: text, startTime: start, endTime: start + 2, words: [{ text, startTime: start, endTime: start + 2 }] });

const main = async () => {
    const events = new Map();
    const emit = (type, payload) => {
        (events.get(type) || []).slice().forEach(handler => handler(payload));
    };
    const on = (type, handler) => {
        if (!events.has(type)) events.set(type, []);
        events.get(type).push(handler);
        return () => {
            const list = events.get(type) || [];
            const index = list.indexOf(handler);
            if (index >= 0) list.splice(index, 1);
        };
    };

    /* ------------------------------------------------------------ 本地样式 */
    const viz = {
        current: { mode: 'm1', background: 'b1', intensity: 'normal', tuning: { speed: 1 } },
        tuning2: { level: 1 },
        writes: [],
        writesSinceUser: 0,
        getMode() { return this.current.mode; },
        listModes() { return LOCAL_STYLES.modes; },
        getTuning(mode) { if (mode === 'm2') return { ...this.tuning2 }; if (mode === 'm1' || mode === 'sonnet') return { ...this.current.tuning }; return {}; },
        setMode: function setMode(id) {
            this.writes.push(['mode', id]);
            this.writesSinceUser += 1;
            this.current.mode = id;
            emit('visualizer.modeChanged', { mode: id, origin: { kind: 'mod', modId: 'folia-link' } });
            return { ok: true, mode: id };
        },
        getBackground() { return this.current.background; },
        setBackground: function setBackground(id) {
            this.writes.push(['background', id]);
            this.writesSinceUser += 1;
            this.current.background = id;
            emit('visualizer.backgroundChanged', { background: id, origin: { kind: 'mod', modId: 'folia-link' } });
            return { ok: true, background: id };
        },
        listBackgrounds() { return LOCAL_STYLES.backgrounds; },
        getAnimationIntensity() { return this.current.intensity; },
        setAnimationIntensity: function setAnimationIntensity(value) {
            this.writes.push(['intensity', value]);
            this.writesSinceUser += 1;
            this.current.intensity = value;
            emit('visualizer.animationIntensityChanged', { intensity: value, origin: { kind: 'mod', modId: 'folia-link' } });
            return { ok: true, intensity: value };
        },
        setTuning: function setTuning(mode, patch) {
            this.writes.push(['tuning', mode, patch]);
            this.writesSinceUser += 1;
            if (mode === 'm1' || mode === 'sonnet') Object.assign(this.current.tuning, patch);
            else if (mode === 'm2') Object.assign(this.tuning2, patch);
            const tuned = mode === 'm2' ? { ...this.tuning2 } : (mode === 'm1' || mode === 'sonnet' ? { ...this.current.tuning } : {});
            emit('visualizer.tuningChanged', { mode, tuning: tuned, origin: { kind: 'mod', modId: 'folia-link' } });
            return { ok: true, tuning: tuned, ignored: [] };
        },
    };

    /* ------------------------------------------------------------ 本地主题 */
    let themeCurrent = { ...LOCAL_THEME, wordColors: LOCAL_THEME.wordColors.map(entry => ({ ...entry })) };
    let themeOverride = { modId: null, writable: true };
    const theme = {
        applyCalls: [],
        releaseCalls: 0,
        getCurrent: () => ({ ...themeCurrent, wordColors: (themeCurrent.wordColors || []).map(entry => ({ ...entry })) }),
        getOverride: () => ({ ...themeOverride }),
        apply: (input) => {
            theme.applyCalls.push({ input, at: Date.now() });
            themeCurrent = { ...input.light, isDaylight: false, wordColors: (input.light.wordColors || []).map(entry => ({ ...entry })) };
            themeOverride = { modId: 'folia-link', writable: true };
            emit('theme.overrideChanged', { override: { ...themeOverride }, origin: { kind: 'mod', modId: 'folia-link' } });
            emit('theme.changed', { theme: theme.getCurrent() });
            return { ok: true, override: { ...themeOverride } };
        },
        release: () => {
            theme.releaseCalls += 1;
            const wasOurs = themeOverride.modId === 'folia-link';
            themeOverride = { modId: null, writable: true };
            themeCurrent = { ...LOCAL_THEME, wordColors: LOCAL_THEME.wordColors.map(entry => ({ ...entry })) };
            emit('theme.overrideChanged', { override: { ...themeOverride }, origin: { kind: 'mod', modId: 'folia-link' } });
            emit('theme.changed', { theme: theme.getCurrent() });
            return wasOurs;
        },
    };

    /* ------------------------------------------------------------ 本机歌词（被控端） */
    let hostRawLines = [];
    let displayedLines = [];
    let hostSong = { id: 'h1', title: '本机歌', artist: '本机歌手' };
    const lyricsApi = {
        getLines: () => displayedLines,
        refresh: () => {
            const event = { song: hostSong, lines: hostRawLines.map(line => ({ ...line, words: (line.words || []).map(word => ({ ...word })) })) };
            (events.get('lyrics.transform') || []).slice().forEach(handler => handler(event));
            displayedLines = event.lines;
        },
    };
    const hostLocalLoad = (lines) => {
        hostRawLines = lines.map(line => ({ ...line, words: (line.words || []).map(word => ({ ...word })) }));
        const event = { song: hostSong, lines: hostRawLines.map(line => ({ ...line, words: (line.words || []).map(word => ({ ...word })) })) };
        (events.get('lyrics.transform') || []).slice().forEach(handler => handler(event));
        displayedLines = event.lines;
        emit('lyrics.loaded', { song: hostSong, lines: displayedLines });
    };

    /* ------------------------------------------------------------ 假播放器/状态 */
    const playback = {
        getState: () => ({ song: hostSong, state: 'playing', position: 3, duration: 100, liked: false, canLike: true }),
        getVolume: () => ({ volume: 0.8, muted: false }),
        getLoopMode: () => 'off',
        getQueue: () => ({ items: [], length: 0, currentIndex: -1, version: 'hv', kind: 'queue' }),
    };

    /* ------------------------------------------------------------ 假控制端状态 */
    const ctl = {
        connected: true,
        connecting: false,
        needsPair: false,
        error: '',
        scanning: false,
        selectedPeerId: 'peer-host',
        peers: [{ id: 'peer-host', name: '客厅电脑', host: '192.168.1.21', port: 45871, platform: 'win32', paired: true, pairWindowOpen: true, allowPair: true }],
        dataRev: 1,
        data: {
            queue: { rev: 1, index: 0, kind: 'queue', items: [{ index: 0, title: '远程一', artist: '甲' }] },
            lyrics: { rev: 1, key: 'rk1', title: '远程曲目', artist: '远程歌手', source: 'host', lines: [{ s: 0, e: 5, t: '被控端词一', tr: '', ro: '', w: [] }, { s: 5, e: 10, t: '被控端词二', tr: '', ro: '', w: [] }] },
        },
        state: {
            proto: 2,
            host: { id: 'peer-host', name: '客厅电脑', platform: 'win32', version: '0.3.0' },
            track: { key: 'rk1', title: '远程曲目', artist: '远程歌手', album: '', cover: '', source: 'netease' },
            playing: true,
            state: 'playing',
            position: 1,
            duration: 100,
            volume: 0.5,
            muted: false,
            loop: 'off',
            liked: false,
            canLike: true,
            permissions: { allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true },
            capabilities: { ...CAPS },
            theme: HOST_THEME,
            themeRev: 1,
            styles: REMOTE_STYLES,
            styleRev: 1,
            queue: { rev: 1, length: 1, index: 0, kind: 'queue' },
            lyrics: { rev: 1, lines: 2, key: 'rk1', title: '远程曲目', artist: '远程歌手', source: 'host' },
        },
    };

    /* ------------------------------------------------------------ fake rpc */
    let role = 'control';
    const values = {
        role: 'control', deviceName: '测试控制机',
        allowTransport: true, allowVolume: true, allowQueue: true, allowLyrics: true, allowTheme: true, allowStyle: true, allowPair: true,
        acceptLyrics: true, acceptTheme: true, acceptStyle: false,
        port: 45871, pairCode: '', pairUrl: '',
    };
    const calls = {
        prefs: [], controlCmd: [], pushLyrics: [], pushTheme: [], state: [], lyrics: [], queue: [], connectLink: [], connect: [], stageLyrics: [],
    };
    const hooks = {};
    const toasts = [];
    let onApplyStyle = null;
    const rpc = {
        call: async (name, ...args) => {
            switch (name) {
                case 'status': {
                    if (role === 'host') {
                        return { role: 'host', running: true, port: 45871, id: 'dev-1', name: '测试控制机', platform: 'win32', version: '0.3.0', deviceId: 'dev-1', deviceName: '测试控制机', code: '123456', pairWindowOpen: false, permissions: {}, clientList: [], qr: '', linkUrl: '' };
                    }
                    return { role: 'control', running: false, port: 0, id: 'dev-1', name: '测试控制机', platform: 'win32', deviceId: 'dev-1', deviceName: '测试控制机', code: '', permissions: {}, clientList: [], qr: '', linkUrl: '' };
                }
                case 'prefs': {
                    const patch = args[0] && typeof args[0] === 'object' ? args[0] : {};
                    calls.prefs.push(patch);
                    if (hooks.prefsDelay) await wait(hooks.prefsDelay);
                    if (hooks.failPrefs) throw new Error('prefs failed');
                    if (patch.role === 'host' || patch.role === 'control') role = patch.role;
                    return { role, running: role === 'host', port: 45871, deviceId: 'dev-1', deviceName: '测试控制机', permissions: {}, clientList: [], qr: '' };
                }
                case 'stageLyrics':
                    calls.stageLyrics.push(args[0]);
                    return { ok: true, stage: { active: Boolean(args[0]) } };
                case 'state':
                    calls.state.push(args[0]);
                    return { ok: true };
                case 'queue':
                    calls.queue.push(args[0]);
                    return { ok: true };
                case 'lyrics':
                    calls.lyrics.push(args[0]);
                    return { ok: true, rev: calls.lyrics.length };
                case 'commands':
                    return [];
                case 'ackState':
                    return { lyrics: 0, queue: 0, lyricsRev: 0, queueRev: 0, at: 0 };
                case 'pairWindow':
                    return { ok: true, open: Boolean(args[0]) };
                case 'controlStatus':
                    return {
                        role: 'control',
                        deviceId: 'dev-1',
                        deviceName: '测试控制机',
                        self: { id: 'dev-1', name: '测试控制机', platform: 'win32' },
                        scanning: ctl.scanning,
                        scanKind: '',
                        scannedAt: Date.now(),
                        peers: ctl.peers,
                        selectedPeerId: ctl.selectedPeerId,
                        connected: ctl.connected,
                        connecting: ctl.connecting,
                        host: ctl.connected ? { id: 'peer-host', name: '客厅电脑', platform: 'win32', version: '0.3.0', host: '192.168.1.21', port: 45871 } : null,
                        needsPair: ctl.needsPair,
                        tokenSaved: true,
                        error: ctl.error,
                        errorAt: 0,
                        permissions: ctl.connected ? ctl.state.permissions : null,
                        capabilities: ctl.connected ? ctl.state.capabilities : null,
                        state: ctl.connected ? ctl.state : null,
                        stateAt: Date.now(),
                        queue: ctl.connected ? ctl.state.queue : null,
                        lyrics: ctl.connected ? ctl.state.lyrics : null,
                        dataRev: ctl.dataRev,
                        accept: { lyrics: values.acceptLyrics, theme: values.acceptTheme, style: values.acceptStyle },
                    };
                case 'controlData':
                    return { dataRev: ctl.dataRev, queue: ctl.data.queue, lyrics: ctl.data.lyrics };
                case 'controlCmd': {
                    calls.controlCmd.push([args[0], args[1]]);
                    if (args[0] === 'applyStyle' && onApplyStyle) return onApplyStyle(args[1]);
                    return { ok: true, seq: calls.controlCmd.length };
                }
                case 'pushLyrics':
                    calls.pushLyrics.push(args[0]);
                    return { ok: true, seq: 1 };
                case 'pushTheme':
                    calls.pushTheme.push(args[0]);
                    return { ok: true, seq: 1 };
                case 'connect':
                    calls.connect.push(args[0]);
                    ctl.connected = true;
                    return { ok: true, connected: true, host: { id: 'peer-host', name: '客厅电脑' }, status: null };
                case 'connectLink':
                    calls.connectLink.push(args[0]);
                    return { ok: true, connected: true, host: { id: 'peer-host', name: '客厅电脑' }, status: null };
                case 'disconnect':
                    ctl.connected = false;
                    return { ok: true };
                case 'scan':
                    return { ok: true, started: true };
                case 'selectPeer':
                    return { ok: true };
                default:
                    return null;
            }
        },
    };

    /* ------------------------------------------------------------ 假 omni（本机歌词匹配） */
    const omni = {
        searchCalls: [],
        lyricsCalls: [],
        searchSongs: async (query) => {
            omni.searchCalls.push(query);
            const track = ctl.state.track || {};
            return { items: [{ id: 'omni-1', source: 'netease', ref: 'ref-1', title: track.title || '远程曲目', artist: track.artist || '远程歌手' }], total: 1 };
        },
        getLyrics: async (song) => {
            omni.lyricsCalls.push(song.id);
            return { isPureMusic: false, lines: [plainLine('匹配歌词一', 0), plainLine('匹配歌词二', 3)] };
        },
    };

    const sectionValues = values;
    const changeListeners = new Set();
    const sectionHandle = {
        id: 'link',
        settings: {
            get: () => ({ ...sectionValues }),
            set: (patch) => {
                const beforeRole = role;
                Object.assign(sectionValues, patch);
                if (patch.role === 'host' || patch.role === 'control') role = patch.role;
                if (patch.role && patch.role !== beforeRole) {
                    // 模拟主进程角色切换完成后 status 随之改变
                }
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
    const registeredDefs = [];
    const folium = {
        modId: 'folia-link',
        env: { context: 'main' },
        host: { folia: { major: 2, minor: 0, patch: 0 } },
        log,
        rpc: { call: (...args) => rpc.call(...args), on: () => () => undefined },
        registries: {
            settingsSections: { register: (definition) => { registeredDefs.push(definition); return sectionHandle; } },
            playerPanelTabs: { register: () => ({ unregister: () => undefined }) },
        },
        ui: { toast: (message, options) => { toasts.push({ message, options }); } },
        playback,
        lyrics: lyricsApi,
        visualizer: viz,
        theme,
        events: { on, emit },
        omni,
        i18n: undefined,
        onDispose: () => undefined,
    };

    const mod = await import('file:///D:/folia/folia-link/client.mjs');
    const stopClient = mod.default(folium);
    assert.strictEqual(registeredDefs.length, 1);
    const setSettings = (patch) => {
        sectionHandle.settings.set(patch);
    };

    /* ================================================================ 控制端 */
    // 1) 接受主题默认开：跟随被控端主题（flat→light/dark 同配色）。
    await until(() => theme.applyCalls.length >= 1, 4000, '接受主题：自动 apply');
    const firstThemeCall = theme.applyCalls[0];
    assert.deepStrictEqual(firstThemeCall.input.light, firstThemeCall.input.dark, 'flat 同配色填 light/dark');
    assert.strictEqual(firstThemeCall.input.light.accentColor, '#ff8800');
    assert.strictEqual(firstThemeCall.input.light.name, '被控端主题');
    assert.strictEqual(themeOverride.modId, 'folia-link');
    assert.strictEqual(viz.writes.length, 0, '样式同步默认关：不改本机样式');
    console.log('ok  控制端接受主题默认开：folium.theme.apply 跟随被控端主题（light/dark 同配色）');

    // 2) 同步两端样式开：先快照本机样式，再应用被控端样式（模式/背景/强度/参数）；本机没有的模式/参数保留并提示。
    const snapshotBefore = JSON.parse(JSON.stringify(viz.current));
    assert.strictEqual(snapshotBefore.mode, 'm1');
    setSettings({ acceptStyle: true });
    await until(() => viz.current.mode === 'sonnet' && viz.current.background === 'latent' && viz.current.intensity === 'calm' && viz.current.tuning.speed === 1.5, 5000, '接受样式：应用被控端样式');
    assert.strictEqual(themeOverride.modId, 'folia-link');
    console.log('ok  控制端同步两端样式：快照本机样式 + 应用被控端样式（模式/背景/强度/参数）');

    // 3) 本机用户改样式 → 防抖后 applyStyle 回传；被控端接受后以被控端 rev 为准，不无限回环。
    viz.writesSinceUser = 0;
    const cmdBefore = calls.controlCmd.length;
    viz.current.mode = 'machi';
    emit('visualizer.modeChanged', { mode: 'machi', origin: { kind: 'user', modId: null } });
    await until(() => calls.controlCmd.slice(cmdBefore).some(([cmd, value]) => cmd === 'applyStyle' && value && value.mode === 'machi'), 3000, '本机改样式回传 applyStyle');
    const forwardPatch = calls.controlCmd.slice(cmdBefore).find(([cmd]) => cmd === 'applyStyle')[1];
    assert.strictEqual(forwardPatch.mode, 'machi');
    assert.strictEqual(forwardPatch.background, 'latent', '回传带当前本机背景（与被控端一致）');
    assert.strictEqual(forwardPatch.intensity, 'calm');
    // 模拟被控端接受并应用：styleRev++、样式变化 → 控制端跟随，不产生新的回传。
    ctl.state.styles = { ...ctl.state.styles, mode: 'machi' };
    ctl.state.styleRev += 1;
    await until(() => viz.current.mode === 'machi', 3000, '被控端接受后本机跟随');
    await wait(450);
    const forwards = calls.controlCmd.slice(cmdBefore).filter(([cmd]) => cmd === 'applyStyle');
    assert.strictEqual(forwards.length, 1, '应用远端样式不触发回环（只回传 1 次）');
    console.log('ok  控制端本机改样式防抖回传 applyStyle；接受后跟随，无回环');

    // 4) 被控端允许样式=false：本机修改不回传、回弹为被控端样式，并提示。
    ctl.state.permissions.allowStyle = false;
    await wait(800);
    const cmdsBeforeDenied = calls.controlCmd.length;
    viz.current.mode = 'sonnet';
    emit('visualizer.modeChanged', { mode: 'sonnet', origin: { kind: 'user', modId: null } });
    await until(() => viz.current.mode === 'machi', 4000, '未允许修改时回弹为被控端样式');
    await wait(250);
    assert.strictEqual(calls.controlCmd.slice(cmdsBeforeDenied).filter(([cmd]) => cmd === 'applyStyle').length, 0, '未允许时不应回传');
    console.log('ok  被控端未允许样式时本地修改被回弹（不回传）');

    // 5) 允许但被控端拒绝（403）：回滚到被控端样式。
    ctl.state.permissions.allowStyle = true;
    await wait(800);
    onApplyStyle = () => ({ ok: false, error: 'permission', permission: 'style', message: '权限关闭' });
    const cmdsBeforeReject = calls.controlCmd.length;
    viz.current.mode = 'sonnet';
    emit('visualizer.modeChanged', { mode: 'sonnet', origin: { kind: 'user', modId: null } });
    await until(() => calls.controlCmd.slice(cmdsBeforeReject).some(([cmd]) => cmd === 'applyStyle'), 3000, '回传 applyStyle（将被拒）');
    await until(() => viz.current.mode === 'machi', 3000, '被拒后回滚到被控端样式');
    onApplyStyle = null;
    console.log('ok  回传被被控端拒绝后回滚到被控端样式');

    // 6) 其他控制端/被控端本地改样式：styleRev 变化 → 本机跟随（远端为准）。
    ctl.state.styles = { ...ctl.state.styles, mode: 'sonnet', background: 'monet', intensity: 'chaotic', tuningValues: { speed: 1.8 } };
    ctl.state.styleRev += 1;
    await until(() => viz.current.mode === 'sonnet' && viz.current.background === 'monet' && viz.current.intensity === 'chaotic' && viz.current.tuning.speed === 1.8, 5000, '远端样式变化跟随');
    console.log('ok  被控端样式变化（styleRev）时控制端跟随');

    // 7) 关闭样式同步 → 恢复本机快照（原始模式/背景/强度/参数），并清掉快照。
    setSettings({ acceptStyle: false });
    await until(() => viz.current.mode === 'm1' && viz.current.background === 'b1' && viz.current.intensity === 'normal' && viz.current.tuning.speed === 1, 5000, '关闭接受样式后恢复本机快照');
    console.log('ok  关闭样式同步恢复本机样式快照');

    // 8) 主题：关闭接受 → release；本机选主题不再被拉回；重新接受 → apply；接受中被用户抢主题 → 重新跟随；远端换主题 → apply。
    const releaseBefore = theme.releaseCalls;
    setSettings({ acceptTheme: false });
    await until(() => theme.releaseCalls >= releaseBefore + 1, 3000, '关闭接受主题 → release');
    assert.strictEqual(themeOverride.modId, null, 'release 后屏幕主题归还本机');
    const applyCountAfterOff = theme.applyCalls.length;
    // 本机用户选主题：接受主题关 → 不应重新 apply。
    themeOverride = { modId: null, writable: true };
    themeCurrent = { ...LOCAL_THEME_2, wordColors: [] };
    emit('theme.overrideChanged', { override: { ...themeOverride }, origin: { kind: 'user', modId: null } });
    emit('theme.changed', { theme: theme.getCurrent() });
    await wait(500);
    assert.strictEqual(theme.applyCalls.length, applyCountAfterOff, '关闭接受主题后本机选主题不应被拉回');
    // 重新接受 → apply 当前远端主题。
    setSettings({ acceptTheme: true });
    await until(() => theme.applyCalls.length >= applyCountAfterOff + 1, 4000, '重新接受主题 → apply');
    assert.strictEqual(theme.applyCalls[theme.applyCalls.length - 1].input.light.accentColor, '#ff8800');
    assert.strictEqual(themeOverride.modId, 'folia-link');
    // 接受中被用户抢主题 → 自动重新跟随。
    const applyCountBeforeUser = theme.applyCalls.length;
    themeOverride = { modId: null, writable: true };
    themeCurrent = { ...LOCAL_THEME_2, wordColors: [] };
    emit('theme.overrideChanged', { override: { ...themeOverride }, origin: { kind: 'user', modId: null } });
    await until(() => themeOverride.modId === 'folia-link' && theme.applyCalls.length > applyCountBeforeUser, 4000, '接受主题时用户抢主题 → 重新跟随');
    // 远端换主题 → apply 新主题。
    ctl.state.theme = HOST_THEME_2;
    ctl.state.themeRev += 1;
    await until(() => { const last = theme.applyCalls[theme.applyCalls.length - 1]; return last && last.input.light.accentColor === '#00ffcc'; }, 5000, '远端换主题 → apply 新主题');
    console.log('ok  主题：关闭 release / 本机选主题按接受状态处理 / 接受时用户抢占后重新跟随 / 远端换主题跟随');

    // 9) 歌词：接受时用被控端歌词；被控端无当前曲歌词 → 等约 6 秒（测试 120ms）后本机联网匹配；补到后切回；
    //    不接受时立即本机联网匹配；匹配结果不自动回写。
    const searchBefore = omni.searchCalls.length;
    await wait(250);
    assert.strictEqual(omni.searchCalls.length, searchBefore, '接受歌词且被控端有当前曲歌词时不做本机匹配');
    assert.strictEqual(calls.stageLyrics.length, 0, '接受歌词且被控端有词时不用本机歌词喂 Stage');
    // 切到没有歌词的曲目：等约 6 秒（测试 120ms）再匹配；等待期间不请求。
    ctl.state.track = { key: 'rk2', title: '无词歌', artist: '无词歌手', album: '', cover: '', source: 'netease' };
    ctl.state.lyrics = { rev: 0, lines: 0, key: '', title: '', artist: '', source: '' };
    ctl.data.lyrics = null;
    ctl.dataRev += 1;
    await until(() => ctl.dataRev === 2 || true, 500, 'wait');
    await wait(40);
    assert.strictEqual(omni.searchCalls.length, searchBefore, '等待窗口内不应立即做本机匹配');
    await until(() => omni.searchCalls.length > searchBefore, 3000, '等待后本机联网匹配触发');
    assert.ok(omni.searchCalls[omni.searchCalls.length - 1].includes('无词歌'), '本机匹配使用被控端当前曲名');
    await until(() => omni.lyricsCalls.length >= 1, 2500, '本机匹配取到歌词');
    await wait(120);
    const searchAfterMatch = omni.searchCalls.length;
    // 被控端补到歌词 → 切回被控端歌词（不再本机匹配）。
    ctl.data.lyrics = { rev: 2, key: 'rk2', title: '无词歌', artist: '无词歌手', source: 'host', lines: [{ s: 0, e: 3, t: '补到的词一', tr: '', ro: '', w: [] }, { s: 3, e: 6, t: '补到的词二', tr: '', ro: '', w: [] }] };
    ctl.dataRev += 1;
    ctl.state.lyrics = { rev: 2, lines: 2, key: 'rk2', title: '无词歌', artist: '无词歌手', source: 'host' };
    await wait(900);
    assert.strictEqual(omni.searchCalls.length, searchAfterMatch, '被控端补到歌词后不再本机匹配（切回被控端歌词）');
    // 不接受歌词：立即本机匹配（无需等待），且不自动回写。
    ctl.state.track = { key: 'rk3', title: '另一首', artist: '另一歌手', album: '', cover: '', source: 'netease' };
    ctl.state.lyrics = { rev: 0, lines: 0, key: '', title: '', artist: '', source: '' };
    ctl.data.lyrics = null;
    ctl.dataRev += 1;
    const pushLyricsBefore = calls.pushLyrics.length;
    setSettings({ acceptLyrics: false });
    await until(() => omni.searchCalls.some(query => query.includes('另一首')), 3000, '不接受歌词时立即本机匹配');
    await wait(350);
    assert.strictEqual(calls.pushLyrics.length, pushLyricsBefore, '本机匹配结果不自动回写被控端');
    const stagedDoc = calls.stageLyrics[calls.stageLyrics.length - 1];
    assert.ok(stagedDoc && stagedDoc.key === 'rk3' && stagedDoc.lines && stagedDoc.lines[0].t === '匹配歌词一' && stagedDoc.source === 'omni:netease', '本机匹配歌词交给 main 推 Stage（key 对齐远程曲目）');
    // 本机匹配完成后显式回写按钮才可用：直接验证不会自动 push（上面）；再测接受歌词恢复。
    setSettings({ acceptLyrics: true });
    await wait(250);
    console.log('ok  歌词：被控端歌词 / 无词等待后本机匹配 / 补到切回 / 不接受时立即匹配且不回写');

    // 10) 断开：主题 release、样式同步已关闭；控制端状态清空。
    const releaseBeforeDisconnect = theme.releaseCalls;
    ctl.connected = false;
    ctl.dataRev += 1;
    await until(() => theme.releaseCalls >= releaseBeforeDisconnect + 1, 3000, '断开后 release 主题');
    assert.strictEqual(themeOverride.modId, null);
    console.log('ok  断开连接后释放主题覆盖');

    /* ================================================================ 乐观设置 */
    // 成功：本地立即回显，确认后不被旧值覆盖。
    setSettings({ deviceName: '成功改名' });
    assert.strictEqual(sectionHandle.settings.get().deviceName, '成功改名', '设备名先本地立即回显');
    await until(() => calls.prefs.some(patch => patch && patch.deviceName === '成功改名'), 2500, 'prefs 已发出');
    await wait(250);
    assert.strictEqual(sectionHandle.settings.get().deviceName, '成功改名', '确认成功不弹回旧值');
    // 失败：回滚到主进程确认值并给短提示。
    hooks.failPrefs = true;
    setSettings({ deviceName: '失败改名' });
    assert.strictEqual(sectionHandle.settings.get().deviceName, '失败改名', '失败前也先本地回显');
    await until(() => sectionHandle.settings.get().deviceName === '测试控制机', 6000, '保存失败后回滚设备名');
    assert.ok(toasts.some(item => item.message.includes('设置未生效')), '保存失败给短提示');
    hooks.failPrefs = false;
    await wait(300);
    assert.strictEqual(sectionHandle.settings.get().deviceName, '测试控制机', '回滚后保持确认值');
    console.log('ok  乐观设置：先本地回显，成功不弹回；失败回滚并短提示');

    /* ================================================================ 被控端 */
    // 切到被控端：主进程 status.role 变化 → 客户端 applyRole。
    role = 'host';
    await until(() => calls.stageLyrics.some(doc => doc === null), 3000, '切到被控端时清空 Stage 本机歌词');
    await until(() => calls.state.some(snapshot => snapshot && snapshot.track && snapshot.track.title === '本机歌'), 4000, '切到被控端后推 state');
    await wait(200);
    const lastState = () => calls.state[calls.state.length - 1];
    assert.strictEqual(lastState().theme.name, '本机主题', '被控端初始主题为本机主题');
    assert.strictEqual(lastState().styles.mode, 'm1', '被控端初始样式为本机快照恢复后的模式');
    assert.strictEqual(lastState().permissions, undefined, '被控端 state 不自己塞 permissions（由服务端按 prefs 加）');
    assert.ok(lastState().capabilities && lastState().capabilities.themeWrite === true && lastState().capabilities.lyricsWrite === true && lastState().capabilities.styleWrite === true, 'state 带 capabilities');
    console.log('ok  被控端切角色后推 state（含主题/样式/capabilities）');

    // setLyrics：lyrics.transform 覆盖 + refresh；被推给 /api/lyrics（rpc lyrics）。
    const remoteLyricsDoc = {
        key: 'h1', title: '本机歌', artist: '本机歌手', source: 'remote',
        lines: [
            { s: 0, e: 2, t: '远程词一', tr: 'remote one', ro: '', w: [{ t: '远程', s: 0, e: 1 }] },
            { s: 2, e: 4, t: '远程词二', tr: '', ro: '', w: [] },
        ],
    };
    calls.controlCmd.length = 0;
    const commandsQueue = [];
    let commandSeq = 0;
    const pushCommand = (cmd, value) => {
        commandSeq += 1;
        commandsQueue.push({ seq: commandSeq, cmd, value });
    };
    // 把 fake rpc 'commands' 接到队列（client 的 commands 轮询）。
    // 重新包一层：在上面的 rpc 对象上追加处理。
    const originalCall = rpc.call;
    rpc.call = async (name, ...args) => {
        if (name === 'commands') {
            const since = Number(args[0]) || 0;
            return commandsQueue.filter(entry => entry.seq > since);
        }
        return originalCall(name, ...args);
    };
    pushCommand('setLyrics', remoteLyricsDoc);
    await until(() => displayedLines.length === 2 && displayedLines[0].fullText === '远程词一', 3000, 'setLyrics 覆盖生效');
    assert.strictEqual(displayedLines[0].translation, 'remote one', '覆盖歌词带翻译');
    assert.strictEqual(displayedLines[0].words[0].text, '远程', '覆盖歌词带逐字');
    await until(() => calls.lyrics.some(doc => doc.lines && doc.lines[0] && doc.lines[0].t === '远程词一'), 3000, '覆盖歌词推给 /api/lyrics');
    console.log('ok  被控端 setLyrics：lyrics.transform 覆盖 + refresh，并推给服务端');

    // 本机换歌词（手动匹配/本地加载）：本机优先，清掉覆盖并恢复本机歌词。
    hostLocalLoad([plainLine('本机新词一', 0), plainLine('本机新词二', 2)]);
    await until(() => displayedLines.length === 2 && displayedLines[0].fullText === '本机新词一', 3000, '本机换歌词后清覆盖');
    await until(() => calls.lyrics.some(doc => doc.lines && doc.lines[0] && doc.lines[0].t === '本机新词一'), 3000, '本机歌词推给服务端');
    await wait(800);
    assert.strictEqual(lastState().lyric && lastState().lyric.text, '本机新词二', 'state.lyric 反映本机歌词（位置 3s → 第二行）');
    // 覆盖已清：再遇到空歌词不会复活旧覆盖。
    hostLocalLoad([]);
    await wait(900);
    assert.strictEqual(displayedLines.length, 0, '旧覆盖已被清除，不应复活');
    console.log('ok  被控端本机换歌词优先并清掉覆盖（不复活）');

    // 再次 setLyrics，本机歌曲没有歌词（空加载）时保留覆盖（例如本机无词、控制端供词）。
    pushCommand('setLyrics', remoteLyricsDoc);
    await until(() => displayedLines.length === 2 && displayedLines[0].fullText === '远程词一', 3000, '再次应用覆盖');
    hostLocalLoad([]);
    await wait(700);
    assert.strictEqual(displayedLines.length, 2, '本机空歌词加载不应清掉控制端覆盖');
    assert.strictEqual(displayedLines[0].fullText, '远程词一');
    console.log('ok  被控端本机无歌词（空加载）时保留控制端覆盖');

    // clearLyrics：清覆盖并恢复本机（空）。
    pushCommand('clearLyrics');
    await until(() => displayedLines.length === 0, 3000, 'clearLyrics 清覆盖恢复本机');
    console.log('ok  被控端 clearLyrics 清覆盖、恢复本机歌词');

    // setTheme：用 folium.theme.apply（flat→light/dark）；覆盖后 state.theme 反映覆盖主题。
    const themeCallsBefore = theme.applyCalls.length;
    pushCommand('setTheme', { name: '控制端主题', accentColor: '#00ff00', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#000000', isDaylight: false, wordColors: [{ word: '光', color: '#ffff00' }] });
    await until(() => theme.applyCalls.length > themeCallsBefore, 3000, '被控端 setTheme → folium.theme.apply');
    const hostApply = theme.applyCalls[theme.applyCalls.length - 1];
    assert.strictEqual(hostApply.input.light.accentColor, '#00ff00');
    assert.deepStrictEqual(hostApply.input.light, hostApply.input.dark);
    assert.strictEqual(themeOverride.modId, 'folia-link');
    await until(() => lastState().theme && lastState().theme.name === '控制端主题' && lastState().theme.accentColor === '#00ff00', 3000, 'state.theme 反映覆盖主题');
    console.log('ok  被控端 setTheme：folium.theme.apply 覆盖，state.theme 反映实际屏幕主题');

    // applyStyle：合并写入 visualizer（模式/背景/强度/参数）；未知键忽略。
    pushCommand('applyStyle', { mode: 'm2', background: 'b2', intensity: 'chaotic', tuning: { level: 2.5, ghost: 9 } });
    await until(() => viz.current.mode === 'm2' && viz.current.background === 'b2' && viz.current.intensity === 'chaotic' && viz.tuning2.level === 2.5, 5000, 'applyStyle 合并应用');
    await until(() => lastState().styles && lastState().styles.mode === 'm2' && lastState().styles.background === 'b2' && lastState().styles.intensity === 'chaotic', 3000, 'state.styles 反映应用结果');
    assert.ok(viz.writes.some(entry => entry[0] === 'tuning' && entry[2] && entry[2].level === 2.5), '参数写入目标模式');
    assert.ok(!viz.writes.some(entry => entry[0] === 'tuning' && entry[2] && 'ghost' in entry[2]), '未知参数不写入');
    console.log('ok  被控端 applyStyle：合并校验后写入 visualizer，未知参数忽略');

    // 旧式 setTuning 可写非当前模式参数；resetStyle 将当前模式参数回默认 + 强度 normal。
    pushCommand('setTuning', { mode: 'm1', patch: { speed: 1.8 } });
    await until(() => viz.current.tuning.speed === 1.8, 4000, '旧式 setTuning 写 m1 参数');
    assert.strictEqual(viz.current.mode, 'm2', '旧式 setTuning 不切模式');
    pushCommand('resetStyle');
    await until(() => viz.tuning2.level === 1 && viz.current.intensity === 'normal', 5000, 'resetStyle 回默认');
    console.log('ok  被控端旧式 setTuning（非当前模式）与 resetStyle');

    // 本机用户选主题（把覆盖顶掉）：被控端不抢回；state 推真实本机主题。
    theme.release(); // 模拟用户选主题：覆盖被结束（release 也会触发 overrideChanged origin mod；用 user 事件更贴近真实）
    themeCurrent = { ...LOCAL_THEME_2, wordColors: [] };
    themeOverride = { modId: null, writable: true };
    const applyBeforeUserTheme = theme.applyCalls.length;
    emit('theme.overrideChanged', { override: { ...themeOverride }, origin: { kind: 'user', modId: null } });
    emit('theme.changed', { theme: theme.getCurrent() });
    await until(() => lastState().theme && lastState().theme.name === '本机主题二', 3000, '本机选主题后 state 推真实主题');
    await wait(400);
    assert.strictEqual(theme.applyCalls.length, applyBeforeUserTheme, '本机用户选主题后不应再被覆盖抢回');
    console.log('ok  被控端本机选主题结束覆盖、不抢回，state 反映真实主题');

    // 本机样式变化：视觉事件 → 推 state（style 字段/能力）。
    viz.current.mode = 'm1';
    viz.current.background = 'b1';
    viz.current.intensity = 'calm';
    emit('visualizer.modeChanged', { mode: 'm1', origin: { kind: 'user', modId: null } });
    emit('visualizer.backgroundChanged', { background: 'b1', origin: { kind: 'user', modId: null } });
    emit('visualizer.animationIntensityChanged', { intensity: 'calm', origin: { kind: 'user', modId: null } });
    await until(() => lastState().styles && lastState().styles.mode === 'm1' && lastState().styles.background === 'b1' && lastState().styles.intensity === 'calm', 3000, '本机样式变化推 state');
    console.log('ok  被控端本机样式变化推 state（供 styleRev 广播）');

    // 清理：停用模组 → 释放主题覆盖/歌词覆盖，停掉定时器。
    stopClient?.();
    await wait(100);
    assert.strictEqual(themeOverride.modId, null, '停用后释放主题覆盖');
    console.log('ok  停用清理：释放主题覆盖');
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
