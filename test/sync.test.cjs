'use strict';

// test/sync.test.cjs
// 同步纯逻辑无头测试（不启 Electron / 不联网）：
//   - styleSync：合并/防抖、限流重试、20 次/分钟窗口、未知模式/参数忽略、无变化不写、旧式 setTuning、reset、
//     快照捕获/恢复、远端样式 → 本机 patch（本机没有的模式/背景跳过并提示）；
//   - themeSync：flat→DualThemeInput 归一化、apply/release、覆盖被抢占后重试、限流/自定义主题偏好重试；
//   - lyricsMatch：LRC 解析（多时间戳/翻译/元数据/纯文本兜底）、选歌相似度、omni 优先 + LRCLIB 兜底 + 缓存 + 失败降级；
//   - qrImage：纯像素解码；discovery 包形状；pairLink 解析。
// 跑法：node test/sync.test.cjs

const assert = require('assert');
const jsQR = require('./jsQR.js');
const { qrSvg } = require('../lib/qrSvg.cjs');

const { createStyleWriter, captureStyle, snapshotToPatch, buildRemoteStylePatch, localStylePatch, STYLE_MODES } = require('../lib/styleSync.mjs');
const { flatThemeToInput, flatThemeFromCurrent, createThemeController, toHexColor } = require('../lib/themeSync.mjs');
const { parseLrc, parsePlainLyrics, pickBestSong, createLyricsMatcher, linesFromFolium, normalizeOmniLyrics } = require('../lib/lyricsMatch.mjs');
const { decodeImageData, loadJsQR } = require('../lib/qrImage.mjs');
const { buildProbe, readProbe, readHost, probeTargets } = require('../lib/discovery.cjs');
const { buildLinkUrl, parsePairLink } = require('../lib/pairLink.cjs');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, timeoutMs = 3000, label = '') => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await check()) return true;
        await wait(15);
    }
    throw new Error('until 超时：' + label);
};
const log = { info: () => {}, warn: () => {}, error: () => {} };

const makeVisualizer = ({ rateLimitFirstMode = false } = {}) => {
    const state = {
        mode: 'm1',
        background: 'b1',
        intensity: 'normal',
        tuning: { speed: 1, on: true, style: 'a' },
        modes: [
            { id: 'm1', tuning: { speed: { type: 'number', min: 0.5, max: 2, step: 0.1, defaultValue: 1 }, on: { type: 'boolean', defaultValue: true }, style: { type: 'choice', options: ['a', 'b'], defaultValue: 'a' } } },
            { id: 'm2', tuning: { level: { type: 'number', min: 0, max: 3, step: 1, defaultValue: 1 } } },
        ],
        backgrounds: [{ id: 'b1' }, { id: 'b2' }],
    };
    const calls = [];
    let modeAttempts = 0;
    const api = {
        getMode: () => state.mode,
        listModes: () => state.modes,
        setMode: (id) => {
            calls.push(['mode', id, Date.now()]);
            modeAttempts += 1;
            if (rateLimitFirstMode && modeAttempts === 1) return { ok: false, reason: 'rate-limited' };
            if (!state.modes.some(item => item.id === id)) throw new TypeError('invalid-arguments: bad mode');
            state.mode = id;
            return { ok: true, mode: id };
        },
        getBackground: () => state.background,
        listBackgrounds: () => state.backgrounds,
        setBackground: (id) => {
            calls.push(['background', id, Date.now()]);
            if (!state.backgrounds.some(item => item.id === id)) throw new TypeError('invalid-arguments: bad background');
            state.background = id;
            return { ok: true, background: id };
        },
        getAnimationIntensity: () => state.intensity,
        setAnimationIntensity: (value) => {
            calls.push(['intensity', value, Date.now()]);
            if (!STYLE_MODES.includes(value)) throw new TypeError('invalid-arguments: bad intensity');
            state.intensity = value;
            return { ok: true, intensity: value };
        },
        getTuning: (mode) => ({ ...(mode === 'm1' ? state.tuning : (state.tuning2 || {})) }),
        setTuning: (mode, patch) => {
            calls.push(['tuning', mode, patch, Date.now()]);
            const target = mode === 'm1' ? state.tuning : (state.tuning2 = state.tuning2 || {});
            Object.keys(patch).forEach((key) => { target[key] = patch[key]; });
            return { ok: true, tuning: { ...target }, ignored: [] };
        },
    };
    return { state, calls, api };
};

