// client.mjs
// 渲染进程这一半：按角色（被控端 host / 控制端 control）工作。
//   host   ：读 Folia 播放/队列/歌词/主题/样式推给主进程服务端，轮询并执行控制命令
//            （含 setTheme → folium.theme.apply、setLyrics → lyrics.transform 覆盖 + refresh、applyStyle → visualizer 限流合并写入）；
//   control：轮询主进程控制端状态；接受歌词/主题/样式时用 Folia API 落地（样式快照/恢复/回写/防回环、主题 apply/release、
//            歌词只显示在右下角面板；不接受歌词时本机联网匹配）；发远程控制命令；显式回写本机歌词/主题。
// 远程曲目/歌词/队列只显示在右下角页签，不替换 Folia 本机播放；设置页与播放器页签共用面板外壳，按角色重建。
// 不依赖 Electron；测试用 fake folium / fake rpc 直接跑。

import { mountLinkPanel } from './lib/panels.mjs';
import { createStyleWriter, captureStyle, snapshotToPatch, buildRemoteStylePatch, localStylePatch, STYLE_MODES } from './lib/styleSync.mjs';
import { flatThemeFromCurrent, flatThemeToInput, createThemeController, stableStringify } from './lib/themeSync.mjs';
import { createLyricsMatcher, linesFromFolium } from './lib/lyricsMatch.mjs';
import { decodeQrBlob, decodeQrUrl } from './lib/qrImage.mjs';

const PUSH_MS = 750;
const POLL_MS = 300;
const QUEUE_CHECK_MS = 2000;
const STATUS_POLL_MS = 700;
const CONTROL_POLL_MS = 650;
const PAIR_RENEW_MS = 2000;
const LYRICS_WAIT_MS = Number(globalThis.__FOLIA_LINK_LYRICS_WAIT_MS__) > 0 ? Number(globalThis.__FOLIA_LINK_LYRICS_WAIT_MS__) : 6000;
const QUEUE_PAGE = 500;
const QUEUE_MAX = 1000;
const LYRICS_MAX_LINES = 2000;
const SNAPSHOT_KEY = 'folia-link:styleSnapshot:v1';
const MOD_ID_FALLBACK = 'folia-link';

const clamp01 = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
};

const seconds = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const unrefTimer = (timer) => {
    try {
        timer?.unref?.();
    } catch {
        /* browser timer id has no unref */
    }
    return timer;
};

/** 给 RPC 调用加超时：设置保存不能无限等（超时按失败回滚）。 */
const withTimeout = (promise, ms, label = 'timeout') => new Promise((resolve, reject) => {
    let done = false;
    const timer = unrefTimer(setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(label));
    }, Math.max(1, ms)));
    Promise.resolve(promise).then((value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
    }, (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
    });
});

const wordList = (line) => {
    const words = Array.isArray(line?.words) ? line.words : [];
    if (words.length === 0) {
        return [{ t: String(line?.fullText ?? ''), s: seconds(line?.startTime), e: seconds(line?.endTime) }];
    }
    return words.map(word => ({
        t: String(word?.text ?? ''),
        s: seconds(word?.startTime),
        e: seconds(word?.endTime),
    }));
};

/**
 * 曲目 key：状态与歌词必须同一算法（两端的 trackKey 都来自同一个函数），否则会把同一首歌判成两首。
 * song.ref / song.id 可能是空字符串，空串不能当 key；退回「标题|歌手」。
 */
const trackKeyOf = (song) => {
    if (!song || typeof song !== 'object') return '';
    const raw = String(song?.ref ?? song?.id ?? '').trim();
    if (raw) return raw;
    const title = String(song?.title ?? '').trim();
    const artist = String(song?.artist ?? '').trim();
    return title || artist ? title + '|' + artist : '';
};

const trackKeyOfState = (track) => {
    if (!track || typeof track !== 'object') return '';
    const key = String(track.key ?? '').trim();
    if (key) return key;
    return trackKeyOf(track);
};

const LYRICS_WAIT_DEFAULT = 6;

/** 读本机可选的歌词样式/背景目录 + 当前值（给被控端 state.styles）。 */
const buildStyles = (folium) => {
    const visualizer = folium.visualizer;
    const toItems = (list, withTuning = false) => (Array.isArray(list) ? list : [])
        .map((item) => {
            const tuningCount = withTuning && item?.tuning && typeof item.tuning === 'object' ? Object.keys(item.tuning).length : 0;
            return {
                id: String(item?.id ?? ''),
                label: String(item?.label ?? item?.id ?? ''),
                kind: item?.kind === 'mod' ? 'mod' : 'builtin',
                ...(withTuning ? { tunable: tuningCount > 0, tuningCount } : {}),
            };
        })
        .filter(item => item.id);
    const styles = { mode: '', modes: [], background: '', backgrounds: [], intensity: 'normal', tuningValues: {} };
    try {
        if (visualizer?.getMode) styles.mode = String(visualizer.getMode() ?? '');
        if (visualizer?.listModes) styles.modes = toItems(visualizer.listModes(), true);
    } catch (error) {
        folium.log?.warn?.('[Link] 读歌词样式失败', error);
    }
    try {
        if (visualizer?.getTuning && styles.mode) styles.tuningValues = visualizer.getTuning(styles.mode) || {};
    } catch (error) {
        folium.log?.warn?.('[Link] 读样式参数失败', error);
    }
    try {
        if (visualizer?.getBackground) styles.background = String(visualizer.getBackground() ?? '');
        if (visualizer?.listBackgrounds) styles.backgrounds = toItems(visualizer.listBackgrounds());
    } catch (error) {
        folium.log?.warn?.('[Link] 读背景样式失败', error);
    }
    try {
        if (visualizer?.getAnimationIntensity) styles.intensity = String(visualizer.getAnimationIntensity() ?? 'normal');
    } catch (error) {
        folium.log?.warn?.('[Link] 读动画强度失败', error);
    }
    return styles;
};

/** 电脑上正在显示的歌词（整份），给被控端服务端 /api/lyrics 用。 */
const buildLyrics = (folium) => {
    let lines = [];
    try {
        lines = folium.lyrics.getLines() || [];
    } catch (error) {
        folium.log.warn('[Link] 读歌词失败', error);
        return null;
    }
    if (lines.length < 2) return null;
    const mapped = lines.slice(0, LYRICS_MAX_LINES).map(line => ({
        s: seconds(line.startTime),
        e: seconds(line.endTime),
        t: String(line.fullText ?? ''),
        tr: line.translation ? String(line.translation) : '',
        ro: line.romanization ? String(line.romanization) : '',
        w: (Array.isArray(line.words) ? line.words : []).slice(0, 400).map(word => ({
            t: String(word?.text ?? ''),
            s: seconds(word?.startTime),
            e: seconds(word?.endTime),
        })),
    }));
    let song = null;
    try {
        song = folium.playback.getState()?.song ?? null;
    } catch {
        song = null;
    }
    return {
        key: trackKeyOf(song),
        title: String(song?.title ?? ''),
        artist: String(song?.artist ?? ''),
        source: '',
        lines: mapped,
    };
};

/** 读完整队列（按 version 翻页；队列在读的过程中变了就放弃，下一轮重来）。 */
const readFullQueue = (folium) => {
    const page = folium.playback.getQueue({ offset: 0, limit: QUEUE_PAGE });
    const version = String(page?.version ?? '');
    const total = Number(page?.length ?? 0);
    const items = [...(page?.items ?? [])];
    const target = Math.min(total, QUEUE_MAX);
    while (items.length < target) {
        const next = folium.playback.getQueue({ offset: items.length, limit: QUEUE_PAGE });
        if (String(next?.version ?? '') !== version) return null;
        const batch = next?.items ?? [];
        if (batch.length === 0) break;
        items.push(...batch);
    }
    return {
        version,
        kind: page?.kind ?? 'queue',
        currentIndex: Number(page?.currentIndex ?? -1),
        items: items.slice(0, QUEUE_MAX).map((item) => {
            const song = item?.song || {};
            return {
                i: Number(item?.index ?? 0),
                t: String(song.title ?? ''),
                a: String(song.artist ?? ''),
                k: trackKeyOf(song),
            };
        }),
    };
};

/** 把控制端发来的 wire 歌词（秒 + s/e/t/tr/ro/w）转成 lyrics.transform 可赋值的 FoliumLine 数组。 */
const toFoliumLines = (wireLines) => {
    const list = Array.isArray(wireLines) ? wireLines.slice(0, LYRICS_MAX_LINES) : [];
    return list.map((line) => {
        const startTime = seconds(line?.s);
        const endTime = seconds(line?.e);
        const words = Array.isArray(line?.w) && line.w.length > 0
            ? line.w.slice(0, 400).map(word => ({
                text: String(word?.t ?? ''),
                startTime: seconds(word?.s),
                endTime: seconds(word?.e),
            }))
            : [{ text: String(line?.t ?? ''), startTime, endTime }];
        const rawDuration = Math.max(0, endTime - startTime);
        return {
            fullText: String(line?.t ?? ''),
            startTime,
            endTime,
            ...(line?.tr ? { translation: String(line.tr) } : {}),
            ...(line?.ro ? { romanization: String(line.ro) } : {}),
            words,
            renderHints: {
                rawDuration,
                timingClass: rawDuration < 0.6 ? 'micro' : (rawDuration < 1.4 ? 'short' : 'normal'),
                renderEndTime: endTime + 0.35,
                lineTransitionMode: 'normal',
                wordRevealMode: 'normal',
            },
        };
    }).filter(line => line.fullText || line.translation);
};

const ERROR_FALLBACKS = {
    'needs-pair': '需要配对：输入 6 位配对码或选择二维码图片。',
    unreachable: '连不上被控端，检查 Wi-Fi、端口和防火墙。',
    self: '这是本机自己的二维码，已忽略。',
    'pairing-closed': '被控端已关闭新设备配对。',
    'pair-window-closed': '被控端未打开配对面板。',
    'pair-blocked': '配对暂停中，约 1 分钟后再试。',
    'code-mismatch': '配对码错误。',
    'code-expired': '配对码已过期，用新的 6 位码。',
    token: 'token 失效，请重新配对。',
    network: '连接被控端失败。',
    scan: '搜索设备失败。',
    'invalid-link': '二维码或链接格式不对。',
    'not-lan': '只支持局域网地址。',
    'pair-failed': '配对失败。',
    'no-peer': '先选择一台被控端设备。',
    'code-format': '输入 6 位配对码或二维码链接。',
    'connect-failed': '连接失败。',
    busy: '正在连接，稍候。',
    offline: '未连接被控端。',
    role: '当前不是控制端。',
    permission: '被控端未开放该操作。',
    unsupported: '被控端不支持该操作。',
    'qr-decode': '图片里没有识别到二维码。',
    'qr-unavailable': '当前环境无法读取图片，请用 6 位码或链接。',
    'qr-paste': '剪贴板里没有图片。按 Ctrl+V 粘贴二维码图片，或选择图片。',
    'pick-failed': '选择图片失败。',
    'image-fetch-failed': '读取图片失败。',
    timeout: '操作超时。',
    'style-failed': '被控端未同步样式修改。',
    'theme-failed': '被控端没有接受主题修改。',
    'lyrics-failed': '被控端没有接受歌词回写。',
    'theme-unavailable': '当前 Folia 不支持主题写入（需要 1.10+）。',
    'no-local-lyrics': '本机没有当前曲歌词。',
    'invalid-args': '参数格式不对。',
    'settings-failed': '设置未生效，已恢复。',
    unknown: '操作失败。',
};

const L = (zhCN, zhTW, en, ind, vi) => ({ 'zh-CN': zhCN, 'zh-TW': zhTW, en, in: ind, vi });

