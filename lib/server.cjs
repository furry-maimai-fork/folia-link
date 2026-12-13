'use strict';

// lib/server.cjs
// 联动服务端：监听 0.0.0.0，但只接受局域网/回环来源；只给 App 用，不提供任何网页界面。
// 配对窗口只在电脑设置面板打开时开启，连续猜错会换码并暂停。
//   GET  /api/ping         是否需要配对
//   POST /api/pair         用设置页上的 6 位码换一个长期 token
//   GET  /api/state        当前快照（曲目/进度/播放态/队列版本）
//   GET  /api/queue        完整队列（手机上「队列」页用，只在版本变化时取）
//   GET  /api/events       快照的 SSE 流
//   POST /api/cmd          下一条命令，进队列等客户端取走
// 状态由客户端（渲染进程）通过 rpc 推上来，命令队列由客户端轮询取走——主进程不需要能主动调渲染进程，
// 这一条让整个模组在 1.x 宿主上也能跑。

const http = require('http');
const crypto = require('crypto');
const os = require('os');

const { lanAddresses, preferredAddress } = require('./netInfo.cjs');

const DEFAULT_PORT = 45871;
const PORT_TRIES = 10;
const CODE_TTL_MS = 5 * 60 * 1000;
/** 连续猜错几次就换码并暂停配对；6 位码只有 100 万种，不能无限猜。 */
const PAIR_MAX_FAILURES = 5;
const PAIR_BLOCK_MS = 60 * 1000;
/** 打开设置面板后，配对窗口保持这么久；面板关掉也会立刻关窗口。 */
const PAIR_WINDOW_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOKENS = 10;
const MAX_COMMANDS = 200;
/** 一份歌词最多收多少行/每行多少词：再长的歌词手机也画不完，避免一次推几百 KB 的异常数据。 */
const MAX_LYRICS_LINES = 2000;
const MAX_BODY = 64 * 1024;
const BROADCAST_MIN_MS = 150;
const HEARTBEAT_MS = 15000;
/** 10 秒内有过请求就算「在线」（手机是轮询，不看 SSE 连接数）。 */
const CLIENT_TTL_MS = 10000;
/**
 * 手机 App 的下载页，同时也是配对链接的域名。
 *
 * 二维码只编这一条 https 链接：手机装了 App 且链路验证通过就是 App Link 直接进 App 配对，
 * 没装就是浏览器打开这个页面下载。参数只带局域网地址、端口、一次性配对码和电脑名。
 */
const LINK_ORIGIN = 'https://dl.folia-ce.cn';

const randomCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const randomToken = () => crypto.randomBytes(18).toString('hex');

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
 * 只接受局域网/回环地址的连接。
 *
 * 服务绑在 0.0.0.0 上（多网卡、热点切换都能用），但电脑有公网 IP 或做了端口转发时，
 * 端口会露到公网；所以在请求入口按来源地址挡掉，写明「只监听局域网」才不会名不副实。
 */
const isPrivateAddress = (address) => {
    const value = String(address || '').trim();
    if (!value) return false;
    const ipv4 = value.startsWith('::ffff:') ? value.slice(7) : value;
    if (ipv4 === '::1') return true;
    if (ipv4.includes(':')) {
        const head = ipv4.toLowerCase();
        // fc00::/7（唯一本地）与 fe80::/10（链路本地）。
        return head.startsWith('fc') || head.startsWith('fd') || /^fe[89ab]/.test(head);
    }
    const parts = ipv4.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    return parts[0] === 10
        || parts[0] === 127
        || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
        || (parts[0] === 192 && parts[1] === 168)
        || (parts[0] === 169 && parts[1] === 254);
};

/**
 * @param {{
 *   log: {info: Function, warn: Function, error: Function},
 *   getPrefs: () => {allowControl: boolean, allowPair: boolean, port: number},
 *   store?: {get: (key: string) => Promise<unknown>, set: (key: string, value: unknown) => Promise<void>},
 * }} options
 */