const testStyle = async () => {
    // 1) 合并/防抖：连续两次 applyPatch，只落最新值。
    {
        const viz = makeVisualizer();
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 20, maxPerWindow: 20, windowMs: 300, retryMs: 30 });
        writer.applyPatch({ mode: 'm2' });
        writer.applyPatch({ mode: 'm1' });
        await writer.whenIdle();
        const modeCalls = viz.calls.filter(call => call[0] === 'mode');
        assert.ok(modeCalls.every(call => call[1] === 'm1'), '防抖合并：只写最新模式');
        assert.strictEqual(viz.state.mode, 'm1');
        writer.dispose();
        console.log('ok  styleSync 合并/防抖（只写最新值）');
    }

    // 2) 模式 + 参数：先切模式，再写目标模式参数；未知键/类型不符忽略；未知字段不整块失败。
    {
        const viz = makeVisualizer();
        const unsupported = [];
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 20, maxPerWindow: 20, windowMs: 300, retryMs: 30, onUnsupported: info => unsupported.push(info) });
        writer.applyPatch({ mode: 'm2', background: 'b2', intensity: 'chaotic', tuning: { level: 2.7, notAKey: 1 } });
        await writer.whenIdle();
        assert.strictEqual(viz.state.mode, 'm2');
        assert.strictEqual(viz.state.background, 'b2');
        assert.strictEqual(viz.state.intensity, 'chaotic');
        assert.strictEqual(viz.state.tuning2.level, 2.7, '目标模式参数写入');
        const tuningCall = viz.calls.find(call => call[0] === 'tuning');
        assert.deepStrictEqual(Object.keys(tuningCall[2]), ['level'], '未知参数键被忽略，不整块失败');
        assert.ok(tuningCall[2].level === 2.7);
        writer.dispose();
        console.log('ok  styleSync 模式+背景+强度+参数合并；未知键忽略');
    }

    // 3) 参数类型校验：非法 number/choice/boolean 被忽略并通知。
    {
        const viz = makeVisualizer();
        const unsupported = [];
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 15, maxPerWindow: 20, windowMs: 300, retryMs: 25, onUnsupported: info => unsupported.push(info) });
        writer.applyPatch({ tuning: { speed: 'fast', on: false, style: 'b' } });
        await writer.whenIdle();
        assert.strictEqual(viz.state.tuning.speed, 1, '非法 number 不写');
        assert.strictEqual(viz.state.tuning.on, false, '合法 boolean 写入');
        assert.strictEqual(viz.state.tuning.style, 'b', '合法 choice 写入');
        assert.ok(unsupported.some(info => info.kind === 'tuning' && info.key === 'speed'), '非法参数触发 onUnsupported');
        writer.dispose();
        console.log('ok  styleSync 参数类型校验：非法值忽略并提示，合法值照写');
    }

    // 4) 未知模式/背景：忽略并通知，不抛异常。
    {
        const viz = makeVisualizer();
        const unsupported = [];
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 15, maxPerWindow: 20, windowMs: 300, retryMs: 25, onUnsupported: info => unsupported.push(info) });
        writer.applyPatch({ mode: 'ghost-mode', background: 'ghost-bg', intensity: 'calm' });
        await writer.whenIdle();
        assert.strictEqual(viz.state.mode, 'm1', '未知模式不写');
        assert.strictEqual(viz.state.background, 'b1', '未知背景不写');
        assert.strictEqual(viz.state.intensity, 'calm', '其余合法字段照常应用');
        assert.ok(unsupported.some(info => info.kind === 'mode' && info.id === 'ghost-mode'));
        assert.ok(unsupported.some(info => info.kind === 'background' && info.id === 'ghost-bg'));
        assert.strictEqual(writer.hasPending(), false);
        writer.dispose();
        console.log('ok  styleSync 未知模式/背景忽略并提示，不整块失败');
    }

    // 5) 限流（rate-limited）不丢期望：按间隔重试直到成功。
    {
        const viz = makeVisualizer({ rateLimitFirstMode: true });
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 40, maxPerWindow: 20, windowMs: 500, retryMs: 30 });
        writer.applyPatch({ mode: 'm2' });
        await writer.whenIdle();
        const modeCalls = viz.calls.filter(call => call[0] === 'mode');
        assert.strictEqual(modeCalls.length, 2, '首次 rate-limited 后应重试一次');
        assert.strictEqual(viz.state.mode, 'm2');
        assert.ok(modeCalls[1][2] - modeCalls[0][2] >= 30, '重试应留出限流间隔（实际 ' + (modeCalls[1][2] - modeCalls[0][2]) + 'ms）');
        writer.dispose();
        console.log('ok  styleSync 限流被拒后保留期望并重试');
    }

    // 6) 20 次/分钟窗口：超过上限后等窗口滑出。
    {
        const viz = makeVisualizer();
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 10, maxPerWindow: 2, windowMs: 320, retryMs: 25 });
        const started = Date.now();
        writer.applyPatch({ background: 'b2' });
        await writer.whenIdle();
        writer.applyPatch({ background: 'b1' });
        await writer.whenIdle();
        writer.applyPatch({ background: 'b2' });
        await writer.whenIdle();
        const bgCalls = viz.calls.filter(call => call[0] === 'background');
        assert.strictEqual(bgCalls.length, 3);
        assert.ok(Date.now() - started >= 280, '第 3 次应等窗口（实际 ' + (Date.now() - started) + 'ms）');
        assert.strictEqual(viz.state.background, 'b2');
        writer.dispose();
        console.log('ok  styleSync 写入窗口上限：超出后等待窗口再写');
    }

    // 7) 无变化不写；reset 回默认值 + 强度 normal；旧式 applyTuning 可改非当前模式。
    {
        const viz = makeVisualizer();
        const writer = createStyleWriter({ folium: { visualizer: viz.api }, log, minIntervalMs: 10, maxPerWindow: 20, windowMs: 300, retryMs: 25 });
        writer.applyPatch({ mode: 'm1', background: 'b1', intensity: 'normal' });
        await writer.whenIdle();
        assert.strictEqual(viz.calls.length, 0, '与当前一致时不写');
        writer.applyPatch({ tuning: { speed: 1.8 }, intensity: 'chaotic' });
        await writer.whenIdle();
        assert.strictEqual(viz.state.tuning.speed, 1.8);
        assert.strictEqual(viz.state.intensity, 'chaotic');
        writer.reset();
        await writer.whenIdle();
        assert.strictEqual(viz.state.tuning.speed, 1, 'reset 回默认参数');
        assert.strictEqual(viz.state.tuning.on, true);
        assert.strictEqual(viz.state.tuning.style, 'a');
        assert.strictEqual(viz.state.intensity, 'normal', 'reset 强度回 normal');
        writer.applyTuning('m2', { level: 2 });
        await writer.whenIdle();
        assert.strictEqual(viz.state.mode, 'm1', '旧式 setTuning 不切模式');
        assert.strictEqual(viz.state.tuning2.level, 2, '旧式 setTuning 写指定模式参数');
        writer.dispose();
        console.log('ok  styleSync 无变化不写 / reset 默认 / 旧式 setTuning 非当前模式');
    }

    // 8) 快照捕获/恢复 + 远端样式 → 本机 patch。
    {
        const viz = makeVisualizer();
        viz.state.mode = 'm2';
        viz.state.background = 'b2';
        viz.state.intensity = 'calm';
        const snapshot = captureStyle({ visualizer: viz.api });
        assert.strictEqual(snapshot.mode, 'm2');
        assert.strictEqual(snapshot.background, 'b2');
        assert.strictEqual(snapshot.intensity, 'calm');
        const patch = snapshotToPatch(snapshot);
        assert.strictEqual(patch.mode, 'm2');
        const local = localStylePatch({ visualizer: viz.api });
        assert.strictEqual(local.mode, 'm2');
        const remote = { mode: 'mod:other:ghost', background: 'monet', intensity: 'chaotic', tuningValues: { speed: 1.5, other: 2 } };
        const built = buildRemoteStylePatch(remote, { localModeIds: ['m1', 'm2'], localBackgroundIds: ['b1', 'b2'], currentMode: 'm1' });
        assert.strictEqual(built.patch.mode, undefined, '本机没有的远端模式跳过');
        assert.strictEqual(built.patch.background, undefined, '本机没有的远端背景跳过');
        assert.strictEqual(built.patch.intensity, 'chaotic', '强度仍应用');
        assert.strictEqual(built.patch.tuning, undefined, '模式不存在时参数不套到别的模式');
        assert.ok(built.unsupported.some(item => item.kind === 'mode' && item.id === 'mod:other:ghost'));
        assert.ok(built.unsupported.some(item => item.kind === 'background' && item.id === 'monet'));
        const built2 = buildRemoteStylePatch({ mode: 'm2', background: 'b2', intensity: 'calm', tuningValues: { level: 2 } }, { localModeIds: ['m1', 'm2'], localBackgroundIds: ['b1', 'b2'], currentMode: 'm1' });
        assert.deepStrictEqual(built2.patch, { mode: 'm2', background: 'b2', intensity: 'calm', tuning: { level: 2 } });
        assert.deepStrictEqual(built2.unsupported, []);
        console.log('ok  styleSync 快照捕获/恢复 + 远端样式 patch（不支持项跳过并提示）');
    }
};