const EVERY_KEYS = [
    { key: 'allowTransport', label: L('允许播放控制', '允許播放控制', 'Allow transport control', 'Izinkan kontrol pemutaran', 'Cho phép điều khiển phát'), hint: L('播放/暂停/切歌/进度/循环/喜欢', '播放/暫停/切歌/進度/循環/喜歡', 'Play/pause, skip, seek, loop, like', 'Putar/jeda, lewati, seek, loop, suka', 'Phát/tạm dừng, chuyển bài, tua, lặp, thích') },
    { key: 'allowVolume', label: L('允许调节音量', '允許調節音量', 'Allow volume control', 'Izinkan kontrol volume', 'Cho phép điều khiển âm lượng'), hint: L('音量/静音', '音量/靜音', 'Volume and mute', 'Volume dan bisu', 'Âm lượng và tắt tiếng') },
    { key: 'allowQueue', label: L('允许队列操作', '允許佇列操作', 'Allow queue control', 'Izinkan kontrol antrean', 'Cho phép điều khiển hàng đợi'), hint: L('点播队列曲目/打乱', '點播佇列曲目/打亂', 'Play a queue item, shuffle', 'Putar item antrean, acak', 'Phát mục trong hàng đợi, xáo trộn') },
    { key: 'allowLyrics', label: L('允许歌词回写', '允許歌詞回寫', 'Allow lyrics write-back', 'Izinkan tulis balik lirik', 'Cho phép ghi lại lời'), hint: L('控制端可推送歌词覆盖当前曲；本机换歌词会清覆盖。', '控制端可推送歌詞覆蓋當前曲；本機換歌詞會清覆蓋。', 'Controllers may push lyrics over the current track; a local lyric change clears it.', 'Pengontrol dapat mendorong lirik ke trek saat ini; ganti lirik lokal menghapusnya.', 'Bên điều khiển có thể đẩy lời cho bài hiện tại; đổi lời cục bộ sẽ xóa.') },
    { key: 'allowTheme', label: L('允许主题回写', '允許主題回寫', 'Allow theme write-back', 'Izinkan tulis balik tema', 'Cho phép ghi lại chủ đề'), hint: L('控制端可覆盖本机主题；本机选主题会结束覆盖。', '控制端可覆蓋本機主題；本機選主題會結束覆蓋。', 'Controllers may override the local theme; picking a local theme ends it.', 'Pengontrol dapat menimpa tema lokal; memilih tema lokal mengakhirinya.', 'Bên điều khiển có thể phủ chủ đề cục bộ; chọn chủ đề cục bộ sẽ kết thúc.') },
    { key: 'allowStyle', label: L('允许同步两端样式', '允許同步兩端樣式', 'Allow syncing styles across both devices', 'Izinkan sinkronisasi gaya kedua perangkat', 'Cho phép đồng bộ kiểu hai bên'), hint: L('控制端可改本机样式；同步两端样式的控制端，本机修改会回传。', '控制端可改本機樣式；同步兩端樣式的控制端，本機修改會回傳。', 'Controllers may change the local style; controllers with style sync on send local changes back.', 'Pengontrol dapat mengubah gaya lokal; pengontrol dengan sinkron gaya mengirim perubahan lokal kembali.', 'Bên điều khiển có thể đổi kiểu cục bộ; bên bật đồng bộ kiểu sẽ gửi thay đổi cục bộ lại.') },
    { key: 'allowPair', label: L('允许新设备配对', '允許新裝置配對', 'Allow new devices to pair', 'Izinkan perangkat baru melakukan pairing', 'Cho phép thiết bị mới ghép nối'), hint: L('关闭后已配对的控制端可用，新设备不能配对。', '關閉後已配對的控制端可用，新裝置不能配對。', 'When off, paired controllers keep working; new devices cannot pair.', 'Saat mati, pengontrol terpasang tetap jalan; perangkat baru tidak bisa pairing.', 'Khi tắt, bên điều khiển đã ghép vẫn dùng được; thiết bị mới không ghép được.') },
];