const createLinkServer = ({ log, getPrefs, store = null }) => {
    let server = null;
    let port = 0;
    let startedAt = 0;
    let code = randomCode();
    let codeIssuedAt = Date.now();
    let tokens = new Map(); // token -> {at}
    let saveTimer = null;
    let broadcastTimer = null;
    let lastBroadcastAt = 0;
    let heartbeatTimer = null;

    /** @type {Record<string, any> | null} */
    let state = null;
    let rev = 0;
    /** 完整队列只在变化时才推上来，手机打开队列页才来取。 */
    let queue = null;
    let queueRev = 0;
    /** 电脑上正在显示的歌词（整份），换歌或歌词变了才推。 */
    let lyrics = null;
    let lyricsRev = 0;
    const commands = [];
    let commandSeq = 0;
    const sseClients = new Set();
    const stats = { paired: 0, commands: 0, lastClientAt: 0 };
    /** token → 最后一次请求时间，用来算「在线」。 */
    const seen = new Map();
    /** 连续猜错次数、封禁截止时间、配对窗口截止时间。 */
    let pairFailures = 0;
    let pairBlockedUntil = 0;
    let pairWindowUntil = 0;

    const pairWindowOpen = () => Date.now() < pairWindowUntil;
    const setPairWindow = (open) => {
        pairWindowUntil = open ? Date.now() + PAIR_WINDOW_MS : 0;
        return pairWindowOpen();
    };

    const prefs = () => {
        const raw = getPrefs() || {};
        return {
            allowControl: raw.allowControl !== false,
            allowPair: raw.allowPair !== false,
            port: Number(raw.port) > 1024 ? Math.round(Number(raw.port)) : DEFAULT_PORT,
        };
    };

    const persistTokens = () => {
        if (!store) return;
        const list = Array.from(tokens.entries())
            .map(([token, meta]) => ({ token, at: meta.at }))
            .sort((a, b) => b.at - a.at)
            .slice(0, MAX_TOKENS);
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            Promise.resolve(store.set('tokens', list)).catch(error => log.warn('[Link] 保存配对 token 失败', error));
        }, 400);
    };

    const loadTokens = async () => {
        if (!store) return;
        try {
            const list = await store.get('tokens');
            if (!Array.isArray(list)) return;
            const now = Date.now();
            list.forEach((entry) => {
                if (!entry || typeof entry.token !== 'string' || !entry.token) return;
                if (now - Number(entry.at || 0) > TOKEN_TTL_MS) return;
                tokens.set(entry.token, { at: Number(entry.at) || now });
            });
        } catch (error) {
            log.warn('[Link] 读取配对 token 失败', error);
        }
    };

    /** 当前有效的配对地址（二维码里编的那个）。 */
    const pairUrl = () => {
        const host = preferredAddress().address;
        const portNow = port || prefs().port;
        return `http://${host}:${portNow}/?c=${code}`;
    };

    /**
     * 二维码内容：一条 https 链接，App 与浏览器两种归宿。
     *
     * App 侧把它当 App Link 解析（`h` 主机、`p` 端口、`c` 配对码、`n` 电脑名）；
     * 浏览器侧忽略这些参数，落到的就是下载页。
     */
    const linkUrl = () => {
        const host = preferredAddress().address;
        const portNow = port || prefs().port;
        let name = 'Folia';
        try {
            name = os.hostname() || name;
        } catch {
            /* 取不到就用默认 */
        }
        const query = new URLSearchParams({
            h: host,
            p: String(portNow),
            c: code,
            n: name,
        });
        // 放在 # 片段里：浏览器打开下载页时不会把局域网 IP、配对码和电脑名发给网站服务器。
        return `${LINK_ORIGIN}/#${query.toString()}`;
    };

    const status = () => ({
        running: Boolean(server && server.listening),
        port,
        code,
        codeExpiresInMs: Math.max(0, CODE_TTL_MS - (Date.now() - codeIssuedAt)),
        pairUrl: pairUrl(),
        linkUrl: linkUrl(),
        addresses: lanAddresses().map(entry => entry.address),
        paired: stats.paired,
        clients: onlineClients(),
        allowControl: prefs().allowControl,
        commands: stats.commands,
        pairWindowOpen: pairWindowOpen(),
        pairWindowUntil,
        pairBlockedUntil,
    });

    const rotateCode = () => {
        code = randomCode();
        codeIssuedAt = Date.now();
        return code;
    };

    const authorized = (req, url) => {
        if (tokens.size === 0) return false;
        const header = req.headers['x-folia-token'];
        const candidate = (typeof header === 'string' && header) || url.searchParams.get('t') || '';
        if (!candidate) return false;
        if (!tokens.has(candidate)) return false;
        // 手机是用轮询的（SSE 只是可选通道），所以「在线」不能只看 SSE 连接数：
        // 记下每个 token 最后一次请求时间，10 秒内有过就算在线。
        const now = Date.now();
        seen.set(candidate, now);
        if (seen.size > 16) {
            for (const [key, at] of seen) {
                if (now - at > CLIENT_TTL_MS) seen.delete(key);
            }
        }
        return true;
    };

    const onlineClients = () => {
        const now = Date.now();
        let count = 0;
        for (const at of seen.values()) {
            if (now - at <= CLIENT_TTL_MS) count += 1;
        }
        return Math.max(count, sseClients.size);
    };

    /* ------------------------------------------------------------------ SSE */

    const writeEvent = (res, payload) => {
        try {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
            return true;
        } catch {
            return false;
        }
    };

    const snapshotPayload = () => ({
        rev,
        now: Date.now(),
        stale: state ? Date.now() - Number(state.at || 0) > 6000 : true,
        // 队列正文不在这里：手机上只有打开「队列」页时才来取 /api/queue，
        // 否则 700ms 一次的轮询要反复搬运几百条歌名。
        queue: {
            rev: queueRev,
            length: queue ? queue.items.length : 0,
            index: queue ? Number(queue.currentIndex) : -1,
            kind: queue ? String(queue.kind || 'queue') : 'queue',
        },
        lyrics: {
            rev: lyricsRev,
            lines: lyrics ? lyrics.lines.length : 0,
            // 手机靠它判断这份歌词是不是当前这首的：切歌瞬间状态里可能还是上一首的歌词。
            key: lyrics ? String(lyrics.key ?? '') : '',
        },
        ...(state || {}),
    });

    const broadcast = (force = false) => {
        const now = Date.now();
        if (!force && now - lastBroadcastAt < BROADCAST_MIN_MS) {
            if (!broadcastTimer) {
                broadcastTimer = setTimeout(() => {
                    broadcastTimer = null;
                    broadcast(true);
                }, BROADCAST_MIN_MS);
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

    /** 客户端推上来的新快照。`rev` 只增，手机按它判断是不是新的一帧。 */
    const setState = (next) => {
        if (!next || typeof next !== 'object') return;
        state = next;
        rev += 1;
        broadcast();
    };

    /** 完整队列。客户端只在队列或当前曲变化时推一次，这里存着等手机来取。 */
    const setQueue = (next) => {
        if (!next || typeof next !== 'object' || !Array.isArray(next.items)) return;
        queue = {
            items: next.items.map((item, index) => ({
                index: Number(item?.i ?? index),
                title: String(item?.t ?? ''),
                artist: String(item?.a ?? ''),
            })),
            currentIndex: Number(next.currentIndex ?? -1),
            kind: String(next.kind ?? 'queue'),
        };
        queueRev += 1;
        log.info(`[Link] 队列已更新：${queue.items.length} 首，当前第 ${queue.currentIndex + 1} 首`);
        broadcast();
    };

    /** 手机收到歌词/队列后回执：客户端据此判断要不要重推（握手）。 */
    let lyricsAckedRev = 0;
    let queueAckedRev = 0;
    let lastAckAt = 0;

    const ack = (kind, rev) => {
        const value = Number(rev) || 0;
        if (kind === 'lyrics') lyricsAckedRev = Math.max(lyricsAckedRev, value);
        else if (kind === 'queue') queueAckedRev = Math.max(queueAckedRev, value);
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

    const queuePayload = () => (queue
        ? { rev: queueRev, index: queue.currentIndex, kind: queue.kind, items: queue.items }
        : { rev: queueRev, index: -1, kind: 'queue', items: [] });

    /**
     * 电脑上正在显示的歌词。
     *
     * 手机不再自己按歌名/歌手去猜：电脑那边有原版的歌词源和手动匹配结果，屏幕上是什么就发什么，
     * 逐字时间也直接给。一次几万到几十万字节，只在换歌/歌词变了时推一遍。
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
        log.info(`[Link] 歌词已更新：${lyrics.lines.length} 行（${lyrics.source || '未知来源'}）`);
        broadcast();
        return lyricsRev;
    };

    const lyricsPayload = () => (lyrics
        ? { rev: lyricsRev, key: lyrics.key, title: lyrics.title, artist: lyrics.artist, source: lyrics.source, lines: lyrics.lines }
        : { rev: lyricsRev, key: '', title: '', artist: '', source: '', lines: [] });

    /* ------------------------------------------------------------- 命令队列 */

    const pushCommand = (cmd, value) => {
        const p = prefs();
        if (!p.allowControl) throw new Error('这台电脑没有允许手机控制播放');
        commandSeq += 1;
        commands.push({ seq: commandSeq, cmd: String(cmd), value, at: Date.now() });
        while (commands.length > MAX_COMMANDS) commands.shift();
        stats.commands += 1;
        log.info(`[Link] 手机命令 ${cmd}${value === undefined ? '' : ` (${JSON.stringify(value)})`}`);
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

    const handle = async (req, res) => {
        // 绑的是 0.0.0.0：只接受局域网/回环来源，公网地址直接挡掉。
        if (!isPrivateAddress(req.socket.remoteAddress)) {
            json(res, 403, { error: 'not-lan' });
            return;
        }
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const route = url.pathname;
        stats.lastClientAt = Date.now();

        if (route === '/api/ping') {
            json(res, 200, {
                ok: true,
                app: 'folia-link',
                needsPair: !authorized(req, url),
                allowPair: prefs().allowPair,
                allowControl: prefs().allowControl,
                pairWindowOpen: pairWindowOpen(),
                pairBlockedUntil,
                now: Date.now(),
            });
            return;
        }

        if (route === '/api/pair' && req.method === 'POST') {
            if (!prefs().allowPair) {
                json(res, 403, { error: 'pairing-closed' });
                return;
            }
            if (Date.now() < pairBlockedUntil) {
                json(res, 429, { error: 'pair-blocked', retryAfterMs: pairBlockedUntil - Date.now() });
                return;
            }
            // 配对窗口只在电脑上的设置面板打开时开着：平时 /api/pair 直接拒绝，
            // 别人就算知道端口也只能等用户打开面板的那几分钟。
            if (!pairWindowOpen()) {
                json(res, 403, { error: 'pair-window-closed' });
                return;
            }
            let body = {};
            try {
                body = JSON.parse(await readBody(req) || '{}');
            } catch {
                json(res, 400, { error: 'bad-json' });
                return;
            }
            const given = String(body.code || '').replace(/\D/g, '');
            if (Date.now() - codeIssuedAt > CODE_TTL_MS) {
                rotateCode();
                json(res, 403, { error: 'code-expired' });
                return;
            }
            if (!given || given !== code) {
                pairFailures += 1;
                if (pairFailures >= PAIR_MAX_FAILURES) {
                    // 连续猜错：立刻换码并暂停配对，避免 6 位码在有效期内被穷举。
                    pairFailures = 0;
                    pairBlockedUntil = Date.now() + PAIR_BLOCK_MS;
                    rotateCode();
                    log.warn('[Link] 配对码连续猜错，已换码并暂停配对 1 分钟');
                    json(res, 429, { error: 'pair-blocked', retryAfterMs: PAIR_BLOCK_MS });
                    return;
                }
                json(res, 403, { error: 'code-mismatch', failures: pairFailures });
                return;
            }
            pairFailures = 0;
            pairBlockedUntil = 0;
            const token = randomToken();
            tokens.set(token, { at: Date.now() });
            stats.paired += 1;
            // 换一次码：一个码只配对一台手机，截图外泄也不至于被反复使用。
            rotateCode();
            persistTokens();
            log.info('[Link] 已配对一台手机');
            json(res, 200, { ok: true, token, now: Date.now() });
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
                json(res, 403, { error: String(error?.message || error) });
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

    const start = async () => {
        if (server) return status();
        await loadTokens();
        const wanted = prefs().port;
        try {
            await listen(wanted);
        } catch (error) {
            log.error('[Link] 局域网服务启动失败', error);
            throw error;
        }
        startedAt = Date.now();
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
        log.info(`[Link] 局域网服务已启动：${pairUrl()}`);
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
        log.info('[Link] 局域网服务已停止');
    };

    const revokeAll = () => {
        tokens.clear();
        stats.paired = 0;
        persistTokens();
        rotateCode();
        log.info('[Link] 已清掉所有配对');
    };

    const startInfo = () => ({ startedAt, running: Boolean(server && server.listening) });

    return {
        start,
        stop,
        status,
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
        startInfo,
        getState: () => state,
        prefs,
    };
};

module.exports = { createLinkServer };