const testTheme = async () => {
    // flat → DualThemeInput 归一化。
    assert.strictEqual(toHexColor('#ABC'), '#aabbcc');
    assert.strictEqual(toHexColor('rgb(255, 136, 0)'), '#ff8800');
    assert.strictEqual(toHexColor('rgba(10, 20, 30, 0)'), '');
    assert.strictEqual(toHexColor('not-a-color'), '');
    const input = flatThemeToInput({
        name: '主题',
        accentColor: '#FF8800',
        primaryColor: 'rgb(255, 255, 255)',
        secondaryColor: 'bad',
        backgroundColor: '#101010',
        isDaylight: true,
        wordColors: [{ word: '爱', color: '#f00' }, { word: '爱', color: '#ff0000' }, { word: '', color: '#fff' }, { word: '坏', color: 'nope' }],
    });
    assert.strictEqual(input.name, '主题');
    assert.strictEqual(input.accentColor, '#ff8800');
    assert.strictEqual(input.primaryColor, '#ffffff');
    assert.strictEqual(input.secondaryColor, undefined, '非法颜色省略（由宿主用默认）');
    assert.strictEqual(input.backgroundColor, '#101010');
    assert.strictEqual(input.isDaylight, undefined, 'isDaylight 不进 apply 输入');
    assert.deepStrictEqual(input.wordColors, [{ word: '爱', color: '#ff0000' }], 'wordColors 规整/去重/过滤');
    const current = flatThemeFromCurrent({ theme: { getCurrent: () => ({ name: '当前', accentColor: '#123456', primaryColor: '#fff', secondaryColor: '#000', backgroundColor: '#eee', isDaylight: false, wordColors: [{ word: '光', color: '#ff0' }] }) } });
    assert.strictEqual(current.name, '当前');
    assert.deepStrictEqual(current.wordColors, [{ word: '光', color: '#ff0' }]);
    assert.strictEqual(flatThemeFromCurrent({ theme: {} }), null);
    console.log('ok  themeSync flat → DualThemeInput / 当前主题读取 / 颜色规整');

    // 控制器：apply 同配色两侧；用户抢占后重新跟随；release。
    {
        let override = { modId: null, writable: true };
        const calls = [];
        let attempts = 0;
        let failReason = '';
        const fake = {
            modId: 'folia-link',
            theme: {
                getOverride: () => ({ ...override }),
                apply: (input) => {
                    attempts += 1;
                    calls.push({ input, at: Date.now() });
                    if (failReason) {
                        const reason = failReason;
                        failReason = '';
                        return { ok: false, reason };
                    }
                    override = { modId: 'folia-link', writable: true };
                    return { ok: true, override: { ...override } };
                },
                release: () => {
                    const wasOurs = override.modId === 'folia-link';
                    override = { modId: null, writable: true };
                    calls.push({ release: true });
                    return wasOurs;
                },
            },
        };
        const controller = createThemeController({ folium: fake, log, minIntervalMs: 35, retryMs: 25, customPreferredRetryMs: 30 });
        const flat = { name: '远端主题', accentColor: '#ff8800', primaryColor: '#ffffff', secondaryColor: '#cccccc', backgroundColor: '#101010', isDaylight: false, wordColors: [] };
        controller.apply(flat);
        await controller.whenIdle();
        assert.strictEqual(calls.filter(call => call.input).length, 1, '首次 apply');
        assert.deepStrictEqual(calls[0].input.light, calls[0].input.dark, 'flat 同一套配色填 light/dark');
        assert.strictEqual(calls[0].input.light.accentColor, '#ff8800');
        assert.strictEqual(controller.isApplied(), true);
        // 用户抢占：override 变别的 mod；同内容再次 apply（模拟 poll 发现被抢）→ 重新覆盖，且受 1/s 限流。
        override = { modId: 'other-mod', writable: true };
        const before = calls.length;
        await wait(45);
        controller.apply(flat);
        await controller.whenIdle();
        assert.ok(calls.length > before, '被抢占后应重新 apply');
        assert.strictEqual(controller.isApplied(), true);
        // rate-limited：保留期望并重试。
        override = { modId: null, writable: true };
        failReason = 'rate-limited';
        const flat2 = { ...flat, name: '第二主题', accentColor: '#00ff00' };
        const beforeRetry = calls.length;
        await wait(45);
        controller.apply(flat2);
        await controller.whenIdle();
        assert.ok(calls.length >= beforeRetry + 2, 'rate-limited 应重试');
        assert.strictEqual(controller.getLastReason(), '');
        // custom-preferred：等待后重试成功。
        override = { modId: null, writable: true };
        failReason = 'custom-preferred';
        const flat3 = { ...flat, name: '第三主题', accentColor: '#0000ff' };
        controller.apply(flat3);
        await controller.whenIdle();
        assert.strictEqual(controller.getLastReason(), '');
        assert.strictEqual(controller.isApplied(), true);
        // release 清期望并调 release。
        const released = controller.release();
        assert.strictEqual(released, true);
        assert.strictEqual(controller.hasDesired(), false);
        assert.ok(calls.some(call => call.release === true));
        controller.dispose();
        console.log('ok  themeSync apply/release、被抢占重覆盖、rate-limited/custom-preferred 重试');
    }
};