export default function activate(folium) {
    if (!folium || folium.env?.context === 'export') return;
    const log = folium.log || { info: () => undefined, warn: () => undefined, error: () => undefined };
    const MOD_ID = String(folium.modId || MOD_ID_FALLBACK);

    const rpcCall = (name, ...args) => folium.rpc.call(name, ...args);
    const isRpcMissing = (error) => String(error?.message || error).includes('rpc-not-found');

    const runtime = {
        role: 'host',
        identity: { id: '', name: '' },
        hostStatus: null,
        hostStatusAt: 0,
        hostPanelCount: 0,
        controlPanelCount: 0,
        control: { status: null, data: null, dataRev: -1, at: 0 },
        lyricsDisplay: { mode: 'none', lines: [], source: '', trackKey: '', acceptLyrics: true, waitSeconds: LYRICS_WAIT_DEFAULT },
        localMatch: { trackKey: '', status: 'idle', result: null, at: 0 },
        hostThemeOverride: false,
        controlTheme: { active: false, lastKey: '' },
        controlStyle: { active: false, lastRemoteKey: '', pendingForward: null, forwardTimer: null, localEventTimer: null, notifyKeys: new Set(), rollbackToastAt: 0, snapshotSaved: false },
        controlError: null,
        prefsRev: 0,
        lastThemeToastAt: 0,
        listeners: new Set(),
        roleListeners: new Set(),
        version: 0,
    };

    let disposed = false;
    let section = null;
    let suppressPrefs = false;
    let lyricsHookOk = false;
    let lastPairRenewAt = 0;
    /** 正在等主进程确认的设置（乐观回显期间，旧 status 不得把值弹回去）。 */
    let pendingPrefs = null;
    let lastSeenValues = null;
    /** 最近一次上报给主进程的 Stage 本机歌词签名（避免每拍重复 RPC）。 */
    let stageLyricsSig = '';
    let memorySnapshot = null;
    let pasteAttached = false;
    const disposers = [];

    const tr = (key, fallback, params) => {
        let text = '';
        try {
            text = folium.i18n?.text?.(key, params) || '';
        } catch {
            text = '';
        }
        if (!text) text = fallback || key;
        if (params && typeof text === 'string' && text.indexOf('{{') >= 0) {
            text = text.replace(/\{\{(\w+)\}\}/g, (match, name) => (params[name] !== undefined && params[name] !== null ? String(params[name]) : match));
        }
        return text;
    };

    const errorText = (code, fallback) => {
        const key = String(code || '');
        const fb = fallback || ERROR_FALLBACKS[key] || tr('err.unknown', '操作失败');
        return tr('err.' + (key || 'unknown'), fb);
    };

    const notify = () => {
        runtime.version += 1;
        Array.from(runtime.listeners).forEach((listener) => {
            try {
                listener();
            } catch (error) {
                log.warn('[Link] 面板刷新失败', error);
            }
        });
    };

    const notifyRole = () => {
        Array.from(runtime.roleListeners).forEach((listener) => {
            try {
                listener();
            } catch (error) {
                log.warn('[Link] 角色切换通知失败', error);
            }
        });
    };

    const toast = (message, type = 'info') => {
        try {
            folium.ui?.toast?.(message, { type, durationMs: 3200 });
        } catch {
            /* ignore */
        }
    };

    const getValues = () => {
        try {
            return (section && section.settings.get()) || {};
        } catch {
            return {};
        }
    };

    const setValues = (patch) => {
        if (!section || !patch || typeof patch !== 'object') return;
        try {
            section.settings.set(patch);
        } catch (error) {
            log.warn('[Link] 写入设置失败', error);
        }
    };

    /* ------------------------------------------------------------- 本机样式快照存储 */
    const snapshotStorage = () => {
        try {
            return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
        } catch {
            return null;
        }
    };
    const readStoredSnapshot = () => {
        const storage = snapshotStorage();
        if (storage) {
            try {
                const raw = storage.getItem(SNAPSHOT_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object' && typeof parsed.mode === 'string') return parsed;
                }
            } catch {
                /* 存储不可用/内容损坏时退回内存副本 */
            }
        }
        return memorySnapshot;
    };
    const saveStoredSnapshot = (snapshot) => {
        memorySnapshot = snapshot;
        try {
            snapshotStorage()?.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
        } catch {
            /* ignore */
        }
    };
    const clearStoredSnapshot = () => {
        memorySnapshot = null;
        try {
            snapshotStorage()?.removeItem(SNAPSHOT_KEY);
        } catch {
            /* ignore */
        }
    };

    /* ------------------------------------------------------------------ 控制器 */
    const styleWriter = createStyleWriter({
        folium,
        log,
        onUnsupported: (info) => {
            log.info('[Link] 本机不支持该样式项，已忽略', info);
        },
    });
    const hostThemeController = createThemeController({ folium, log });
    const controlThemeController = createThemeController({ folium, log });
    const lyricsMatcher = createLyricsMatcher({ folium, log });

    const isHostThemeOverride = () => {
        try {
            const override = folium.theme?.getOverride?.();
            return Boolean(override && override.modId === MOD_ID);
        } catch {
            return false;
        }
    };
    const themeApiAvailable = () => Boolean(folium.theme && typeof folium.theme.apply === 'function' && typeof folium.theme.release === 'function');
    const localVisualizerReady = () => {
        const v = folium.visualizer;
        return Boolean(v && typeof v.getMode === 'function' && typeof v.setMode === 'function');
    };
    const localStyleCatalogs = () => {
        try {
            return {
                modeIds: (folium.visualizer?.listModes?.() || []).map(item => String(item?.id || '')).filter(Boolean),
                backgroundIds: (folium.visualizer?.listBackgrounds?.() || []).map(item => String(item?.id || '')).filter(Boolean),
            };
        } catch {
            return { modeIds: [], backgroundIds: [] };
        }
    };
    const currentLocalMode = () => {
        try {
            return String(folium.visualizer?.getMode?.() ?? '');
        } catch {
            return '';
        }
    };

    /* ============================================================== 被控端（host） */

    let lyricsOverride = null;
    let overrideApplyState = { at: 0, localHad: false };
    let lastQueueKey = '';
    let queueBusy = false;
    let lastLyricsKey = '';
    let lyricsBusy = false;
    let pendingLyricsRev = 0;
    let pendingLyricsAt = 0;
    let lyricsAttempts = 0;
    let lastSeq = 0;
    let pollingCommands = false;
    let pushingState = false;
    let statePushTimer = null;
    let lastStatePushAt = 0;

    function buildCapabilities() {
        const playback = folium.playback || {};
        const visualizer = folium.visualizer;
        const theme = folium.theme;
        return {
            transport: typeof playback.toggle === 'function' || typeof playback.play === 'function',
            seek: typeof playback.seek === 'function',
            volume: typeof playback.setVolume === 'function',
            loop: typeof playback.setLoopMode === 'function',
            like: typeof playback.toggleLike === 'function',
            queuePlayIndex: typeof playback.playQueueItem === 'function',
            queueShuffle: typeof playback.shuffleQueue === 'function',
            styleWrite: Boolean(visualizer && typeof visualizer.setMode === 'function'),
            themeWrite: Boolean(theme && typeof theme.apply === 'function' && typeof theme.release === 'function'),
            lyricsWrite: Boolean(lyricsHookOk && folium.lyrics && typeof folium.lyrics.refresh === 'function'),
        };
    }

    function buildSnapshot() {
        const now = Date.now();
        let playback = null;
        try {
            playback = folium.playback.getState();
        } catch (error) {
            log.warn('[Link] 读播放状态失败', error);
        }
        const song = playback?.song ?? null;
        const position = seconds(playback?.position);
        const duration = seconds(playback?.duration);
        let volume = { volume: 0, muted: false };
        try {
            volume = folium.playback.getVolume();
        } catch (error) {
            log.warn('[Link] 读音量失败', error);
        }
        let loop = 'off';
        try {
            loop = folium.playback.getLoopMode();
        } catch {
            /* 老宿主没有这个接口，保持默认 */
        }
        let lyric = null;
        try {
            const lines = folium.lyrics.getLines() || [];
            if (lines.length > 0) {
                let index = -1;
                for (let i = 0; i < lines.length; i += 1) {
                    if (seconds(lines[i].startTime) <= position + 0.08) index = i;
                    else break;
                }
                const line = index >= 0 ? lines[index] : null;
                const next = index + 1 < lines.length ? lines[index + 1] : null;
                lyric = {
                    i: index,
                    start: line ? seconds(line.startTime) : seconds(lines[0]?.startTime),
                    end: line ? seconds(line.endTime) : 0,
                    text: line ? String(line.fullText ?? '') : '',
                    tr: line?.translation ? String(line.translation) : '',
                    ro: line?.romanization ? String(line.romanization) : '',
                    words: line ? wordList(line) : [],
                    next: next ? { start: seconds(next.startTime), text: String(next.fullText ?? '') } : null,
                };
            }
        } catch (error) {
            log.warn('[Link] 读歌词失败', error);
        }
        return {
            at: now,
            track: song ? {
                key: trackKeyOf(song),
                title: String(song.title ?? ''),
                artist: String(song.artist ?? ''),
                album: song.album ? String(song.album) : '',
                cover: song.coverUrl ? String(song.coverUrl) : '',
                source: song.source ? String(song.source) : '',
            } : null,
            playing: playback?.state === 'playing',
            state: playback?.state ?? 'stopped',
            position,
            duration,
            volume: clamp01(volume?.volume),
            muted: Boolean(volume?.muted),
            loop,
            liked: Boolean(playback?.liked),
            canLike: Boolean(playback?.canLike),
            lyric,
            theme: flatThemeFromCurrent(folium),
            styles: buildStyles(folium),
            capabilities: buildCapabilities(),
        };
    }

    function pushState() {
        if (disposed || runtime.role !== 'host') return;
        if (pushingState) return;
        pushingState = true;
        let snapshot = null;
        try {
            snapshot = buildSnapshot();
        } catch (error) {
            log.warn('[Link] 生成快照失败', error);
        }
        if (!snapshot) {
            pushingState = false;
            return;
        }
        lastStatePushAt = Date.now();
        rpcCall('state', snapshot)
            .catch((error) => {
                if (!isRpcMissing(error)) log.warn('[Link] 推状态失败', error);
            })
            .finally(() => {
                pushingState = false;
            });
    }

    function pushStateSoon(delay = 100) {
        if (disposed || runtime.role !== 'host') return;
        if (statePushTimer) return;
        statePushTimer = unrefTimer(setTimeout(() => {
            statePushTimer = null;
            pushState();
        }, delay));
    }

    function pushQueue() {
        if (disposed || runtime.role !== 'host' || queueBusy) return;
        let head = null;
        try {
            head = folium.playback.getQueue({ limit: 1 });
        } catch (error) {
            log.warn('[Link] 读队列失败', error);
            return;
        }
        const key = String(head?.version ?? '') + '|' + Number(head?.currentIndex ?? -1) + '|' + Number(head?.length ?? 0);
        if (key === lastQueueKey) return;
        lastQueueKey = key;
        queueBusy = true;
        let full = null;
        try {
            full = readFullQueue(folium);
        } catch (error) {
            log.warn('[Link] 读完整队列失败', error);
        }
        if (!full) {
            queueBusy = false;
            lastQueueKey = '';
            return;
        }
        rpcCall('queue', full)
            .catch((error) => {
                if (!isRpcMissing(error)) log.warn('[Link] 推队列失败', error);
            })
            .finally(() => {
                queueBusy = false;
            });
    }

    function pushLyrics(force = false) {
        if (disposed || runtime.role !== 'host' || lyricsBusy) return;
        let doc = null;
        try {
            doc = buildLyrics(folium);
        } catch (error) {
            log.warn('[Link] 生成歌词失败', error);
            return;
        }
        if (!doc) return;
        const first = doc.lines[0]?.s ?? 0;
        const last = doc.lines[doc.lines.length - 1]?.s ?? 0;
        const key = doc.key + '|' + doc.lines.length + '|' + first + '|' + last + '|' + doc.lines[0]?.t;
        if (!force && key === lastLyricsKey) return;
        lastLyricsKey = key;
        lyricsBusy = true;
        rpcCall('lyrics', doc)
            .then((answer) => {
                const rev = Number(answer?.rev) || 0;
                if (rev > 0) {
                    pendingLyricsRev = rev;
                    pendingLyricsAt = Date.now();
                    lyricsAttempts = 0;
                }
            })
            .catch((error) => {
                if (!isRpcMissing(error)) log.warn('[Link] 推歌词失败', error);
                lastLyricsKey = '';
            })
            .finally(() => {
                lyricsBusy = false;
            });
    }

    async function checkLyricsAck() {
        if (!pendingLyricsRev || lyricsBusy || runtime.role !== 'host') return;
        let ack = null;
        try {
            ack = await rpcCall('ackState');
        } catch {
            return;
        }
        if ((Number(ack?.lyrics) || 0) >= pendingLyricsRev) {
            pendingLyricsRev = 0;
            return;
        }
        if (Date.now() - pendingLyricsAt < 4000) return;
        if (lyricsAttempts >= 3) {
            log.warn('[Link] 歌词 rev ' + pendingLyricsRev + ' 没有收到回执，放弃重推');
            pendingLyricsRev = 0;
            return;
        }
        lyricsAttempts += 1;
        pendingLyricsAt = Date.now();
        log.info('[Link] 歌词没有回执，第 ' + lyricsAttempts + ' 次重推');
        pushLyrics(true);
    }

    /* ---------------------------------------------------------- 被控端歌词覆盖 */

    function applyHostLyrics(value) {
        if (!value || typeof value !== 'object' || !Array.isArray(value.lines)) {
            log.warn('[Link] setLyrics 参数不对，已忽略');
            return;
        }
        let currentSong = null;
        try {
            currentSong = folium.playback.getState()?.song ?? null;
        } catch {
            currentSong = null;
        }
        const currentKey = trackKeyOf(currentSong);
        const targetKey = String(value.key || '') || currentKey;
        const lines = toFoliumLines(value.lines);
        if (lines.length === 0) {
            clearHostLyrics();
            return;
        }
        lyricsOverride = { targetKey, lines };
        overrideApplyState = { at: 0, localHad: false };
        try {
            folium.lyrics?.refresh?.();
        } catch (error) {
            log.warn('[Link] 刷新歌词失败（宿主可能不支持 lyrics.refresh）', error);
        }
        lastLyricsKey = '';
        pushLyrics(true);
        pushStateSoon(80);
        log.info('[Link] 已应用控制端歌词覆盖：' + lines.length + ' 行（' + String(value.source || 'remote') + '）');
    }

    function clearHostLyrics() {
        const had = Boolean(lyricsOverride);
        lyricsOverride = null;
        overrideApplyState = { at: 0, localHad: false };
        if (had) {
            try {
                folium.lyrics?.refresh?.();
            } catch (error) {
                log.warn('[Link] 恢复本机歌词失败', error);
            }
            log.info('[Link] 已清除控制端歌词覆盖，恢复本机歌词');
        }
        lastLyricsKey = '';
        pushLyrics(true);
        pushStateSoon(80);
    }

    function onLyricsTransform(event) {
        if (!lyricsOverride || disposed || runtime.role !== 'host') return;
        const eventSong = event && event.song ? event.song : null;
        let song = eventSong;
        if (!song) {
            try {
                song = folium.playback.getState()?.song ?? null;
            } catch {
                song = null;
            }
        }
        const songKey = song ? trackKeyOf(song) : '';
        const target = lyricsOverride.targetKey;
        const matches = target ? songKey === target : songKey === '';
        if (!matches) {
            // 别的曲目在加载本机歌词：本机优先，覆盖作废。
            if (songKey) {
                lyricsOverride = null;
                overrideApplyState = { at: Date.now(), localHad: false };
                log.info('[Link] 曲目已切走，清除控制端歌词覆盖');
            }
            return;
        }
        const incoming = event && Array.isArray(event.lines) ? event.lines : [];
        overrideApplyState = { at: Date.now(), localHad: incoming.length > 0, songKey };
        if (event) event.lines = lyricsOverride.lines;
    }

    function onLyricsLoaded(event) {
        if (disposed || runtime.role !== 'host') return;
        if (lyricsOverride) {
            const state = overrideApplyState;
            const recent = Date.now() - state.at < 1500;
            // 本机加载到了歌词（手动匹配/自动加载）：本机优先，清掉覆盖并重建显示；本机没有歌词（空）则保留控制端覆盖。
            if (recent && state.localHad) {
                lyricsOverride = null;
                overrideApplyState = { at: Date.now(), localHad: false };
                log.info('[Link] 本机歌词已更新，清除控制端歌词覆盖');
                try {
                    folium.lyrics?.refresh?.();
                } catch {
                    /* ignore */
                }
            }
        }
        lastLyricsKey = '';
        pushLyrics();
        pushStateSoon(100);
    }

    function onSongChanged(event) {
        if (disposed || runtime.role !== 'host') return;
        let song = event && event.song ? event.song : null;
        if (!song) {
            try {
                song = folium.playback.getState()?.song ?? null;
            } catch {
                song = null;
            }
        }
        if (lyricsOverride) {
            const songKey = song ? trackKeyOf(song) : '';
            if (songKey !== lyricsOverride.targetKey) {
                lyricsOverride = null;
                overrideApplyState = { at: Date.now(), localHad: false };
                log.info('[Link] 切歌，清除控制端歌词覆盖');
            }
        }
        pushStateSoon(100);
    }

    function onThemeChanged() {
        if (disposed || runtime.role !== 'host') return;
        runtime.hostThemeOverride = isHostThemeOverride();
        pushStateSoon(100);
        notify();
    }

    function onOverrideChanged(event) {
        if (disposed) return;
        const override = event && event.override && typeof event.override === 'object' ? event.override : null;
        const origin = event && event.origin && typeof event.origin === 'object' ? event.origin : null;
        // 真实事件带 override（{modId, writable}）：以 override.modId 为准（release 后为 null，不能拿 origin.modId 兜底）；
        // 兼容简化事件（只有 modId 字段）。
        const modId = override ? override.modId : (event && event.modId !== undefined ? event.modId : null);
        const ours = modId === MOD_ID;
        if (runtime.role === 'host') {
            runtime.hostThemeOverride = ours;
            if (!ours && hostThemeController.hasDesired()) {
                // 用户/宿主/别的模组接管了主题：放弃控制端的主题覆盖，本机主题优先。
                hostThemeController.release();
                runtime.hostThemeOverride = isHostThemeOverride();
            }
            pushStateSoon(80);
            notify();
            return;
        }
        // 控制端：接受主题时，被用户/其他来源打断就重新跟随被控端。
        if (!runtime.controlTheme.active) return;
        if (ours) return;
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        const remote = state && state.theme ? state.theme : null;
        if (!remote) {
            controlThemeController.release();
            return;
        }
        controlThemeController.apply(remote);
        const isUser = !origin || origin.kind === 'user' || origin.kind === 'host';
        if (isUser && Date.now() - runtime.lastThemeToastAt > 4000) {
            runtime.lastThemeToastAt = Date.now();
            toast(tr('theme.followHint', '已恢复被控端主题；可在设置关闭「接受主题」。'), 'info');
        }
        notify();
    }

    function onVisualizerEvent(kind, event) {
        if (disposed) return;
        if (runtime.role === 'host') {
            pushStateSoon(120);
            return;
        }
        if (runtime.role === 'control') handleLocalStyleEvent(kind, event);
    }

    function onHostLocalEventRefresh() {
        if (disposed || runtime.role !== 'host') return;
        pushStateSoon(100);
    }

    /* ------------------------------------------------------------ 被控端命令执行 */

    async function runCommand(entry) {
        const cmd = String(entry?.cmd || '');
        const value = entry?.value;
        const playback = folium.playback;
        switch (cmd) {
            case 'toggle':
                playback.toggle();
                break;
            case 'play':
                playback.play();
                break;
            case 'pause':
                playback.pause();
                break;
            case 'next':
                playback.next();
                break;
            case 'prev':
                playback.previous();
                break;
            case 'seek':
                playback.seek(seconds(value));
                break;
            case 'seekLyric':
                playback.seekToLyricTime(seconds(value));
                break;
            case 'mute':
                playback.setMuted(Boolean(value));
                break;
            case 'volume':
                playback.setVolume(clamp01(value));
                break;
            case 'playIndex':
                await playback.playQueueItem(Number(value));
                break;
            case 'shuffle':
                playback.shuffleQueue();
                break;
            case 'like':
                playback.toggleLike();
                break;
            case 'loop':
                if (value === 'off' || value === 'all' || value === 'one') playback.setLoopMode(value);
                break;
            case 'setStyle':
                styleWriter.applyPatch({ mode: String(value ?? '') });
                break;
            case 'setBackground':
                styleWriter.applyPatch({ background: String(value ?? '') });
                break;
            case 'setIntensity':
                styleWriter.applyPatch({ intensity: String(value ?? 'normal') });
                break;
            case 'setTuning': {
                // 旧形：value = {mode, patch}
                const payload = value && typeof value === 'object' ? value : {};
                styleWriter.applyTuning(String(payload.mode ?? ''), payload.patch && typeof payload.patch === 'object' ? payload.patch : {});
                break;
            }
            case 'resetStyle':
                styleWriter.reset();
                break;
            case 'applyStyle': {
                // 新形：value = {mode?, background?, intensity?, tuning?:{key:value}}；未知/不支持字段由 writer 忽略。
                const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
                const patch = {};
                if (typeof payload.mode === 'string' && payload.mode) patch.mode = payload.mode;
                if (typeof payload.background === 'string' && payload.background) patch.background = payload.background;
                if (typeof payload.intensity === 'string') patch.intensity = payload.intensity;
                if (payload.tuning && typeof payload.tuning === 'object' && !Array.isArray(payload.tuning)) patch.tuning = payload.tuning;
                if (Object.keys(patch).length > 0) styleWriter.applyPatch(patch);
                else log.info('[Link] applyStyle 没有可应用字段，已忽略');
                break;
            }
            case 'setTheme':
                if (value && typeof value === 'object') {
                    hostThemeController.apply(value);
                    runtime.hostThemeOverride = isHostThemeOverride();
                    pushStateSoon(80);
                    notify();
                } else {
                    log.warn('[Link] setTheme 参数不对，已忽略');
                }
                break;
            case 'setLyrics':
                applyHostLyrics(value);
                break;
            case 'clearLyrics':
                clearHostLyrics();
                break;
            default:
                log.warn('[Link] 不认识的命令：' + cmd);
        }
    }

    async function pollCommands() {
        if (disposed || runtime.role !== 'host' || pollingCommands) return;
        pollingCommands = true;
        try {
            const list = await rpcCall('commands', lastSeq);
            if (Array.isArray(list)) {
                let ran = 0;
                for (const entry of list) {
                    if (!entry || typeof entry.seq !== 'number') continue;
                    lastSeq = Math.max(lastSeq, entry.seq);
                    try {
                        await runCommand(entry);
                        ran += 1;
                    } catch (error) {
                        log.warn('[Link] 执行 ' + entry.cmd + ' 失败', error);
                    }
                }
                if (ran > 0) {
                    pushStateSoon(60);
                    if (runtime.role === 'host') pushState();
                }
            }
        } catch (error) {
            if (!isRpcMissing(error)) log.warn('[Link] 取命令失败', error);
        } finally {
            pollingCommands = false;
        }
    }

    function clearHostOverrides() {
        if (lyricsOverride) {
            lyricsOverride = null;
            overrideApplyState = { at: 0, localHad: false };
            try {
                folium.lyrics?.refresh?.();
            } catch {
                /* ignore */
            }
        }
        hostThemeController.release();
        runtime.hostThemeOverride = false;
        styleWriter.clear();
        if (statePushTimer) {
            clearTimeout(statePushTimer);
            statePushTimer = null;
        }
    }

    function leaveHost() {
        clearHostOverrides();
        lastQueueKey = '';
        lastLyricsKey = '';
        pendingLyricsRev = 0;
        lastSeq = 0;
        rpcCall('pairWindow', false).catch(() => undefined);
    }

    function enterHost() {
        lastQueueKey = '';
        lastLyricsKey = '';
        lastSeq = 0;
        pendingLyricsRev = 0;
        lastStatePushAt = 0;
        pushState();
        pushQueue();
        pushLyrics(true);
        if (runtime.hostPanelCount > 0) {
            rpcCall('pairWindow', true).catch(() => undefined);
        }
    }

    /* ============================================================= 控制端（control） */

    let lyricsWait = null;
    let lyricsWaitTimer = null;

    function clearLyricsWait() {
        if (lyricsWaitTimer) clearTimeout(lyricsWaitTimer);
        lyricsWaitTimer = null;
        lyricsWait = null;
    }

    function remoteLyricsForTrack(status, data) {
        const state = status && status.connected ? status.state : null;
        if (!state || !state.track) return null;
        const lyrics = data && data.lyrics ? data.lyrics : null;
        if (!lyrics || !Array.isArray(lyrics.lines) || lyrics.lines.length < 2) return null;
        const trackKey = trackKeyOfState(state.track);
        const lyricKey = String(lyrics.key || '');
        if (lyricKey && trackKey && lyricKey !== trackKey) return null;
        return { lyrics, trackKey };
    }

    function startLocalMatch(track, trackKey) {
        if (disposed || runtime.role !== 'control' || !trackKey) return;
        if (runtime.localMatch.trackKey === trackKey && runtime.localMatch.status === 'loading') return;
        runtime.localMatch = { trackKey, status: 'loading', result: null, at: Date.now() };
        const payload = {
            key: trackKey,
            title: String(track?.title || ''),
            artist: String(track?.artist || ''),
            duration: Number(track?.duration) || 0,
        };
        lyricsMatcher.match(payload).then((result) => {
            if (disposed) return;
            // 切歌后旧结果不覆盖当前曲；缓存由 matcher 保存，切回时会立刻命中。
            if (runtime.localMatch.trackKey !== trackKey || runtime.localMatch.status !== 'loading') return;
            runtime.localMatch = { trackKey, status: result ? 'done' : 'none', result: result || null, at: Date.now() };
            if (runtime.role === 'control') {
                syncLyrics();
                notify();
            }
        }).catch((error) => {
            log.warn('[Link] 本机歌词匹配异常', error);
            if (runtime.localMatch.trackKey === trackKey && runtime.localMatch.status === 'loading') {
                runtime.localMatch = { trackKey, status: 'none', result: null, at: Date.now() };
                if (runtime.role === 'control') {
                    syncLyrics();
                    notify();
                }
            }
        });
    }

    function onLyricsWaitElapsed(trackKey) {
        lyricsWaitTimer = null;
        if (disposed || runtime.role !== 'control') return;
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        if (!state || !state.track) return;
        if (getValues().acceptLyrics === false) return;
        if (trackKeyOfState(state.track) !== trackKey) return;
        if (remoteLyricsForTrack(status, runtime.control.data)) return;
        const track = { ...state.track, key: trackKey, duration: state.duration };
        startLocalMatch(track, trackKey);
        syncLyrics();
        notify();
    }

    function ensureLyricsWait(track, trackKey, acceptLyrics, remoteHas) {
        if (!acceptLyrics || remoteHas || !track || !trackKey) {
            clearLyricsWait();
            return;
        }
        if (lyricsWait && lyricsWait.trackKey === trackKey) return;
        clearLyricsWait();
        lyricsWait = { trackKey, at: Date.now() };
        lyricsWaitTimer = unrefTimer(setTimeout(() => onLyricsWaitElapsed(trackKey), LYRICS_WAIT_MS));
    }


    /** 当前远程曲目可交给 Stage 的本机匹配歌词（仅本机匹配结果；被控端歌词由 main 自己从 /api/lyrics 取）。 */
    function localStageLyricsDoc() {
        if (runtime.role !== 'control') return null;
        const status = runtime.control.status;
        const connected = Boolean(status && status.connected);
        const state = connected ? status.state : null;
        const track = state && state.track ? state.track : null;
        if (!track) return null;
        const trackKey = trackKeyOfState(track);
        if (!trackKey) return null;
        const lm = runtime.localMatch;
        if (lm && lm.trackKey === trackKey && lm.status === 'done' && lm.result && Array.isArray(lm.result.lines) && lm.result.lines.length > 1) {
            return {
                key: trackKey,
                title: String(track.title || ''),
                artist: String(track.artist || ''),
                source: String(lm.result.source || 'local-match'),
                lines: lm.result.lines,
            };
        }
        return null;
    }

    /** 把本机匹配歌词交给主进程推 Stage（acceptLyrics=false 或等待兜底）；变化时才发 RPC。 */
    function syncStageLyrics() {
        if (disposed) return;
        const doc = localStageLyricsDoc();
        const sig = doc
            ? [doc.key, doc.source, doc.lines.length, doc.lines[0] && doc.lines[0].s, doc.lines[0] && doc.lines[0].t, doc.lines[doc.lines.length - 1] && doc.lines[doc.lines.length - 1].s, doc.lines[doc.lines.length - 1] && doc.lines[doc.lines.length - 1].t].join('|')
            : '';
        if (sig === stageLyricsSig) return;
        stageLyricsSig = sig;
        rpcCall('stageLyrics', doc).catch((error) => {
            if (!isRpcMissing(error)) log.warn('[Link] 上报舞台歌词失败', error);
        });
    }

    function syncLyrics() {
        if (disposed || runtime.role !== 'control') return;
        const ctl = runtime.control;
        const status = ctl.status;
        const connected = Boolean(status && status.connected);
        const state = connected ? status.state : null;
        const data = ctl.data;
        const track = state && state.track ? state.track : null;
        const values = getValues();
        const acceptLyrics = values.acceptLyrics !== false;
        if (!track) {
            clearLyricsWait();
            runtime.lyricsDisplay = { mode: 'none', lines: [], source: '', trackKey: '', acceptLyrics, waitSeconds: LYRICS_WAIT_DEFAULT };
            syncStageLyrics();
            return;
        }
        const trackKey = trackKeyOfState(track);
        const remote = remoteLyricsForTrack(status, data);
        const remoteHas = Boolean(remote);
        // 切歌：命中缓存就直接用，否则等需要时再匹配。
        if (runtime.localMatch.trackKey !== trackKey) {
            const cached = lyricsMatcher.getCached({ key: trackKey, title: track.title, artist: track.artist });
            runtime.localMatch = { trackKey, status: cached ? 'done' : 'idle', result: cached || null, at: Date.now() };
        }
        ensureLyricsWait(track, trackKey, acceptLyrics, remoteHas);
        const localForTrack = runtime.localMatch.trackKey === trackKey ? runtime.localMatch : null;
        if (!acceptLyrics) {
            if (!localForTrack || localForTrack.status === 'idle') {
                startLocalMatch({ ...track, key: trackKey, duration: state.duration }, trackKey);
                runtime.localMatch = { trackKey, status: 'loading', result: null, at: Date.now() };
            }
        }
        let mode = 'none';
        let lines = [];
        let source = '';
        let waitSeconds = LYRICS_WAIT_DEFAULT;
        if (acceptLyrics) {
            if (remoteHas) {
                mode = 'remote';
                lines = remote.lyrics.lines;
                source = remote.lyrics.source || (state.lyrics && state.lyrics.source) || '';
            } else {
                const waited = Boolean(lyricsWait && lyricsWait.trackKey === trackKey && Date.now() - lyricsWait.at >= LYRICS_WAIT_MS - 100);
                if (waited && localForTrack && localForTrack.status === 'done' && localForTrack.result) {
                    mode = 'match';
                    lines = localForTrack.result.lines;
                    source = localForTrack.result.source || '';
                } else if (waited && localForTrack && localForTrack.status === 'loading') {
                    mode = 'loading';
                } else if (waited && localForTrack && localForTrack.status === 'none') {
                    mode = 'none';
                } else {
                    mode = 'waiting';
                    waitSeconds = Math.max(0, Math.ceil(((lyricsWait ? lyricsWait.at : Date.now()) + LYRICS_WAIT_MS - Date.now()) / 1000));
                }
            }
        } else {
            if (localForTrack && localForTrack.status === 'done' && localForTrack.result) {
                mode = 'match';
                lines = localForTrack.result.lines;
                source = localForTrack.result.source || '';
            } else if (localForTrack && localForTrack.status === 'none') {
                mode = 'none';
            } else {
                mode = 'loading';
            }
        }
        runtime.lyricsDisplay = { mode, lines, source, trackKey, acceptLyrics, waitSeconds };
        syncStageLyrics();
    }

    /* ------------------------------------------------------------ 控制端主题同步 */
    function syncTheme() {
        if (disposed || runtime.role !== 'control') return;
        const ctl = runtime.control;
        const status = ctl.status;
        const connected = Boolean(status && status.connected);
        const state = connected ? status.state : null;
        const values = getValues();
        const acceptTheme = values.acceptTheme !== false;
        const caps = state && state.capabilities ? state.capabilities : null;
        const themeWrite = !caps || caps.themeWrite !== false;
        const remoteTheme = state && state.theme ? state.theme : null;
        const active = Boolean(connected && acceptTheme && remoteTheme && themeWrite && themeApiAvailable());
        if (active) {
            const key = stableStringify(remoteTheme);
            runtime.controlTheme.active = true;
            if (!controlThemeController.hasDesired() || runtime.controlTheme.lastKey !== key) {
                runtime.controlTheme.lastKey = key;
                controlThemeController.apply(remoteTheme);
            } else if (!controlThemeController.isApplied() && !controlThemeController.hasDesired()) {
                controlThemeController.apply(remoteTheme);
            } else if (!controlThemeController.isApplied()) {
                controlThemeController.retryNow();
            }
        } else if (runtime.controlTheme.active || controlThemeController.hasDesired()) {
            controlThemeController.release();
            runtime.controlTheme.active = false;
            runtime.controlTheme.lastKey = '';
        }
    }

    /* ------------------------------------------------------------ 控制端样式同步 */
    function styleKeyOf(styles) {
        if (!styles || typeof styles !== 'object') return '';
        return stableStringify({
            mode: styles.mode || '',
            background: styles.background || '',
            intensity: styles.intensity || '',
            tuningValues: styles.tuningValues || {},
        });
    }

    function cancelForward(cs = runtime.controlStyle) {
        if (cs.forwardTimer) clearTimeout(cs.forwardTimer);
        cs.forwardTimer = null;
        cs.pendingForward = null;
    }

    function saveStyleSnapshot() {
        const cs = runtime.controlStyle;
        if (readStoredSnapshot()) {
            cs.snapshotSaved = true;
            return true;
        }
        const snap = captureStyle(folium);
        if (!snap) {
            cs.snapshotSaved = false;
            return false;
        }
        saveStoredSnapshot({ ...snap, savedAt: Date.now() });
        cs.snapshotSaved = true;
        return true;
    }

    function applySnapshotDirect(snapshot) {
        const v = folium.visualizer;
        if (!v || typeof v.setMode !== 'function' || !snapshot || typeof snapshot !== 'object') return false;
        let failed = false;
        let wrote = false;
        try {
            const modes = localStyleCatalogs().modeIds;
            if (snapshot.mode && (modes.length === 0 || modes.includes(snapshot.mode)) && currentLocalMode() !== snapshot.mode) {
                const result = v.setMode(snapshot.mode);
                wrote = true;
                if (result && result.ok === false) failed = true;
            }
        } catch {
            failed = true;
        }
        try {
            const bgs = localStyleCatalogs().backgroundIds;
            let currentBg = '';
            try {
                currentBg = String(v.getBackground?.() ?? '');
            } catch {
                currentBg = '';
            }
            if (snapshot.background && (bgs.length === 0 || bgs.includes(snapshot.background)) && currentBg !== snapshot.background) {
                const result = v.setBackground(snapshot.background);
                wrote = true;
                if (result && result.ok === false) failed = true;
            }
        } catch {
            failed = true;
        }
        try {
            let currentIntensity = 'normal';
            try {
                currentIntensity = String(v.getAnimationIntensity?.() ?? 'normal');
            } catch {
                currentIntensity = 'normal';
            }
            if (STYLE_MODES.includes(snapshot.intensity) && currentIntensity !== snapshot.intensity) {
                const result = v.setAnimationIntensity(snapshot.intensity);
                wrote = true;
                if (result && result.ok === false) failed = true;
            }
        } catch {
            failed = true;
        }
        try {
            if (snapshot.mode && snapshot.tuning && typeof snapshot.tuning === 'object' && Object.keys(snapshot.tuning).length > 0 && typeof v.setTuning === 'function' && currentLocalMode() === snapshot.mode) {
                const info = (v.listModes?.() || []).find(item => item && item.id === snapshot.mode);
                const schema = info && info.tuning && typeof info.tuning === 'object' ? info.tuning : {};
                const patch = {};
                for (const key of Object.keys(snapshot.tuning)) {
                    if (schema[key]) patch[key] = snapshot.tuning[key];
                }
                if (Object.keys(patch).length > 0) {
                    const result = v.setTuning(snapshot.mode, patch);
                    wrote = true;
                    if (result && result.ok === false) failed = true;
                }
            }
        } catch {
            failed = true;
        }
        return wrote ? !failed : true;
    }

    /** 恢复本机样式快照：mode='queue' 走 writer（仍受限流/重试）；mode='direct' 用于模组停用前尽力而为。 */
    function restoreStyleSnapshot(mode = 'queue') {
        const cs = runtime.controlStyle;
        const snap = readStoredSnapshot();
        if (!snap) {
            cs.snapshotSaved = false;
            return false;
        }
        if (mode === 'direct') {
            const ok = applySnapshotDirect(snap);
            if (ok) clearStoredSnapshot();
            else log.warn('[Link] 直接恢复本机样式失败（可能被 Folia 写入限流），保留快照待下次启动恢复');
            cs.snapshotSaved = false;
            return ok;
        }
        const patch = snapshotToPatch(snap);
        if (!patch) {
            clearStoredSnapshot();
            cs.snapshotSaved = false;
            return false;
        }
        styleWriter.applyPatch(patch);
        clearStoredSnapshot();
        cs.snapshotSaved = false;
        return true;
    }

    function deactivateControlStyle(mode = 'queue') {
        const cs = runtime.controlStyle;
        if (cs.localEventTimer) {
            clearTimeout(cs.localEventTimer);
            cs.localEventTimer = null;
        }
        cancelForward(cs);
        const wasActive = cs.active || Boolean(readStoredSnapshot());
        cs.active = false;
        cs.lastRemoteKey = '';
        cs.notifyKeys = new Set();
        if (wasActive) restoreStyleSnapshot(mode);
        return wasActive;
    }

    function applyRemoteStyle(remoteStyles) {
        const catalogs = localStyleCatalogs();
        const { patch, unsupported } = buildRemoteStylePatch(remoteStyles, {
            localModeIds: catalogs.modeIds,
            localBackgroundIds: catalogs.backgroundIds,
            currentMode: currentLocalMode(),
        });
        const cs = runtime.controlStyle;
        for (const item of unsupported) {
            const key = item.kind + ':' + item.id;
            if (cs.notifyKeys.has(key)) continue;
            cs.notifyKeys.add(key);
            const message = item.kind === 'mode'
                ? tr('style.unsupportedMode', '本机没有这个歌词模式「{{id}}」。', { id: item.id })
                : tr('style.unsupportedBackground', '本机没有这个背景「{{id}}」。', { id: item.id });
            toast(message, 'info');
        }
        if (patch) styleWriter.applyPatch(patch);
    }

    function rollbackStyle(reason) {
        const cs = runtime.controlStyle;
        cancelForward(cs);
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        const remote = state && state.styles ? state.styles : null;
        if (!remote) return;
        applyRemoteStyle(remote);
        cs.lastRemoteKey = styleKeyOf(remote);
        const now = Date.now();
        if (now - cs.rollbackToastAt > 3500) {
            cs.rollbackToastAt = now;
            const message = reason === 'denied'
                ? tr('style.rollbackDenied', '被控端未开放样式修改，已恢复。')
                : (reason === 'unsupported'
                    ? tr('style.rollbackUnsupported', '本机样式在被控端不存在，已恢复。')
                    : tr('style.rollbackHint', '被控端未接受修改，已恢复。'));
            toast(message, 'info');
        }
    }

    function handleLocalStyleEvent(kind, event) {
        if (disposed || runtime.role !== 'control') return;
        const origin = event && event.origin;
        // 自己/其他模组通过 API 写入（含本模块应用远端样式）：不当作本机用户修改，避免回环。
        if (origin && typeof origin === 'object' && origin.kind === 'mod') return;
        if (kind === 'tuning' && event && event.mode && String(event.mode) !== currentLocalMode()) return;
        const cs = runtime.controlStyle;
        if (!cs.active) return;
        if (cs.localEventTimer) clearTimeout(cs.localEventTimer);
        cs.localEventTimer = unrefTimer(setTimeout(() => {
            cs.localEventTimer = null;
            handleLocalStyleSettled();
        }, 260));
    }

    function handleLocalStyleSettled() {
        if (disposed || runtime.role !== 'control') return;
        const cs = runtime.controlStyle;
        if (!cs.active) return;
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        if (!state || !state.styles) return;
        const perms = state.permissions;
        const caps = state.capabilities;
        const allowStyle = !perms || perms.allowStyle !== false;
        const styleWrite = !caps || caps.styleWrite !== false;
        if (!allowStyle || !styleWrite) {
            rollbackStyle('denied');
            return;
        }
        const local = captureStyle(folium);
        if (!local) return;
        const remote = state.styles;
        const remoteModes = new Set((remote.modes || []).map(item => String(item?.id || '')));
        const remoteBgs = new Set((remote.backgrounds || []).map(item => String(item?.id || '')));
        const patch = {};
        if (local.mode && (remoteModes.size === 0 || remoteModes.has(local.mode))) patch.mode = local.mode;
        if (local.background && (remoteBgs.size === 0 || remoteBgs.has(local.background))) patch.background = local.background;
        if (STYLE_MODES.includes(local.intensity)) patch.intensity = local.intensity;
        const effectiveMode = patch.mode || remote.mode;
        if (local.mode && effectiveMode === local.mode && local.tuning && Object.keys(local.tuning).length > 0) patch.tuning = local.tuning;
        if (Object.keys(patch).length === 0 || (local.mode && remoteModes.size > 0 && !remoteModes.has(local.mode))) {
            rollbackStyle('unsupported');
            return;
        }
        // 本机最终样式与被控端当前样式一致（例如用户点了一下又改回来）：无需回传，也不触发回弹。
        const differs = (patch.mode !== undefined && patch.mode !== remote.mode)
            || (patch.background !== undefined && patch.background !== remote.background)
            || (patch.intensity !== undefined && patch.intensity !== remote.intensity)
            || (patch.tuning !== undefined && stableStringify(patch.tuning) !== stableStringify(remote.tuningValues || {}));
        if (!differs) return;
        const baselineKey = cs.lastRemoteKey;
        const sentAt = Date.now();
        cancelForward(cs);
        cs.pendingForward = { baselineKey, sentAt, patch };
        cs.forwardTimer = unrefTimer(setTimeout(() => {
            cs.forwardTimer = null;
            const pending = cs.pendingForward;
            if (!pending || !cs.active || disposed || runtime.role !== 'control') return;
            const st = runtime.control.status;
            const s = st && st.connected ? st.state : null;
            const remoteKey = s && s.styles ? styleKeyOf(s.styles) : '';
            if (remoteKey === pending.baselineKey) rollbackStyle('timeout');
        }, 2900));
        rpcCall('controlCmd', 'applyStyle', patch).then((result) => {
            if (disposed || runtime.role !== 'control') return;
            if (!result || result.ok === false) {
                const pending = cs.pendingForward;
                if (pending && pending.baselineKey === baselineKey) {
                    rollbackStyle(result?.error === 'permission' ? 'denied' : 'rejected');
                }
            }
        }).catch((error) => {
            if (disposed || runtime.role !== 'control') return;
            log.warn('[Link] 回传样式失败', error);
            const pending = cs.pendingForward;
            if (pending && pending.baselineKey === baselineKey) rollbackStyle('network');
        });
    }

    function syncStyle() {
        if (disposed || runtime.role !== 'control') return;
        const ctl = runtime.control;
        const status = ctl.status;
        const connected = Boolean(status && status.connected);
        const state = connected ? status.state : null;
        const values = getValues();
        const acceptStyle = values.acceptStyle === true;
        const cs = runtime.controlStyle;
        const remoteStyles = state && state.styles ? state.styles : null;
        const active = Boolean(connected && acceptStyle && remoteStyles && localVisualizerReady());
        if (!active) {
            if (cs.active || cs.pendingForward || cs.localEventTimer || readStoredSnapshot()) {
                if (cs.active) {
                    deactivateControlStyle('queue');
                } else {
                    // 未激活但在启动时遗留的快照：恢复本机，避免停止接受后仍停在被控端样式。
                    if (readStoredSnapshot()) restoreStyleSnapshot('queue');
                    if (cs.localEventTimer) {
                        clearTimeout(cs.localEventTimer);
                        cs.localEventTimer = null;
                    }
                    cancelForward(cs);
                    cs.active = false;
                    cs.lastRemoteKey = '';
                }
            }
            return;
        }
        if (!cs.active) {
            cs.active = true;
            cs.lastRemoteKey = '';
            cs.notifyKeys = new Set();
            cancelForward(cs);
            saveStyleSnapshot();
        }
        const remoteKey = styleKeyOf(remoteStyles);
        if (cs.pendingForward) {
            if (remoteKey !== cs.pendingForward.baselineKey) {
                // 被控端样式变了（接受/他人修改）：以被控端为准。
                cancelForward(cs);
            } else if (Date.now() - cs.pendingForward.sentAt > 2900) {
                rollbackStyle('timeout');
                return;
            }
        }
        if (remoteKey !== cs.lastRemoteKey) {
            cs.lastRemoteKey = remoteKey;
            applyRemoteStyle(remoteStyles);
        }
    }

    function syncControl() {
        if (disposed || runtime.role !== 'control') return;
        syncTheme();
        syncStyle();
        syncLyrics();
    }

    function leaveControl(mode = 'queue') {
        clearLyricsWait();
        stageLyricsSig = '';
        rpcCall('stageLyrics', null).catch(() => undefined);
        deactivateControlStyle(mode);
        controlThemeController.release();
        runtime.controlTheme.active = false;
        runtime.controlTheme.lastKey = '';
        runtime.controlError = null;
        runtime.control = { status: null, data: null, dataRev: -1, at: 0 };
        runtime.localMatch = { trackKey: '', status: 'idle', result: null, at: 0 };
        runtime.lyricsDisplay = { mode: 'none', lines: [], source: '', trackKey: '', acceptLyrics: getValues().acceptLyrics !== false, waitSeconds: LYRICS_WAIT_DEFAULT };
        runtime.controlStyle.active = false;
        runtime.controlStyle.lastRemoteKey = '';
        runtime.controlStyle.notifyKeys = new Set();
    }

    function enterControl() {
        stageLyricsSig = '';
        runtime.control = { status: null, data: null, dataRev: -1, at: 0 };
        runtime.controlError = null;
        runtime.controlStyle.active = false;
        runtime.controlStyle.lastRemoteKey = '';
        runtime.controlStyle.notifyKeys = new Set();
        runtime.controlTheme.active = false;
        runtime.controlTheme.lastKey = '';
        runtime.localMatch = { trackKey: '', status: 'idle', result: null, at: 0 };
        runtime.lyricsDisplay = { mode: 'none', lines: [], source: '', trackKey: '', acceptLyrics: getValues().acceptLyrics !== false, waitSeconds: LYRICS_WAIT_DEFAULT };
        void pollControl();
    }

    async function applyRole(nextRole) {
        const target = nextRole === 'control' ? 'control' : 'host';
        if (runtime.role === target) return;
        const prev = runtime.role;
        if (prev === 'host') leaveHost();
        else leaveControl('queue');
        runtime.role = target;
        if (target === 'host') enterHost();
        else enterControl();
        notifyRole();
        notify();
    }

    /* ------------------------------------------------------------- 主进程状态轮询 */

    const OPTIMISTIC_ALLOW_KEYS = ['allowTransport', 'allowVolume', 'allowQueue', 'allowLyrics', 'allowTheme', 'allowStyle'];

    /** 设置尚未被主进程确认时：把本地新值合并进 status，面板/角色判断先用新值，不弹回旧值。 */
    function mergeOptimisticStatus(status, values) {
        if (!status || typeof status !== 'object' || !values) return status;
        const next = { ...status };
        if (values.role === 'control' || values.role === 'host') next.role = values.role;
        if (values.deviceName) {
            next.deviceName = values.deviceName;
            if (next.name !== undefined) next.name = values.deviceName;
        }
        const perms = { ...(next.permissions && typeof next.permissions === 'object' ? next.permissions : {}) };
        let touched = false;
        for (const key of OPTIMISTIC_ALLOW_KEYS) {
            if (values[key] !== undefined) {
                perms[key] = values[key] !== false;
                touched = true;
            }
        }
        if (values.allowPair !== undefined) {
            perms.allowPair = values.allowPair !== false;
            touched = true;
        }
        if (next.permissions || touched) {
            next.permissions = perms;
            next.allowPair = perms.allowPair !== false;
            next.allowControl = perms.allowTransport !== false && perms.allowVolume !== false && perms.allowQueue !== false;
        }
        next.accept = {
            lyrics: values.acceptLyrics !== false,
            theme: values.acceptTheme !== false,
            style: values.acceptStyle === true,
        };
        return next;
    }

    /** 设置保存失败/超时：用主进程确认值回滚本地设置（静默写入，不再触发保存）。 */
    function rollbackSettingsFromStatus(confirmed) {
        if (!section || !confirmed || typeof confirmed !== 'object') return;
        const patch = {};
        if (confirmed.role === 'control' || confirmed.role === 'host') patch.role = confirmed.role;
        if (confirmed.deviceName) patch.deviceName = confirmed.deviceName;
        const perms = confirmed.permissions && typeof confirmed.permissions === 'object' ? confirmed.permissions : null;
        for (const key of OPTIMISTIC_ALLOW_KEYS) {
            if (perms && perms[key] !== undefined) patch[key] = perms[key] !== false;
        }
        if (perms && perms.allowPair !== undefined) patch.allowPair = perms.allowPair !== false;
        else if (confirmed.allowPair !== undefined) patch.allowPair = confirmed.allowPair !== false;
        const accept = confirmed.accept && typeof confirmed.accept === 'object' ? confirmed.accept : null;
        if (accept) {
            if (accept.lyrics !== undefined) patch.acceptLyrics = accept.lyrics !== false;
            if (accept.theme !== undefined) patch.acceptTheme = accept.theme !== false;
            if (accept.style !== undefined) patch.acceptStyle = accept.style === true;
        }
        const port = Number(confirmed.port);
        if (Number.isFinite(port) && port >= 1024 && port <= 65535) patch.port = Math.round(port);
        if (Object.keys(patch).length === 0) return;
        suppressPrefs = true;
        try {
            section.settings.set(patch);
        } catch (error) {
            log.warn('[Link] 回滚设置失败', error);
        } finally {
            suppressPrefs = false;
        }
    }

    let statusPromise = null;
    function pollStatus() {
        if (disposed) return Promise.resolve();
        if (statusPromise) return statusPromise;
        statusPromise = (async () => {
            try {
                let status = await rpcCall('status');
                if (disposed || !status || typeof status !== 'object') return;
                const pending = pendingPrefs;
                if (pending) status = mergeOptimisticStatus(status, pending.values);
                const rev = Number(status.prefsRev);
                if (Number.isFinite(rev) && runtime.prefsRev > 0 && rev < runtime.prefsRev) return; // 迟到的旧状态：忽略，不弹旧值
                if (Number.isFinite(rev)) runtime.prefsRev = Math.max(Number(runtime.prefsRev) || 0, rev);
                runtime.hostStatus = status;
                runtime.hostStatusAt = Date.now();
                if (status.deviceId || status.deviceName) {
                    runtime.identity = {
                        id: status.deviceId || runtime.identity.id,
                        name: status.deviceName || runtime.identity.name,
                    };
                }
                const role = status.role === 'control' ? 'control' : 'host';
                if (role !== runtime.role) {
                    if (pending) return; // 本地设置还在确认：不要被旧状态把角色切回去
                    await applyRole(role);
                    return;
                }
                if (role === 'host' && runtime.hostPanelCount > 0) {
                    const now = Date.now();
                    if (now - lastPairRenewAt > PAIR_RENEW_MS * 0.85) {
                        lastPairRenewAt = now;
                        rpcCall('pairWindow', true).catch(() => undefined);
                    }
                }
                notify();
            } catch (error) {
                if (!isRpcMissing(error)) log.warn('[Link] 读取状态失败', error);
            }
        })().finally(() => {
            statusPromise = null;
        });
        return statusPromise;
    }

    let controlPromise = null;
    function pollControl() {
        if (disposed || runtime.role !== 'control') return Promise.resolve();
        if (controlPromise) return controlPromise;
        controlPromise = (async () => {
            try {
                let status = await rpcCall('controlStatus');
                if (disposed || runtime.role !== 'control') return;
                if (!status || typeof status !== 'object') return;
                const pending = pendingPrefs;
                if (pending) {
                    status = {
                        ...status,
                        accept: {
                            lyrics: pending.values.acceptLyrics !== false,
                            theme: pending.values.acceptTheme !== false,
                            style: pending.values.acceptStyle === true,
                        },
                    };
                }
                const rev = Number(status.prefsRev);
                if (Number.isFinite(rev) && runtime.prefsRev > 0 && rev < runtime.prefsRev) return; // 迟到的旧状态
                if (Number.isFinite(rev)) runtime.prefsRev = Math.max(Number(runtime.prefsRev) || 0, rev);
                const ctl = runtime.control;
                ctl.status = status;
                ctl.at = Date.now();
                if (status.deviceId || status.deviceName) {
                    runtime.identity = {
                        id: status.deviceId || runtime.identity.id,
                        name: status.deviceName || runtime.identity.name,
                    };
                }
                if (status.dataRev !== ctl.dataRev || !ctl.data) {
                    const data = await rpcCall('controlData');
                    if (disposed || runtime.role !== 'control') return;
                    ctl.data = data && typeof data === 'object' ? data : { dataRev: status.dataRev, queue: null, lyrics: null };
                    ctl.dataRev = Number(ctl.data.dataRev !== undefined ? ctl.data.dataRev : status.dataRev) || 0;
                    ctl.at = Date.now();
                }
                syncControl();
                notify();
            } catch (error) {
                if (!isRpcMissing(error)) log.warn('[Link] 读取控制端状态失败', error);
            }
        })().finally(() => {
            controlPromise = null;
        });
        return controlPromise;
    }

    let prefsSeq = 0;
    /**
     * 保存设置（乐观）：section 本地值已即时生效，这里只负责送主进程确认。
     * 成功：保留本地值，只吸收主进程返回的新值/prefsRev；失败/超时（6s）：按 status 回滚并短提示。
     */
    async function pushPrefs() {
        if (!section) return null;
        let values = null;
        try {
            values = section.settings.get();
        } catch {
            return null;
        }
        const seq = ++prefsSeq;
        pendingPrefs = { seq, values: { ...values } };
        let status = null;
        let failure = null;
        try {
            status = await withTimeout(rpcCall('prefs', values), 6000, 'prefs-timeout');
        } catch (error) {
            failure = error;
        }
        if (disposed) return null;
        if (seq !== prefsSeq) return status && typeof status === 'object' ? status : null;
        if (failure || !status || typeof status !== 'object') {
            if (failure && !isRpcMissing(failure)) log.warn('[Link] 保存设置失败，已回滚：' + String(failure?.message || failure));
            pendingPrefs = null;
            let confirmed = null;
            try {
                confirmed = await withTimeout(rpcCall('status'), 4000, 'status-timeout');
            } catch {
                confirmed = null;
            }
            if (confirmed && typeof confirmed === 'object' && !disposed) {
                rollbackSettingsFromStatus(confirmed);
                runtime.hostStatus = confirmed;
                runtime.hostStatusAt = Date.now();
                if (confirmed.prefsRev !== undefined && Number.isFinite(Number(confirmed.prefsRev))) {
                    runtime.prefsRev = Math.max(Number(runtime.prefsRev) || 0, Number(confirmed.prefsRev));
                }
                if (confirmed.deviceId || confirmed.deviceName) {
                    runtime.identity = {
                        id: confirmed.deviceId || runtime.identity.id,
                        name: confirmed.deviceName || runtime.identity.name,
                    };
                }
                if (runtime.role === 'control') void pollControl();
                await pollStatus();
            } else {
                log.warn('[Link] 读不到确认值，保留本地设置');
            }
            toast(tr('err.settings-failed', '设置未生效，已恢复'), 'error');
            notify();
            return null;
        }
        pendingPrefs = null;
        if (status.prefsRev !== undefined && Number.isFinite(Number(status.prefsRev))) {
            runtime.prefsRev = Math.max(Number(runtime.prefsRev) || 0, Number(status.prefsRev));
        }
        if ('running' in status) {
            runtime.hostStatus = status;
            runtime.hostStatusAt = Date.now();
            if (status.deviceId || status.deviceName) {
                runtime.identity = {
                    id: status.deviceId || runtime.identity.id,
                    name: status.deviceName || runtime.identity.name,
                };
            }
            if (status.role && status.role !== runtime.role) await pollStatus();
            else if (runtime.role === 'control') void pollControl();
        }
        return status;
    }

    /* ----------------------------------------------------------- 控制端错误/动作 */

    function reportError(code, fallback = '') {
        runtime.controlError = { code: String(code || 'unknown'), fallback: String(fallback || ''), at: Date.now() };
        notify();
    }

    function clearControlError() {
        if (runtime.controlError) runtime.controlError = null;
    }

    async function pollStatusAndControl() {
        await pollStatus();
        if (runtime.role === 'control') await pollControl();
    }

    async function scanAction() {
        clearControlError();
        try {
            const result = await rpcCall('scan');
            if (result && result.ok === false) reportError(result.error || 'scan', result.message || '');
            await pollControl();
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 搜索设备失败', error);
            reportError('scan', String(error?.message || error));
            return { ok: false, error: 'scan' };
        }
    }

    async function selectPeerAction(id) {
        clearControlError();
        try {
            const result = await rpcCall('selectPeer', id);
            await pollControl();
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 选择设备失败', error);
            reportError('connect-failed', String(error?.message || error));
            return null;
        }
    }

    async function connectAction(options) {
        clearControlError();
        notify();
        try {
            const result = await rpcCall('connect', options || {});
            await pollStatusAndControl();
            if (!result || result.ok !== true) {
                const code = result?.error || 'connect-failed';
                reportError(code, result?.message || '');
                return result || { ok: false, error: code };
            }
            runtime.controlError = null;
            const name = result.host?.name || result.status?.host?.name || '';
            toast(name ? tr('control.connectedToast', '已连接：{{name}}', { name }) : tr('control.connectedToastGeneric', '已连接'), 'success');
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 连接被控端失败', error);
            reportError('connect-failed', String(error?.message || error));
            return { ok: false, error: 'connect-failed' };
        }
    }

    async function connectLinkAction(text) {
        clearControlError();
        notify();
        try {
            const result = await rpcCall('connectLink', text);
            await pollStatusAndControl();
            if (!result || result.ok !== true) {
                const code = result?.error || 'connect-failed';
                reportError(code, result?.message || '');
                if (code === 'self') toast(tr('err.self', '这是本机自己的二维码，已忽略。'), 'info');
                return result || { ok: false, error: code };
            }
            runtime.controlError = null;
            const name = result.host?.name || result.status?.host?.name || '';
            toast(name ? tr('control.connectedToast', '已连接：{{name}}', { name }) : tr('control.connectedToastGeneric', '已连接'), 'success');
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 扫码连接失败', error);
            reportError('connect-failed', String(error?.message || error));
            return { ok: false, error: 'connect-failed' };
        }
    }

    async function disconnectAction() {
        clearControlError();
        try {
            await rpcCall('disconnect');
            await pollControl();
            notify();
            return { ok: true };
        } catch (error) {
            log.warn('[Link] 断开失败', error);
            reportError('connect-failed', String(error?.message || error));
            return { ok: false, error: 'connect-failed' };
        }
    }

    async function controlCmdAction(cmd, value) {
        clearControlError();
        try {
            const result = await rpcCall('controlCmd', cmd, value);
            if (!result || result.ok === false) {
                const code = result?.error || 'unknown';
                reportError(code, result?.message || '');
                if (code === 'permission' || code === 'unsupported') toast(errorText(code, result?.message || ''), 'error');
                return result || { ok: false, error: code };
            }
            runtime.controlError = null;
            unrefTimer(setTimeout(() => { void pollControl(); }, 220));
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 发送控制命令失败', error);
            reportError('network', String(error?.message || error));
            return { ok: false, error: 'network' };
        }
    }

    async function hostStyleAction(cmd, value) {
        return controlCmdAction(cmd, value);
    }

    async function resetHostStyleAction() {
        return controlCmdAction('resetStyle');
    }

    async function applyLocalStyleToHostAction() {
        clearControlError();
        const patch = localStylePatch(folium);
        if (!patch) {
            reportError('style-failed', tr('style.localUnavailable', '本机没有可应用的样式。'));
            return { ok: false, error: 'style-failed' };
        }
        const result = await controlCmdAction('applyStyle', patch);
        if (result && result.ok) toast(tr('style.appliedToHost', '本机样式已应用到被控端。'), 'success');
        return result;
    }

    function localLyricsForWriteback() {
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        const track = state && state.track ? state.track : null;
        if (!track) return null;
        const trackKey = trackKeyOfState(track);
        if (!trackKey) return null;
        // 1) 本机联网匹配结果（当前曲目）
        const lm = runtime.localMatch;
        if (lm && lm.trackKey === trackKey && lm.status === 'done' && lm.result && Array.isArray(lm.result.lines) && lm.result.lines.length > 1) {
            return {
                key: trackKey,
                title: String(track.title || ''),
                artist: String(track.artist || ''),
                source: String(lm.result.source || 'local-match'),
                lines: lm.result.lines,
            };
        }
        // 2) 本机 Folia 正在播放同一首歌：用本机当前歌词
        try {
            const localSong = folium.playback?.getState?.()?.song ?? null;
            if (localSong && trackKeyOf(localSong) === trackKey) {
                const lines = linesFromFolium(folium);
                if (lines.length > 1) {
                    return {
                        key: trackKey,
                        title: String(track.title || ''),
                        artist: String(track.artist || ''),
                        source: 'local',
                        lines,
                    };
                }
            }
        } catch {
            /* ignore */
        }
        return null;
    }

    async function pushLocalLyricsAction() {
        clearControlError();
        const doc = localLyricsForWriteback();
        if (!doc) {
            reportError('no-local-lyrics', '');
            return { ok: false, error: 'no-local-lyrics' };
        }
        try {
            const result = await rpcCall('pushLyrics', doc);
            if (!result || result.ok === false) {
                reportError(result?.error || 'lyrics-failed', result?.message || '');
                return result || { ok: false, error: 'lyrics-failed' };
            }
            runtime.controlError = null;
            toast(tr('control.lyricsPushed', '本机歌词已同步到被控端。'), 'success');
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 回写歌词失败', error);
            reportError('network', String(error?.message || error));
            return { ok: false, error: 'network' };
        }
    }

    async function pushLocalThemeAction() {
        clearControlError();
        const flat = flatThemeFromCurrent(folium);
        if (!flat) {
            reportError('theme-unavailable', '');
            return { ok: false, error: 'theme-unavailable' };
        }
        try {
            const result = await rpcCall('pushTheme', flat);
            if (!result || result.ok === false) {
                reportError(result?.error || 'theme-failed', result?.message || '');
                return result || { ok: false, error: 'theme-failed' };
            }
            runtime.controlError = null;
            toast(tr('control.themePushed', '本机主题已覆盖到被控端。'), 'success');
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 回写主题失败', error);
            reportError('network', String(error?.message || error));
            return { ok: false, error: 'network' };
        }
    }

    async function hostAction(name, ...args) {
        try {
            const result = await rpcCall(name, ...args);
            if (result && typeof result === 'object' && 'running' in result) {
                runtime.hostStatus = result;
                runtime.hostStatusAt = Date.now();
            }
            notify();
            return result;
        } catch (error) {
            log.warn('[Link] 被控端操作 ' + name + ' 失败', error);
            throw error;
        }
    }

    function hostRestoreThemeAction() {
        hostThemeController.release();
        runtime.hostThemeOverride = isHostThemeOverride();
        pushStateSoon(60);
        notify();
    }

    async function localMatchNowAction() {
        clearControlError();
        const status = runtime.control.status;
        const state = status && status.connected ? status.state : null;
        const track = state && state.track ? state.track : null;
        if (!track) return null;
        const trackKey = trackKeyOfState(track);
        if (!trackKey) return null;
        try {
            lyricsMatcher.clear();
        } catch {
            /* ignore */
        }
        runtime.localMatch = { trackKey, status: 'idle', result: null, at: Date.now() };
        startLocalMatch({ ...track, key: trackKey, duration: state.duration }, trackKey);
        runtime.localMatch = { trackKey, status: 'loading', result: null, at: Date.now() };
        syncLyrics();
        notify();
        return true;
    }

    /* ---------------------------------------------------------------- 二维码图片 */
    const looksLikeLink = (text) => {
        const raw = String(text || '').trim();
        if (!raw) return false;
        return /^(https?:|folialite:)/i.test(raw) || raw.includes('#') || /(?:^|[?&])h=/.test(raw);
    };

    async function clearAndDecodeBlob(blob) {
        clearControlError();
        notify();
        try {
            const text = await decodeQrBlob(blob);
            if (!text) {
                reportError('qr-decode', '');
                return;
            }
            await connectLinkAction(text);
        } catch (error) {
            log.warn('[Link] 二维码图片解码失败', error);
            const message = String(error?.message || error);
            reportError(message.includes('qr-decoder') ? 'qr-unavailable' : 'qr-decode', message);
        }
    }

    async function clearAndDecodeUrl(url) {
        clearControlError();
        notify();
        try {
            const text = await decodeQrUrl(url);
            if (!text) {
                reportError('qr-decode', '');
                return;
            }
            await connectLinkAction(text);
        } catch (error) {
            log.warn('[Link] 二维码图片解码失败', error);
            const message = String(error?.message || error);
            reportError(message.includes('qr-decoder') ? 'qr-unavailable' : 'qr-decode', message);
        }
    }

    async function pickQrImageAction() {
        clearControlError();
        if (!folium.ui || typeof folium.ui.pickFile !== 'function') {
            reportError('qr-unavailable', '');
            return;
        }
        let file = null;
        try {
            file = await folium.ui.pickFile({ accept: 'image' });
        } catch (error) {
            log.warn('[Link] 选择二维码图片失败', error);
            reportError('pick-failed', String(error?.message || error));
            return;
        }
        if (!file || !file.url) return;
        await clearAndDecodeUrl(file.url);
    }

    async function pasteQrImageAction() {
        clearControlError();
        try {
            const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
            if (clipboard && typeof clipboard.read === 'function') {
                const items = await clipboard.read();
                for (const item of items || []) {
                    const types = Array.from(item.types || []);
                    const imageType = types.find(type => String(type).startsWith('image/'));
                    if (imageType) {
                        const blob = await item.getType(imageType);
                        await clearAndDecodeBlob(blob);
                        return;
                    }
                }
            }
        } catch (error) {
            log.warn('[Link] 读取剪贴板失败', error);
        }
        reportError('qr-paste', '');
        toast(tr('qr.pasteHint', '按 Ctrl+V 粘贴二维码图片。'), 'info');
    }

    async function onDocumentPaste(event) {
        if (disposed || runtime.role !== 'control') return;
        const clipboard = event.clipboardData || null;
        if (!clipboard) return;
        const items = clipboard.items ? Array.from(clipboard.items) : [];
        const imageItem = items.find(item => item && String(item.type || '').startsWith('image/'));
        if (imageItem) {
            event.preventDefault();
            let blob = null;
            try {
                blob = imageItem.getAsFile ? imageItem.getAsFile() : null;
            } catch {
                blob = null;
            }
            if (blob) {
                await clearAndDecodeBlob(blob);
                return;
            }
        }
        const target = event.target;
        const editable = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
        if (editable) return;
        let text = '';
        try {
            text = clipboard.getData ? clipboard.getData('text/plain') : '';
        } catch {
            text = '';
        }
        if (text && looksLikeLink(text)) {
            event.preventDefault();
            await connectLinkAction(String(text).trim());
        }
    }

    function attachPasteListener() {
        if (pasteAttached || typeof globalThis.document === 'undefined') return;
        try {
            globalThis.document.addEventListener('paste', onDocumentPaste);
            pasteAttached = true;
        } catch {
            /* ignore */
        }
    }

    function detachPasteListener() {
        if (!pasteAttached) return;
        try {
            globalThis.document.removeEventListener('paste', onDocumentPaste);
        } catch {
            /* ignore */
        }
        pasteAttached = false;
    }

    /* -------------------------------------------------------------------- app */

    const app = {
        folium,
        log,
        runtime,
        t: tr,
        tr,
        errorText,
        role: () => runtime.role,
        hostStatus: () => runtime.hostStatus,
        hostStatusAt: () => runtime.hostStatusAt,
        control: () => runtime.control,
        lyricsDisplay: () => runtime.lyricsDisplay,
        controlError: () => runtime.controlError,
        hostThemeOverride: () => runtime.hostThemeOverride,
        getSettings: getValues,
        setSettings: setValues,
        onUpdate: (listener) => {
            if (typeof listener !== 'function') return () => undefined;
            runtime.listeners.add(listener);
            return () => runtime.listeners.delete(listener);
        },
        onRole: (listener) => {
            if (typeof listener !== 'function') return () => undefined;
            runtime.roleListeners.add(listener);
            return () => runtime.roleListeners.delete(listener);
        },
        toast,
        refresh: () => {
            void pollStatus();
            if (runtime.role === 'control') void pollControl();
        },
        setRole: async (role) => {
            const target = role === 'control' ? 'control' : 'host';
            if (runtime.role === target) return;
            try {
                suppressPrefs = true;
                if (section && getValues().role !== target) section.settings.set({ role: target });
            } catch (error) {
                log.warn('[Link] 写入角色设置失败', error);
            } finally {
                suppressPrefs = false;
            }
            await pushPrefs();
            for (let i = 0; i < 12; i += 1) {
                await pollStatus();
                if (runtime.role === target) break;
                await wait(80);
            }
            if (runtime.role === 'control') await pollControl();
            notify();
        },
        // 被控端
        hostAction,
        hostRestoreTheme: hostRestoreThemeAction,
        revokeClient: (id) => hostAction('revokeClient', id),
        acquireHostPanel: () => {
            runtime.hostPanelCount += 1;
            if (runtime.role === 'host') {
                void rpcCall('pairWindow', true).catch(() => undefined);
                void pollStatus();
            }
        },
        releaseHostPanel: () => {
            runtime.hostPanelCount = Math.max(0, runtime.hostPanelCount - 1);
            if (runtime.hostPanelCount === 0) {
                void rpcCall('pairWindow', false).catch(() => undefined);
            }
        },
        // 控制端
        scan: scanAction,
        selectPeer: selectPeerAction,
        connect: connectAction,
        connectLink: connectLinkAction,
        disconnect: disconnectAction,
        controlCmd: controlCmdAction,
        hostStyle: hostStyleAction,
        resetHostStyle: resetHostStyleAction,
        applyLocalStyleToHost: applyLocalStyleToHostAction,
        localLyricsForWriteback,
        pushLocalLyrics: pushLocalLyricsAction,
        pushLocalTheme: pushLocalThemeAction,
        localMatchNow: localMatchNowAction,
        pickQrImage: pickQrImageAction,
        pasteQrImage: pasteQrImageAction,
        reportError,
        setControlError: reportError,
        clearControlError,
        acquireControlPanel: () => {
            runtime.controlPanelCount += 1;
            attachPasteListener();
        },
        releaseControlPanel: () => {
            runtime.controlPanelCount = Math.max(0, runtime.controlPanelCount - 1);
            if (runtime.controlPanelCount === 0) detachPasteListener();
        },
    };

    /* ------------------------------------------------------------ 设置与面板注册 */

    const roleLabel = L('角色', '角色', 'Role', 'Peran', 'Vai trò');
    const sectionLabels = L('Folia 多端同步', 'Folia 多端同步', 'Folia Multi-Sync', 'Folia Multi-Sync', 'Folia Đa Thiết Bị');
    const sectionHandle = folium.registries.settingsSections.register({
        id: 'link',
        label: sectionLabels,
        description: L(
            '电脑和手机互相控制。被控端提供播放、歌词、主题和样式；控制端配对后控制播放，接收或回写内容。仅局域网。',
            '電腦和手機互相控制。被控端提供播放、歌詞、主題和樣式；控制端配對後控制播放，接收或回寫內容。僅區域網路。',
            'Computers and phones control each other. The host shares playback, lyrics, theme and style; the controller pairs, controls playback, and receives or writes back content. LAN only.',
            'Komputer dan ponsel saling mengontrol. Host membagikan pemutaran, lirik, tema, dan gaya; pengontrol melakukan pairing, mengontrol pemutaran, serta menerima atau menulis balik konten. Hanya LAN.',
            'Máy tính và điện thoại điều khiển lẫn nhau. Máy chủ chia sẻ phát nhạc, lời, chủ đề và kiểu; bên điều khiển ghép nối, điều khiển phát nhạc, nhận hoặc ghi lại nội dung. Chỉ trong LAN.',
        ),
        settings: [
            {
                key: 'role',
                type: 'select',
                label: roleLabel,
                description: L('被控端提供内容和二维码；控制端连接被控端。切换会停掉旧角色服务。', '被控端提供內容和 QR Code；控制端連線被控端。切換會停掉舊角色服務。', 'Host provides content and the QR code; controller connects to a host. Switching stops the old role.', 'Host menyediakan konten dan kode QR; pengontrol tersambung ke host. Beralih menghentikan peran lama.', 'Máy chủ cung cấp nội dung và mã QR; bên điều khiển kết nối máy chủ. Đổi vai trò sẽ dừng vai trò cũ.'),
                defaultValue: 'host',
                options: [
                    { value: 'host', label: L('被控端', '被控端', 'Host', 'Host', 'Máy chủ') },
                    { value: 'control', label: L('控制端', '控制端', 'Controller', 'Pengontrol', 'Điều khiển') },
                ],
            },
            {
                key: 'deviceName',
                type: 'text',
                label: L('设备名', '裝置名稱', 'Device name', 'Nama perangkat', 'Tên thiết bị'),
                description: L('显示在发现列表和二维码里，最多 32 字符；留空用主机名。', '顯示在發現列表和 QR Code 裡，最多 32 字元；留空用主機名稱。', 'Shown in discovery and the QR code, up to 32 characters; empty uses the host name.', 'Tampil di daftar penemuan dan kode QR, maksimal 32 karakter; kosong memakai nama host.', 'Hiện trong danh sách tìm thấy và mã QR, tối đa 32 ký tự; để trống dùng tên máy.'),
                defaultValue: '',
                placeholder: 'Folia',
            },
            {
                key: 'acceptLyrics',
                type: 'boolean',
                label: L('控制端：接受歌词', '控制端：接受歌詞', 'Controller: accept host lyrics', 'Pengontrol: terima lirik host', 'Điều khiển: nhận lời từ máy chủ'),
                description: L('开：显示被控端歌词。关：本机联网匹配，不自动回写。', '開：顯示被控端歌詞。關：本機聯網匹配，不自動回寫。', 'On: show host lyrics. Off: match locally online; results are not written back automatically.', 'Aktif: tampilkan lirik host. Nonaktif: cocokkan daring lokal; hasil tidak ditulis balik otomatis.', 'Bật: hiện lời máy chủ. Tắt: tự khớp trực tuyến; kết quả không tự ghi lại.'),
                defaultValue: true,
            },
            {
                key: 'acceptTheme',
                type: 'boolean',
                label: L('控制端：接受主题', '控制端：接受主題', 'Controller: accept host theme', 'Pengontrol: terima tema host', 'Điều khiển: nhận chủ đề từ máy chủ'),
                description: L('开：跟随被控端主题。关：用本机主题，可显式覆盖被控端。', '開：跟隨被控端主題。關：用本機主題，可顯式覆蓋被控端。', 'On: follow the host theme. Off: use the local theme and overlay it on the host if needed.', 'Aktif: ikuti tema host. Nonaktif: pakai tema lokal dan timpakan ke host bila perlu.', 'Bật: theo chủ đề máy chủ. Tắt: dùng chủ đề cục bộ và phủ lên máy chủ nếu cần.'),
                defaultValue: true,
            },
            {
                key: 'acceptStyle',
                type: 'boolean',
                label: L('控制端：同步两端样式', '控制端：同步兩端樣式', 'Controller: sync styles', 'Pengontrol: sinkronkan gaya', 'Điều khiển: đồng bộ kiểu hai bên'),
                description: L('开：两端样式保持一致，本机修改会回写被控端；关：本机样式独立。', '開：兩端樣式保持一致，本機修改會回寫被控端；關：本機樣式獨立。', 'On: both sides keep the same style; local changes write back to the host. Off: local style stays independent.', 'Aktif: gaya kedua sisi sama; perubahan lokal ditulis balik ke host. Nonaktif: gaya lokal mandiri.', 'Bật: kiểu hai bên giống nhau; thay đổi cục bộ ghi lại lên máy chủ. Tắt: kiểu cục bộ độc lập.'),
                defaultValue: false,
            },
            ...EVERY_KEYS.map(item => ({
                key: item.key,
                type: 'boolean',
                label: item.label,
                description: item.hint,
                defaultValue: true,
            })),
            {
                key: 'port',
                type: 'number',
                label: L('被控端端口', '被控端連接埠', 'Host port', 'Port host', 'Cổng máy chủ'),
                description: L('被控端 HTTP 端口（顺延 45871..45880）；UDP 发现 45870。', '被控端 HTTP 連接埠（順延 45871..45880）；UDP 發現 45870。', 'Host HTTP port (45871..45880, auto-increment); UDP discovery 45870.', 'Port HTTP host (45871..45880, naik otomatis); penemuan UDP 45870.', 'Cổng HTTP máy chủ (45871..45880, tự tăng); UDP tìm thấy 45870.'),
                defaultValue: 45871,
                min: 1024,
                max: 65535,
                step: 1,
            },
            {
                key: 'pairCode',
                type: 'text',
                label: L('配对码', '配對碼', 'Pairing code', 'Kode pairing', 'Mã ghép nối'),
                description: L('被控端 6 位配对码（模组写入）。', '被控端 6 位配對碼（模組寫入）。', 'Host 6-digit pairing code (written by the mod).', 'Kode pairing 6 digit host (ditulis mod).', 'Mã ghép nối 6 số của máy chủ (do mod ghi).'),
                defaultValue: '',
            },
            {
                key: 'pairUrl',
                type: 'text',
                label: L('配对链接', '配對連結', 'Pairing link', 'Tautan pairing', 'Liên kết ghép nối'),
                description: L('被控端二维码链接。', '被控端 QR Code 連結。', 'Host QR link.', 'Tautan QR host.', 'Liên kết QR máy chủ.'),
                defaultValue: '',
            },
        ],
        settingsPanel: (container, ctx) => mountLinkPanel(app, section, container, ctx, { surface: 'settings' }),
    });
    section = sectionHandle;
    lastSeenValues = { ...getValues() };

    let panelHandle = null;
    try {
        panelHandle = folium.registries.playerPanelTabs?.register({
            id: 'link',
            label: sectionLabels,
            icon: 'link',
            order: 420,
            mount: (container, ctx) => mountLinkPanel(app, section, container, ctx, { surface: 'player' }),
        });
    } catch (error) {
        log.warn('[Link] 注册播放器面板失败（宿主可能没有 playerPanelTabs）', error);
    }

    /* ------------------------------------------------------------------ 事件订阅 */
    const listen = (type, handler) => {
        if (!folium.events || typeof folium.events.on !== 'function') return false;
        try {
            const off = folium.events.on(type, handler);
            if (typeof off === 'function') disposers.push(off);
            return true;
        } catch (error) {
            log.warn('[Link] 订阅事件失败：' + type, error);
            return false;
        }
    };

    lyricsHookOk = listen('lyrics.transform', onLyricsTransform);
    listen('lyrics.loaded', onLyricsLoaded);
    listen('playback.songChanged', onSongChanged);
    listen('theme.changed', onThemeChanged);
    listen('theme.overrideChanged', onOverrideChanged);
    listen('visualizer.modeChanged', event => onVisualizerEvent('mode', event));
    listen('visualizer.backgroundChanged', event => onVisualizerEvent('background', event));
    listen('visualizer.animationIntensityChanged', event => onVisualizerEvent('intensity', event));
    listen('visualizer.tuningChanged', event => onVisualizerEvent('tuning', event));

    const stopSettings = section.settings.onChange(() => {
        const next = getValues();
        const prev = lastSeenValues || {};
        const changedKeys = Object.keys(next).filter(key => next[key] !== prev[key]);
        lastSeenValues = { ...next };
        // 宿主面板只回写 pairCode/pairUrl 两个展示字段：不触发保存与同步，避免配对码轮换时反复打 prefs。
        const displayOnly = changedKeys.length > 0 && changedKeys.every(key => key === 'pairCode' || key === 'pairUrl');
        if (!suppressPrefs && !displayOnly) void pushPrefs();
        if (runtime.role === 'control') {
            syncControl();
            if (!displayOnly) void pollControl();
        }
        notify();
    });

    /* ---------------------------------------------------------------- 启动/恢复 */
    // 上次停用/崩溃时没来得及恢复的本机样式快照：先恢复，再按当前角色运行。
    try {
        if (readStoredSnapshot() && localVisualizerReady()) {
            const patch = snapshotToPatch(readStoredSnapshot());
            if (patch) {
                styleWriter.applyPatch(patch);
                clearStoredSnapshot();
                log.info('[Link] 已恢复上次遗留的本机样式快照');
            } else {
                clearStoredSnapshot();
            }
        }
    } catch (error) {
        log.warn('[Link] 恢复本机样式快照失败', error);
    }

    const timers = [];
    const everyTimer = (ms, fn) => {
        const timer = unrefTimer(setInterval(fn, ms));
        timers.push(timer);
        return timer;
    };

    void pushPrefs().then(() => pollStatus());
    everyTimer(PUSH_MS, () => { if (runtime.role === 'host') pushState(); });
    everyTimer(QUEUE_CHECK_MS, () => { if (runtime.role === 'host') pushQueue(); });
    everyTimer(QUEUE_CHECK_MS, () => { if (runtime.role === 'host') { pushLyrics(); void checkLyricsAck(); } });
    everyTimer(POLL_MS, () => { if (runtime.role === 'host') void pollCommands(); });
    everyTimer(STATUS_POLL_MS, () => { void pollStatus(); });
    everyTimer(CONTROL_POLL_MS, () => { if (runtime.role === 'control') void pollControl(); });

    pushState();
    pushQueue();
    pushLyrics();

    /* ------------------------------------------------------------------ 清理 */
    const cleanup = () => {
        if (disposed) return;
        disposed = true;
        timers.forEach(timer => clearInterval(timer));
        if (statePushTimer) {
            clearTimeout(statePushTimer);
            statePushTimer = null;
        }
        clearLyricsWait();
        try {
            stopSettings?.();
        } catch {
            /* ignore */
        }
        disposers.forEach((off) => {
            try {
                off?.();
            } catch {
                /* ignore */
            }
        });
        disposers.length = 0;
        // 关闭配对窗口、恢复本机歌词/主题/样式。
        void rpcCall('pairWindow', false).catch(() => undefined);
        if (runtime.role === 'host') {
            clearHostOverrides();
        } else {
            leaveControl('direct');
        }
        try {
            controlThemeController.release();
        } catch {
            /* ignore */
        }
        hostThemeController.dispose();
        controlThemeController.dispose();
        styleWriter.dispose();
        detachPasteListener();
        runtime.listeners.clear();
        runtime.roleListeners.clear();
        if (panelHandle) {
            try {
                panelHandle.unregister?.();
            } catch {
                /* 宿主会在模组停止时自己清掉 */
            }
        }
        if (sectionHandle) {
            try {
                sectionHandle.unregister?.();
            } catch {
                /* ignore */
            }
        }
    };

    if (typeof folium.onDispose === 'function') {
        try {
            folium.onDispose(cleanup);
        } catch {
            /* ignore */
        }
    }
    return cleanup;
}
