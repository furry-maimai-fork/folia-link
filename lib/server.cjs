'use strict';

// lib/server.cjs
// 被控端（host）的局域网 HTTP 服务：监听 0.0.0.0，但只接受局域网/回环来源。
// v2 协议（兼容 v1 字段）：
//   GET  /api/ping         公开：设备身份/是否需要配对/旧 allowControl；带有效 token 时 needsPair=false
//   POST /api/pair         {code, client:{id,name,platform}}（旧 {code} 也收）→ token + host + permissions
//   GET  /api/state        当前快照：曲目/进度/主题/样式/队列版本/歌词版本/权限/能力/在线数
//   GET  /api/queue        完整队列（手机/控制端打开队列时取）
//   GET  /api/lyrics       完整歌词（控制端接受歌词时取）
//   GET  /api/events       快照的 SSE 流（可选通道）
//   POST /api/cmd          {cmd, value}；按命令归组校验权限与能力，拒绝 403/409
//   POST /api/ack          歌词/队列回执（握手）
// 状态由渲染进程（client.mjs）通过 rpc 推上来；命令由渲染进程轮询取走。
// 配对窗口只在被控端面板打开时开启；6 位码一码一设备、5 分钟有效、成功即换码；连错 5 次换码并暂停 1 分钟。
// token 30 天、最多 10 台、同一 client.id 重配替换旧 token、可按设备撤销。

const http = require('http');
const crypto = require('crypto');
const os = require('os');

const { lanAddresses, preferredAddress, isPrivateAddress } = require('./netInfo.cjs');
const { buildLinkUrl } = require('./pairLink.cjs');

const DEFAULT_PORT = 45871;
const PORT_TRIES = 10;
const CODE_TTL_MS = 5 * 60 * 1000;
/** 连续猜错几次就换码并暂停配对；6 位码只有 100 万种，不能无限猜。 */
const PAIR_MAX_FAILURES = 5;
const PAIR_BLOCK_MS = 60 * 1000;
/** 打开被控端面板后，配对窗口保持这么久；面板关掉也会立刻关窗口。 */
const PAIR_WINDOW_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOKENS = 10;
const MAX_COMMANDS = 200;
/** 一份歌词最多收多少行/每行多少词：再长的歌词手机也画不完，避免一次推几百 KB 的异常数据。 */
const MAX_LYRICS_LINES = 2000;
const MAX_BODY = 64 * 1024;
const BROADCAST_MIN_MS = 150;
const HEARTBEAT_MS = 15000;
/** 10 秒内有过请求就算「在线」（手机/控制端是轮询，不看 SSE 连接数）。 */
const CLIENT_TTL_MS = 10000;
const DEFAULT_VERSION = '0.3.0';

/** 权限组：命令 → 权限键；旧 allowControl = allowTransport && allowVolume && allowQueue。 */
const PERMISSION_KEYS = ['allowTransport', 'allowVolume', 'allowQueue', 'allowLyrics', 'allowTheme', 'allowStyle', 'allowPair'];
const GROUP_PERMISSION = {
    transport: 'allowTransport',
    volume: 'allowVolume',
    queue: 'allowQueue',
    lyrics: 'allowLyrics',
    theme: 'allowTheme',
    style: 'allowStyle',
};
const COMMAND_GROUPS = {
    play: 'transport',
    pause: 'transport',
    toggle: 'transport',
    next: 'transport',
    prev: 'transport',
    seek: 'transport',
    seekLyric: 'transport',
    loop: 'transport',
    like: 'transport',
    volume: 'volume',
    mute: 'volume',
    playIndex: 'queue',
    shuffle: 'queue',
    setLyrics: 'lyrics',
    clearLyrics: 'lyrics',
    setTheme: 'theme',
    setStyle: 'style',
    setBackground: 'style',
    setIntensity: 'style',
    setTuning: 'style',
    resetStyle: 'style',
    applyStyle: 'style',
};
/** 命令 → 能力位；能力为 false 时服务端返回 409（宿主说它做不到，例如 Android 没有 loop/like）。 */
const COMMAND_CAPABILITY = {
    play: 'transport',
    pause: 'transport',
    toggle: 'transport',
    next: 'transport',
    prev: 'transport',
    seek: 'seek',
    seekLyric: 'seek',
    loop: 'loop',
    like: 'like',
    volume: 'volume',
    mute: 'volume',
    playIndex: 'queuePlayIndex',
    shuffle: 'queueShuffle',
    setLyrics: 'lyricsWrite',
    clearLyrics: 'lyricsWrite',
    setTheme: 'themeWrite',
    setStyle: 'styleWrite',
    setBackground: 'styleWrite',
    setIntensity: 'styleWrite',
    setTuning: 'styleWrite',
    resetStyle: 'styleWrite',
    applyStyle: 'styleWrite',
};
const CAPABILITY_KEYS = ['transport', 'seek', 'volume', 'loop', 'like', 'queuePlayIndex', 'queueShuffle', 'styleWrite', 'themeWrite', 'lyricsWrite'];