const testLyrics = async () => {
    // LRC 解析：元数据忽略、多时间戳展开、同时间戳第二行作翻译、结束时间=下一行开始。
    const lrc = [
        '[ti:测试歌]',
        '[ar:测试歌手]',
        '[00:00.00]第一行',
        '[00:02.50][00:10.00]副歌',
        '[00:02.50]副歌翻译',
        '[00:05.123]第三行',
        '<00:06.00>忽略内嵌',
        '没有时间戳的行',
    ].join('\n');
    const parsed = parseLrc(lrc);
    assert.strictEqual(parsed.length, 4, '多时间戳展开 + 合并翻译');
    assert.strictEqual(parsed[0].t, '第一行');
    assert.strictEqual(parsed[0].s, 0);
    assert.strictEqual(parsed[0].e, 2.5);
    assert.strictEqual(parsed[1].t, '副歌');
    assert.strictEqual(parsed[1].tr, '副歌翻译');
    assert.strictEqual(parsed[1].s, 2.5);
    assert.strictEqual(parsed[2].t, '第三行');
    assert.strictEqual(parsed[2].s, 5.123);
    assert.strictEqual(parsed[3].t, '副歌');
    assert.strictEqual(parsed[3].s, 10);
    assert.ok(parsed[3].e > parsed[3].s);
    assert.deepStrictEqual(parseLrc(''), []);
    assert.deepStrictEqual(parseLrc('没有时间戳'), []);
    const plain = parsePlainLyrics('第一句\n第二句\n第三句', 30);
    assert.strictEqual(plain.length, 3);
    assert.strictEqual(plain[1].s, 10);
    assert.strictEqual(plain[2].e, 30);
    assert.deepStrictEqual(parsePlainLyrics('只有一句', 10), []);
    assert.deepStrictEqual(parsePlainLyrics('一\n二', 0), [], '没有时长不做纯文本兜底');
    console.log('ok  lyricsMatch LRC/纯文本解析');

    // 选歌：标题/歌手相似度；不相关结果不匹配。
    const track = { title: '夜曲 (Live)', artist: '周杰伦' };
    const best = pickBestSong([
        { title: '完全无关', artist: '别人' },
        { title: '夜曲', artist: '周杰伦', source: 'netease', ref: 'a' },
        { title: '夜曲', artist: '翻唱歌手', source: 'qq', ref: 'b' },
    ], track);
    assert.strictEqual(best.ref, 'a', '同名时优先歌手匹配');
    assert.strictEqual(pickBestSong([{ title: '完全无关', artist: '别人' }], track), null, '不相关结果宁可不匹配');
    assert.strictEqual(normalizeOmniLyrics({ lines: [{ fullText: 'x', startTime: 0, endTime: 1 }] }, track), null, '行数太少视为无歌词');
    console.log('ok  lyricsMatch 选歌相似度');

    // 匹配器：omni 优先；缓存；omni 失败/无结果 → LRCLIB 兜底；全失败返回 null 不抛；fetchText:false 关闭兜底。
    {
        const omniCalls = { search: 0, lyrics: 0 };
        let omniMode = 'ok';
        const omni = {
            searchSongs: async () => {
                omniCalls.search += 1;
                if (omniMode === 'throw') throw new Error('omni down');
                if (omniMode === 'none') return { items: [] };
                return { items: [{ id: 's1', source: 'netease', ref: 'r1', title: '测试歌', artist: '测试歌手' }] };
            },
            getLyrics: async () => {
                omniCalls.lyrics += 1;
                if (omniMode === 'throw-lyrics') throw new Error('lyrics failed');
                return { lines: [{ fullText: 'omni 一', startTime: 0, endTime: 2, words: [] }, { fullText: 'omni 二', startTime: 2, endTime: 4, words: [] }] };
            },
        };
        const fetched = [];
        const lrclibBody = JSON.stringify([{ trackName: '测试歌', artistName: '测试歌手', duration: 200, syncedLyrics: '[00:00.00]公共一\n[00:02.00]公共二', plainLyrics: '公共一\n公共二' }]);
        const fetchText = async (url) => {
            fetched.push(url);
            return lrclibBody;
        };
        const trackA = { key: 'k1', title: '测试歌', artist: '测试歌手', duration: 200 };
        const matcher = createLyricsMatcher({ folium: {}, log, omni, fetchText, timeoutMs: 1500 });
        const first = await matcher.match(trackA);
        assert.strictEqual(first.source, 'omni:netease', '优先使用 omni');
        assert.strictEqual(first.lines.length, 2);
        assert.strictEqual(first.lines[0].t, 'omni 一');
        assert.strictEqual(first.key, 'k1');
        assert.strictEqual(omniCalls.search, 1);
        assert.strictEqual(fetched.length, 0, 'omni 成功时不请求公共源');
        const second = await matcher.match(trackA);
        assert.strictEqual(omniCalls.search, 1, '命中缓存不重复请求');
        assert.strictEqual(second.source, 'omni:netease');
        // omni 抛错 → 公共源兜底（只发歌名/歌手）。
        omniMode = 'throw';
        const trackB = { key: 'k2', title: '测试歌', artist: '测试歌手', duration: 200 };
        const fallback = await matcher.match(trackB);
        assert.strictEqual(fallback.source, 'lrclib');
        assert.strictEqual(fallback.lines.length, 2);
        assert.strictEqual(fallback.lines[1].t, '公共二');
        assert.ok(fetched.length === 1 && fetched[0].includes('lrclib.net/api/search') && fetched[0].includes('track_name=') && fetched[0].includes('artist_name='), '公共源请求只带歌名/歌手');
        assert.ok(!fetched[0].includes('token') && !fetched[0].includes('device'));
        // omni 无结果 → 公共源。
        omniMode = 'none';
        const trackC = { key: 'k3', title: '测试歌', artist: '测试歌手', duration: 200 };
        const fallback2 = await matcher.match(trackC);
        assert.strictEqual(fallback2.source, 'lrclib');
        // 两边都失败 → null，不抛。
        omniMode = 'none';
        const failing = createLyricsMatcher({ folium: {}, log, omni, fetchText: async () => { throw new Error('network'); }, timeoutMs: 1000 });
        assert.strictEqual(await failing.match({ key: 'k4', title: '查无此歌', artist: '无人', duration: 60 }), null);
        // 关闭公共源兜底：omni 失败直接 null。
        omniMode = 'throw';
        const noFallback = createLyricsMatcher({ folium: {}, log, omni, fetchText: false, timeoutMs: 1000 });
        assert.strictEqual(await noFallback.match({ key: 'k5', title: '测试歌', artist: '测试歌手' }), null);
        // 纯文本兜底（没有 syncedLyrics 时按时长均分）。
        const plainMatcher = createLyricsMatcher({ folium: {}, log, omni: null, fetchText: async () => JSON.stringify([{ trackName: '纯文本歌', artistName: '歌手', duration: 12, plainLyrics: '甲\n乙\n丙' }]), timeoutMs: 1000 });
        const plainResult = await plainMatcher.match({ key: 'k6', title: '纯文本歌', artist: '歌手', duration: 12 });
        assert.strictEqual(plainResult.source, 'lrclib:plain');
        assert.strictEqual(plainResult.lines.length, 3);
        // 不阻塞：慢请求超时后返回 null（走超时）。
        const slow = createLyricsMatcher({ folium: {}, log, omni: { searchSongs: () => new Promise(() => {}), getLyrics: async () => null }, fetchText: false, timeoutMs: 120 });
        const slowStart = Date.now();
        assert.strictEqual(await slow.match({ key: 'k7', title: '慢歌', artist: '慢' }), null);
        assert.ok(Date.now() - slowStart < 1500, '超时后应尽快返回');
        console.log('ok  lyricsMatch 匹配器：omni 优先/缓存/公共源兜底/超时/失败降级');
    }

    // 本机 Folia 歌词 → wire。
    const folium = { lyrics: { getLines: () => [{ fullText: '一', startTime: 0, endTime: 1, translation: 'one', words: [{ text: '一', startTime: 0, endTime: 0.5 }] }, { fullText: '二', startTime: 1, endTime: 2 }] } };
    const wire = linesFromFolium(folium);
    assert.strictEqual(wire.length, 2);
    assert.strictEqual(wire[0].tr, 'one');
    assert.strictEqual(wire[0].w[0].t, '一');
    console.log('ok  lyricsMatch 本机歌词转 wire');
};

const testQrAndDiscovery = async () => {
    // 纯像素解码（jsQR 真解码）。
    const link = buildLinkUrl({ host: '192.168.1.9', port: 45871, code: '123456', name: '主机', deviceId: 'dev-1' });
    const svg = qrSvg(link);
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
            const value = dark.has(Math.floor(x / scale) + ',' + Math.floor(y / scale)) ? 0 : 255;
            const index = (y * size + x) * 4;
            data[index] = value;
            data[index + 1] = value;
            data[index + 2] = value;
            data[index + 3] = 255;
        }
    }
    assert.strictEqual(decodeImageData(data, size, size, jsQR), link, '像素数组应能解出二维码链接');
    assert.strictEqual(decodeImageData(data, size, size, null), '', '没有 jsQR 时返回空');
    assert.strictEqual(decodeImageData(new Uint8ClampedArray(16), 2, 2, jsQR), '', '无二维码图像返回空');
    // 测试 mock：globalThis.jsQR 已注入时 loadJsQR 直接用。
    globalThis.jsQR = jsQR;
    assert.strictEqual(await loadJsQR(), jsQR);
    delete globalThis.jsQR;
    console.log('ok  qrImage 纯像素解码（jsQR）与 mock 注入');

    // 发现包 / 链接解析基础。
    assert.strictEqual(readProbe(Buffer.from(JSON.stringify(buildProbe('c1')))).clientId, 'c1');
    assert.strictEqual(readHost(Buffer.from(JSON.stringify({ folia: 'sync', v: 2, op: 'host', proto: 2, id: 'h', name: 'n', platform: 'win32', port: 45871 }))).id, 'h');
    assert.ok(probeTargets().includes('255.255.255.255') && probeTargets().includes('127.0.0.1'));
    assert.strictEqual(parsePairLink(link).link.host, '192.168.1.9');
    assert.strictEqual(parsePairLink('https://dl.folia-ce.cn/#v=2&h=192.168.1.9&p=45871&c=123456&n=x&d=y&r=host').link.deviceId, 'y');
    assert.strictEqual(parsePairLink('https://example.com/#h=192.168.1.9&p=1&c=1').ok, true, '只认私网 h，域名本身不限制（下载页域名/旧链接都行）');
    assert.strictEqual(parsePairLink('https://dl.folia-ce.cn/#h=10.0.0.2&p=45872&c=123456').link.version, 1);
    console.log('ok  discovery 包编解码 / pairLink 解析');
};

const main = async () => {
    await testStyle();
    await testTheme();
    await testLyrics();
    await testQrAndDiscovery();
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