/** 稳定序列化：对象键排序后再比较，避免同一份内容因键顺序不同被当成「变了」。 */
const stableStringify = (value) => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
};

const randomCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const randomToken = () => crypto.randomBytes(18).toString('hex');

const cleanClient = (value) => {
    const source = value && typeof value === 'object' ? value : {};
    return {
        id: String(source.id ?? '').trim().slice(0, 64),
        name: String(source.name ?? '').trim().slice(0, 32),
        platform: String(source.platform ?? '').trim().slice(0, 24),
    };
};

const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
    });
    res.end(text);
};

/**
 * @param {{
 *   log: {info: Function, warn: Function, error: Function},
 *   getPrefs: () => Record<string, any>,
 *   getIdentity?: () => {id: string, name: string, platform?: string, version?: string},
 *   store?: {get: (key: string) => Promise<unknown>, set: (key: string, value: unknown) => Promise<void>},
 * }} options
 */
const createLinkServer = ({ log, getPrefs, getIdentity = null, store = null }) => {
    let server = null;
    let port = 0;
    let startedAt = 0;
    let code = randomCode();
    let codeIssuedAt = Date.now();
    /** token → {at, client:{id,name,platform}} */
    let tokens = new Map();
    let saveTimer = null;
    let broadcastTimer = null;
    let lastBroadcastAt = 0;
    let heartbeatTimer = null;
    let tokensLoaded = false;

    /** @type {Record<string, any> | null} */
    let state = null;
    let capabilities = Object.fromEntries(CAPABILITY_KEYS.map(key => [key, true]));
    let rev = 0;
    /** 完整队列只在变化时才推上来，控制端打开队列页才来取。 */
    let queue = null;
    let queueRev = 0;
    /** 电脑上正在显示的歌词（整份），换歌或歌词变了才推。 */
    let lyrics = null;
    let lyricsRev = 0;
    /** 样式/主题版本：只有内容变化才递增（避免每次 750ms 快照都让控制端重放）。 */
    let styleRev = 0;
    let themeRev = 0;
    let lastStyleKey;
    let lastThemeKey;
    const commands = [];
    let commandSeq = 0;
    const sseClients = new Set();
    const stats = { commands: 0, lastClientAt: 0 };
    /** token → 最后一次请求时间，用来算「在线」。 */
    const seen = new Map();
    /** 连续猜错次数、封禁截止时间、配对窗口截止时间。 */
    let pairFailures = 0;
    let pairBlockedUntil = 0;
    let pairWindowUntil = 0;
    /** 控制端回执版本（握手）。 */
    let lyricsAckedRev = 0;
    let queueAckedRev = 0;
    let lastAckAt = 0;

    const identity = () => {
        let custom = null;
        try {
            custom = typeof getIdentity === 'function' ? getIdentity() : null;
        } catch {
            custom = null;
        }
        if (custom && typeof custom === 'object') {
            return {
                id: String(custom.id || 'host'),
                name: String(custom.name || 'Folia').slice(0, 32),
                platform: String(custom.platform || process.platform),
                version: String(custom.version || DEFAULT_VERSION),
            };
        }
        const raw = getPrefs() || {};
        let name = String(raw.deviceName || '').trim();
        if (!name) {
            try {
                name = os.hostname() || 'Folia';
            } catch {
                name = 'Folia';
            }
        }
        return {
            id: String(raw.deviceId || 'host'),
            name: name.slice(0, 32),
            platform: String(raw.platform || process.platform),
            version: String(raw.version || DEFAULT_VERSION),
        };
    };

    const pairWindowOpen = () => Date.now() < pairWindowUntil;
    const setPairWindow = (open) => {
        pairWindowUntil = open ? Date.now() + PAIR_WINDOW_MS : 0;
        return pairWindowOpen();
    };

    /** 权限：新字段优先；旧 allowControl 迁移为写权限组，避免升级后反而放开。 */
    const permissions = () => {
        const raw = getPrefs() || {};
        const legacy = raw.allowControl !== false;
        const pick = (key) => (raw[key] === undefined ? legacy : raw[key] !== false);
        return {
            allowTransport: pick('allowTransport'),
            allowVolume: pick('allowVolume'),
            allowQueue: pick('allowQueue'),
            allowLyrics: pick('allowLyrics'),
            allowTheme: pick('allowTheme'),
            allowStyle: pick('allowStyle'),
            allowPair: raw.allowPair !== false,
        };
    };

    const prefs = () => {
        const raw = getPrefs() || {};
        const perms = permissions();
        return {
            ...perms,
            allowControl: perms.allowTransport && perms.allowVolume && perms.allowQueue,
            port: Number(raw.port) > 1024 ? Math.round(Number(raw.port)) : DEFAULT_PORT,
        };
    };

    /* ------------------------------------------------------------ token 存储 */

    const persistTokens = () => {
        if (!store) return;
        const list = Array.from(tokens.entries())
            .map(([token, meta]) => ({ token, at: meta.at, client: meta.client || cleanClient(null) }))
            .sort((a, b) => b.at - a.at)
            .slice(0, MAX_TOKENS);
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            Promise.resolve(store.set('tokens', list)).catch(error => log.warn('[Link] 保存配对 token 失败', error));
        }, 400);
        saveTimer.unref?.();
    };

    const loadTokens = async () => {
        if (tokensLoaded || !store) return;
        tokensLoaded = true;
        try {
            const list = await store.get('tokens');
            if (!Array.isArray(list)) return;
            const now = Date.now();
            list.forEach((entry) => {
                if (!entry || typeof entry.token !== 'string' || !entry.token) return;
                if (now - Number(entry.at || 0) > TOKEN_TTL_MS) return;
                tokens.set(entry.token, { at: Number(entry.at) || now, client: cleanClient(entry.client) });
            });
            while (tokens.size > MAX_TOKENS) {
                const oldest = Array.from(tokens.entries()).sort((a, b) => a[1].at - b[1].at)[0];
                if (!oldest) break;
                tokens.delete(oldest[0]);
            }
        } catch (error) {
            log.warn('[Link] 读取配对 token 失败', error);
        }
    };

    const dropExpiredTokens = () => {
        const now = Date.now();
        let changed = false;
        for (const [token, meta] of tokens) {
            if (now - Number(meta.at || 0) > TOKEN_TTL_MS) {
                tokens.delete(token);
                seen.delete(token);
                changed = true;
            }
        }
        return changed;
    };

    /** 当前有效的配对地址（旧式 http 链接，保留兼容）。 */
    const pairUrl = () => {
        const host = preferredAddress().address;
        const portNow = port || prefs().port;
        return 'http://' + host + ':' + portNow + '/?c=' + code;
    };

    /**
     * 二维码内容 v2：https://dl.folia-ce.cn/#v=2&h=<ip>&p=<port>&c=<6位码>&n=<name>&d=<deviceId>&r=host
     * 参数放 # 片段：浏览器打开下载页时不会把局域网 IP、配对码和电脑名发给网站服务器；码里不放 token。
     */
    const linkUrl = () => {
        const info = identity();
        return buildLinkUrl({
            host: preferredAddress().address,
            port: port || prefs().port,
            code,
            name: info.name,
            deviceId: info.id,
            role: 'host',
        });
    };

    const onlineTokens = () => {
        const now = Date.now();
        const result = [];
        for (const [token, meta] of tokens) {
            const lastSeen = seen.get(token) || 0;
            if (now - lastSeen <= CLIENT_TTL_MS) result.push({ token, meta, lastSeen });
        }
        return result;
    };

    const clientList = () => {
        const now = Date.now();
        const entries = [];
        for (const [token, meta] of tokens) {
            const lastSeen = seen.get(token) || 0;
            const client = meta.client || cleanClient(null);
            entries.push({
                id: client.id || '',
                name: client.name || '',
                platform: client.platform || '',
                online: now - lastSeen <= CLIENT_TTL_MS,
                lastSeen,
                at: meta.at || 0,
                token: token.slice(0, 6),
            });
        }
        entries.sort((a, b) => Number(b.online) - Number(a.online) || b.at - a.at);
        return entries;
    };

    const onlineClients = () => {
        const active = onlineTokens().length;
        return Math.max(active, sseClients.size);
    };

    const status = () => {
        const info = identity();
        const perms = permissions();
        const currentPort = port || 0;
        return {
            running: Boolean(server && server.listening),
            port,
            role: 'host',
            id: info.id,
            name: info.name,
            platform: info.platform,
            version: info.version,
            device: info,
            code,
            codeExpiresInMs: Math.max(0, CODE_TTL_MS - (Date.now() - codeIssuedAt)),
            pairUrl: currentPort ? pairUrl() : '',
            linkUrl: currentPort ? linkUrl() : '',
            addresses: lanAddresses().map(entry => entry.address),
            paired: tokens.size,
            clients: onlineClients(),
            clientList: clientList(),
            allowControl: perms.allowTransport && perms.allowVolume && perms.allowQueue,
            allowPair: perms.allowPair,
            permissions: perms,
            commands: stats.commands,
            pairWindowOpen: pairWindowOpen(),
            pairWindowUntil,
            pairBlockedUntil,
            capabilities: { ...capabilities },
            styleRev,
            themeRev,
        };
    };

    const rotateCode = () => {
        code = randomCode();
        codeIssuedAt = Date.now();
        return code;
    };

    /** 校验 token；有效时记下最近请求时间并返回 token 字符串，否则返回 ''。 */
    const authorized = (req, url) => {
        if (tokens.size === 0) return '';
        const header = req.headers['x-folia-token'];
        const candidate = (typeof header === 'string' && header) || url.searchParams.get('t') || '';
        if (!candidate || !tokens.has(candidate)) return '';
        const now = Date.now();
        const meta = tokens.get(candidate);
        if (meta && now - Number(meta.at || 0) > TOKEN_TTL_MS) {
            tokens.delete(candidate);
            seen.delete(candidate);
            persistTokens();
            return '';
        }
        seen.set(candidate, now);
        if (seen.size > 32) {
            for (const [key, at] of seen) {
                if (now - at > CLIENT_TTL_MS) seen.delete(key);
            }
        }
        return candidate;
    };

    /* ------------------------------------------------------------------ SSE */

    const writeEvent = (res, payload) => {
        try {
            res.write('data: ' + JSON.stringify(payload) + '\n\n');
            return true;
        } catch {
            return false;
        }
    };

    const queuePayload = () => (queue
        ? { rev: queueRev, index: queue.currentIndex, kind: queue.kind, items: queue.items }
        : { rev: queueRev, index: -1, kind: 'queue', items: [] });

    const lyricsPayload = () => (lyrics
        ? { rev: lyricsRev, key: lyrics.key, title: lyrics.title, artist: lyrics.artist, source: lyrics.source, lines: lyrics.lines }
        : { rev: lyricsRev, key: '', title: '', artist: '', source: '', lines: [] });

    const snapshotPayload = () => {
        const now = Date.now();
        const info = identity();
        const perms = permissions();
        const merged = { ...(state || {}) };
        const queueMeta = {
            rev: queueRev,
            length: queue ? queue.items.length : 0,
            index: queue ? Number(queue.currentIndex) : -1,
            kind: queue ? String(queue.kind || 'queue') : 'queue',
        };
        const lyricsMeta = {
            rev: lyricsRev,
            lines: lyrics ? lyrics.lines.length : 0,
            key: lyrics ? String(lyrics.key ?? '') : '',
            title: lyrics ? String(lyrics.title ?? '') : '',
            artist: lyrics ? String(lyrics.artist ?? '') : '',
            source: lyrics ? String(lyrics.source ?? '') : '',
        };
        return {
            ...merged,
            // 下面这些字段由服务端统一给出，避免旧渲染端推上来的同名字段覆盖协议字段。
            proto: 2,
            rev,
            now,
            stale: state ? now - Number(state.at || 0) > 6000 : true,
            host: { id: info.id, name: info.name, platform: info.platform, version: info.version },
            permissions: perms,
            capabilities: { ...capabilities },
            track: merged.track ?? null,
            theme: merged.theme ?? null,
            themeRev,
            styles: merged.styles ?? null,
            styleRev,
            queue: queueMeta,
            lyrics: lyricsMeta,
            clients: { online: onlineClients() },
        };
    };

    const broadcast = (force = false) => {
        const now = Date.now();
        if (!force && now - lastBroadcastAt < BROADCAST_MIN_MS) {
            if (!broadcastTimer) {
                broadcastTimer = setTimeout(() => {
                    broadcastTimer = null;
                    broadcast(true);
                }, BROADCAST_MIN_MS);
                broadcastTimer.unref?.();
            }
            return;
        }
        lastBroadcastAt = now;
        if (sseClients.size === 0) return;
        const payload = snapshotPayload();
        sseClients.forEach((res) => {
            if (!writeEvent(res, payload)) sseClients.delete(res);
        });
    };

    const normalizeCapabilities = (value) => {
        const next = Object.fromEntries(CAPABILITY_KEYS.map(key => [key, true]));
        if (value && typeof value === 'object') {
            CAPABILITY_KEYS.forEach((key) => {
                if (typeof value[key] === 'boolean') next[key] = value[key];
            });
        }
        return next;
    };

    /** 客户端推上来的新快照。rev 只增；styleRev/themeRev 仅内容变化时加一。 */
    const setState = (next) => {
        if (!next || typeof next !== 'object') return;
        // 统一以标准化后的 styles/theme 做内容比较，避免 undefined 与空对象反复抖动。
        const styles = next.styles && typeof next.styles === 'object' ? next.styles : null;
        const theme = next.theme && typeof next.theme === 'object' ? next.theme : null;
        const styleKey = styles ? stableStringify({ mode: styles.mode, background: styles.background, intensity: styles.intensity, tuningValues: styles.tuningValues || {} }) : null;
        const themeKey = theme ? stableStringify(theme) : null;
        if (styleKey !== lastStyleKey) {
            if (lastStyleKey !== undefined || styleKey !== null) styleRev += 1;
            lastStyleKey = styleKey;
        }
        if (themeKey !== lastThemeKey) {
            if (lastThemeKey !== undefined || themeKey !== null) themeRev += 1;
            lastThemeKey = themeKey;
        }
        capabilities = normalizeCapabilities(next.capabilities);
        state = { ...next, styles, theme };
        rev += 1;
        broadcast();
    };

    /** 完整队列。客户端只在队列或当前曲变化时推一次，这里存着等控制端来取。 */
    const setQueue = (next) => {
        if (!next || typeof next !== 'object' || !Array.isArray(next.items)) return;
        queue = {
            items: next.items.map((item, index) => {
                const entry = {
                    index: Number(item?.i ?? item?.index ?? index),
                    title: String(item?.t ?? item?.title ?? ''),
                    artist: String(item?.a ?? item?.artist ?? ''),
                };
                const key = String(item?.k ?? item?.key ?? '');
                if (key) entry.key = key;
                return entry;
            }),
            currentIndex: Number(next.currentIndex ?? next.index ?? -1),
            kind: String(next.kind ?? 'queue'),
        };
        queueRev += 1;
        log.info('[Link] 队列已更新：' + queue.items.length + ' 首，当前第 ' + (queue.currentIndex + 1) + ' 首');
        broadcast();
    };

    /** 控制端收到歌词/队列后回执：渲染进程据此判断要不要重推（握手）。 */
    const ack = (kind, value) => {
        const revNumber = Number(value) || 0;
        if (kind === 'lyrics') lyricsAckedRev = Math.max(lyricsAckedRev, revNumber);
        else if (kind === 'queue') queueAckedRev = Math.max(queueAckedRev, revNumber);
        else return false;
        lastAckAt = Date.now();
        return true;
    };

    const ackState = () => ({
        lyrics: lyricsAckedRev,
        queue: queueAckedRev,
        lyricsRev,
        queueRev,
        at: lastAckAt,
    });

    /**
     * 电脑上正在显示的歌词（整份）。手机/控制端不再按歌名猜：电脑屏幕上是什么就发什么，逐字时间一并给。
     */
    const setLyrics = (next) => {
        if (!next || typeof next !== 'object' || !Array.isArray(next.lines)) return;
        lyrics = {
            key: String(next.key ?? ''),
            title: String(next.title ?? ''),
            artist: String(next.artist ?? ''),
            source: String(next.source ?? ''),
            lines: next.lines.slice(0, MAX_LYRICS_LINES).map((line) => {
                const words = Array.isArray(line?.w) ? line.w.slice(0, 400) : [];
                return {
                    s: Number(line?.s ?? 0),
                    e: Number(line?.e ?? 0),
                    t: String(line?.t ?? ''),
                    tr: String(line?.tr ?? ''),
                    ro: String(line?.ro ?? ''),
                    w: words.map(word => ({
                        t: String(word?.t ?? ''),
                        s: Number(word?.s ?? 0),
                        e: Number(word?.e ?? 0),
                    })),
                };
            }),
        };
        lyricsRev += 1;
        log.info('[Link] 歌词已更新：' + lyrics.lines.length + ' 行（' + (lyrics.source || '未知来源') + '）');
        broadcast();
        return lyricsRev;
    };

    const commandError = (code, extra) => {
        const error = new Error(extra?.message || code);
        Object.assign(error, { code }, extra || {});
        return error;
    };

    /* ------------------------------------------------------------- 命令队列 */

    const pushCommand = (cmd, value) => {
        const name = String(cmd || '');
        const group = COMMAND_GROUPS[name];
        if (!group) throw commandError('unsupported', { cmd: name, message: 'unsupported command: ' + (name || '(empty)') });
        const perms = permissions();
        if (!perms[GROUP_PERMISSION[group]]) {
            throw commandError('permission', { cmd: name, permission: group, message: 'permission denied: ' + group });
        }
        const capability = COMMAND_CAPABILITY[name];
        if (capability && capabilities[capability] === false) {
            throw commandError('unsupported', { cmd: name, capability, message: 'capability not supported: ' + capability });
        }
        commandSeq += 1;
        commands.push({ seq: commandSeq, cmd: name, value, at: Date.now() });
        while (commands.length > MAX_COMMANDS) commands.shift();
        stats.commands += 1;
        log.info('[Link] 控制命令 ' + name + (value === undefined ? '' : ' (' + JSON.stringify(value).slice(0, 240) + ')'));
        return commandSeq;
    };

    const takeCommands = (since) => {
        const from = Number(since) || 0;
        return commands.filter(entry => entry.seq > from);
    };

    /* ---------------------------------------------------------------- 请求处理 */

    const readBody = (req) => new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY) {
                reject(new Error('body-too-large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });

    const pairError = (statusCode, code, extra = {}) => ({ statusCode, body: { error: code, ...extra } });

    const handlePair = async (req) => {
        const perms = permissions();
        if (!perms.allowPair) return pairError(403, 'pairing-closed');
        if (Date.now() < pairBlockedUntil) return pairError(429, 'pair-blocked', { retryAfterMs: pairBlockedUntil - Date.now() });
        // 配对窗口只在被控端面板打开时开着：平时 /api/pair 直接拒绝，别人就算知道端口也只能等用户打开面板的那几分钟。
        if (!pairWindowOpen()) return pairError(403, 'pair-window-closed');
        let body = {};
        try {
            body = JSON.parse(await readBody(req) || '{}');
        } catch {
            return pairError(400, 'bad-json');
        }
        const given = String(body.code || '').replace(/\D/g, '');
        const client = cleanClient(body.client);
        if (Date.now() - codeIssuedAt > CODE_TTL_MS) {
            rotateCode();
            return pairError(403, 'code-expired');
        }
        if (!given || given !== code) {
            pairFailures += 1;
            if (pairFailures >= PAIR_MAX_FAILURES) {
                // 连续猜错：立刻换码并暂停配对，避免 6 位码在有效期内被穷举。
                pairFailures = 0;
                pairBlockedUntil = Date.now() + PAIR_BLOCK_MS;
                rotateCode();
                log.warn('[Link] 配对码连续猜错，已换码并暂停配对 1 分钟');
                return pairError(429, 'pair-blocked', { retryAfterMs: PAIR_BLOCK_MS });
            }
            return pairError(403, 'code-mismatch', { failures: pairFailures });
        }
        pairFailures = 0;
        pairBlockedUntil = 0;
        // 同一台设备重配：替换旧 token（一台设备一个有效 token）；匿名旧客户端则各发各的。
        if (client.id) {
            for (const [token, meta] of tokens) {
                if (meta.client && meta.client.id === client.id) {
                    tokens.delete(token);
                    seen.delete(token);
                }
            }
        }
        const token = randomToken();
        tokens.set(token, { at: Date.now(), client });
        while (tokens.size > MAX_TOKENS) {
            const oldest = Array.from(tokens.entries()).sort((a, b) => a[1].at - b[1].at)[0];
            if (!oldest) break;
            tokens.delete(oldest[0]);
            seen.delete(oldest[0]);
        }
        // 换一次码：一个码只配对一台设备，截图外泄也不至于被反复使用。
        rotateCode();
        persistTokens();
        const info = identity();
        log.info('[Link] 已配对一台设备' + (client.name ? '：' + client.name : '') + (client.platform ? '（' + client.platform + '）' : ''));
        return {
            statusCode: 200,
            body: {
                ok: true,
                token,
                host: { id: info.id, name: info.name },
                permissions: permissions(),
                proto: 2,
                now: Date.now(),
            },
        };
    };

    const handle = async (req, res) => {
        // 绑的是 0.0.0.0：只接受局域网/回环来源，公网地址直接挡掉。
        if (!isPrivateAddress(req.socket.remoteAddress)) {
            json(res, 403, { error: 'not-lan' });
            return;
        }
        const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
        const route = url.pathname;
        stats.lastClientAt = Date.now();

        if (route === '/api/ping') {
            const token = authorized(req, url);
            const info = identity();
            const perms = permissions();
            json(res, 200, {
                ok: true,
                app: 'folia-link',
                product: 'folia-sync',
                proto: 2,
                id: info.id,
                name: info.name,
                platform: info.platform,
                version: info.version,
                needsPair: !token,
                allowPair: perms.allowPair,
                allowControl: perms.allowTransport && perms.allowVolume && perms.allowQueue,
                pairWindowOpen: pairWindowOpen(),
                pairBlockedUntil,
                now: Date.now(),
            });
            return;
        }

        if (route === '/api/pair' && req.method === 'POST') {
            const result = await handlePair(req);
            json(res, result.statusCode, result.body);
            return;
        }

        if (route === '/api/state') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            json(res, 200, snapshotPayload());
            return;
        }

        if (route === '/api/events') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store',
                connection: 'keep-alive',
                'x-accel-buffering': 'no',
            });
            res.write('retry: 3000\n\n');
            sseClients.add(res);
            writeEvent(res, snapshotPayload());
            const drop = () => sseClients.delete(res);
            req.on('close', drop);
            req.on('error', drop);
            return;
        }

        if (route === '/api/cmd' && req.method === 'POST') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            let body = {};
            try {
                body = JSON.parse(await readBody(req) || '{}');
            } catch {
                json(res, 400, { error: 'bad-json' });
                return;
            }
            try {
                const seq = pushCommand(body.cmd, body.value);
                json(res, 200, { ok: true, seq });
            } catch (error) {
                if (error?.code === 'permission') {
                    json(res, 403, { error: 'permission', permission: error.permission, cmd: error.cmd, message: error.message });
                } else if (error?.code === 'unsupported') {
                    json(res, 409, {
                        error: 'unsupported',
                        ...(error.capability ? { capability: error.capability } : {}),
                        cmd: error.cmd,
                        message: error.message,
                    });
                } else {
                    json(res, 500, { error: 'internal' });
                    log.warn('[Link] 命令入队失败', error);
                }
            }
            return;
        }

        if (route === '/api/queue') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            json(res, 200, queuePayload());
            return;
        }

        if (route === '/api/lyrics') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            json(res, 200, lyricsPayload());
            return;
        }

        if (route === '/api/ack' && req.method === 'POST') {
            if (!authorized(req, url)) {
                json(res, 401, { error: 'token' });
                return;
            }
            let body = {};
            try {
                body = JSON.parse(await readBody(req) || '{}');
            } catch {
                json(res, 400, { error: 'bad-json' });
                return;
            }
            const ok = ack(String(body.kind || ''), body.rev);
            json(res, ok ? 200 : 400, { ok });
            return;
        }

        if (route === '/api/handoff') {
            // 流转播放：还没实现。先回一个明确的 501，调用方据此隐藏入口。
            json(res, 501, { error: 'not-implemented' });
            return;
        }

        json(res, 404, { error: 'not-found' });
    };

    /* ------------------------------------------------------------- 生命周期 */

    const listen = (wantedPort) => new Promise((resolve, reject) => {
        const attempt = (attemptPort, left) => {
            const candidate = http.createServer((req, res) => {
                handle(req, res).catch((error) => {
                    log.warn('[Link] 请求处理失败', error);
                    if (!res.headersSent) json(res, 500, { error: 'internal' });
                });
            });
            candidate.on('error', (error) => {
                if (error && error.code === 'EADDRINUSE' && left > 0) {
                    attempt(attemptPort + 1, left - 1);
                    return;
                }
                reject(error);
            });
            candidate.listen(attemptPort, '0.0.0.0', () => {
                server = candidate;
                port = attemptPort;
                resolve(port);
            });
        };
        attempt(wantedPort, PORT_TRIES);
    });

    const resetSessionData = () => {
        state = null;
        capabilities = Object.fromEntries(CAPABILITY_KEYS.map(key => [key, true]));
        rev = 0;
        queue = null;
        queueRev = 0;
        lyrics = null;
        lyricsRev = 0;
        styleRev = 0;
        themeRev = 0;
        lastStyleKey = undefined;
        lastThemeKey = undefined;
        commands.length = 0;
        lyricsAckedRev = 0;
        queueAckedRev = 0;
        lastAckAt = 0;
        seen.clear();
        stats.lastClientAt = 0;
    };

    const start = async () => {
        if (server) return status();
        await loadTokens();
        dropExpiredTokens();
        const wanted = prefs().port;
        try {
            await listen(wanted);
        } catch (error) {
            log.error('[Link] 局域网服务启动失败', error);
            throw error;
        }
        startedAt = Date.now();
        rotateCode();
        setPairWindow(false);
        heartbeatTimer = setInterval(() => {
            sseClients.forEach((res) => {
                try {
                    res.write(': ping\n\n');
                } catch {
                    sseClients.delete(res);
                }
            });
        }, HEARTBEAT_MS);
        heartbeatTimer.unref?.();
        log.info('[Link] 局域网服务已启动：' + pairUrl());
        return status();
    };

    const stop = async () => {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (broadcastTimer) clearTimeout(broadcastTimer);
        if (saveTimer) clearTimeout(saveTimer);
        heartbeatTimer = null;
        broadcastTimer = null;
        saveTimer = null;
        sseClients.forEach((res) => {
            try {
                res.end();
            } catch {
                /* 关掉就算了 */
            }
        });
        sseClients.clear();
        pairWindowUntil = 0;
        const closing = server;
        server = null;
        port = 0;
        startedAt = 0;
        if (closing) {
            await new Promise((resolve) => {
                closing.close(() => resolve());
                // 长连接会挡住 close：最多等 1 秒就连同连接一起断掉。
                setTimeout(resolve, 1000).unref?.();
                closing.closeAllConnections?.();
            });
        }
        resetSessionData();
        log.info('[Link] 局域网服务已停止');
    };

    const revokeAll = () => {
        tokens.clear();
        seen.clear();
        persistTokens();
        rotateCode();
        log.info('[Link] 已清掉所有配对');
        return { ok: true };
    };

    /** 按设备撤销：删掉该 client.id 的全部 token。 */
    const revokeClient = (clientId) => {
        const id = String(clientId || '');
        let removed = 0;
        if (id) {
            for (const [token, meta] of tokens) {
                if (meta.client && meta.client.id === id) {
                    tokens.delete(token);
                    seen.delete(token);
                    removed += 1;
                }
            }
        }
        if (removed > 0) {
            persistTokens();
            log.info('[Link] 已撤销设备 ' + id + ' 的配对（' + removed + ' 个 token）');
        }
        return { ok: true, removed };
    };

    const startInfo = () => ({ startedAt, running: Boolean(server && server.listening) });

    return {
        start,
        stop,
        status,
        identity,
        permissions,
        setState,
        setQueue,
        setLyrics,
        setPairWindow,
        ack,
        ackState,
        pushCommand,
        takeCommands,
        rotateCode,
        revokeAll,
        revokeClient,
        clientList,
        startInfo,
        getState: () => state,
        prefs,
        linkUrl: () => linkUrl(),
        pairUrl: () => pairUrl(),
    };
};

module.exports = { createLinkServer, COMMAND_GROUPS, PERMISSION_KEYS, GROUP_PERMISSION, COMMAND_CAPABILITY };
