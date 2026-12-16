'use strict';

// lib/controlClient.cjs
// 控制端（control）主进程客户端：UDP 45870 发现 → /24 HTTP 扫描兜底 → 配对/token → 轮询 state/queue/lyrics → 发命令。
// 与渲染进程的分工：这里只做网络与缓存，不碰播放器/主题/样式；渲染端通过 rpc 读 controlStatus / controlData 并调用
// controlCmd / pushLyrics / pushTheme 落地。token 按被控端设备持久化在 api.storage 的 controlTokens 里。
// acceptLyrics=false 时不拉 /api/lyrics（渲染端改走本机联网匹配）；接受开关切换后下一次轮询自动生效。

const http = require('http');
const { isPrivateAddress, scanHosts } = require('./netInfo.cjs');
const { probeTargets, probeHosts, DISCOVERY_PORT } = require('./discovery.cjs');
const { parsePairLink } = require('./pairLink.cjs');
const { COMMAND_GROUPS, GROUP_PERMISSION, COMMAND_CAPABILITY } = require('./server.cjs');

const DEFAULT_SCAN_PORTS = [45871, 45872, 45873, 45874, 45875, 45876, 45877, 45878, 45879, 45880];
const DEFAULT_PORT = 45871;
const POLL_MS = 750;
const POLL_TIMEOUT_MS = 3000;
const PING_TIMEOUT_MS = 2500;
const PAIR_TIMEOUT_MS = 3500;
const MAX_POLL_FAILURES = 20;
const SCAN_CONCURRENCY = 32;

const BASE_CAPABILITIES = {
    transport: true,
    seek: true,
    volume: true,
    loop: true,
    like: true,
    queuePlayIndex: true,
    queueShuffle: true,
    styleWrite: true,
    // 旧被控端没有 capabilities：主题/歌词写入属于 v2 新能力，保守当不支持。
    themeWrite: false,
    lyricsWrite: false,
};
const CAPABILITY_KEYS = Object.keys(BASE_CAPABILITIES);

const clone = (value) => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value);

const cleanDevice = (value) => {
    const source = value && typeof value === 'object' ? value : {};
    return {
        id: String(source.id ?? '').trim().slice(0, 64),
        name: String(source.name ?? '').trim().slice(0, 32),
        platform: String(source.platform ?? '').trim().slice(0, 24),
    };
};

/** 一次 HTTP 请求；只 resolve，不 reject。返回 {ok,status,json,error}。 */
const requestJson = ({ host, port, method = 'GET', path, body, token, timeoutMs = 3000 }) => new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
    };
    let payload = null;
    try {
        payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    } catch {
        finish({ ok: false, status: 0, json: null, error: 'bad-json' });
        return;
    }
    let req;
    try {
        req = http.request({
            host,
            port,
            method,
            path,
            headers: {
                accept: 'application/json',
                ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
                ...(token ? { 'x-folia-token': token } : {}),
            },
        }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > 8 * 1024 * 1024) {
                    req.destroy(new Error('response-too-large'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try {
                    parsed = JSON.parse(text);
                } catch {
                    parsed = null;
                }
                const status = res.statusCode || 0;
                finish({ ok: status >= 200 && status < 300, status, json: parsed, error: status >= 200 && status < 300 ? '' : (parsed?.error || 'http-' + status) });
            });
            res.on('error', (error) => finish({ ok: false, status: 0, json: null, error: String(error?.code || error?.message || error) }));
        });
    } catch (error) {
        finish({ ok: false, status: 0, json: null, error: String(error?.code || error?.message || error) });
        return;
    }
    req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => finish({ ok: false, status: 0, json: null, error: String(error?.code || error?.message || error) }));
    if (payload) req.write(payload);
    req.end();
});

const normalizePermissions = (value, allowControl = true, allowPair = true) => {
    if (value && typeof value === 'object' && ('allowTransport' in value || 'allowLyrics' in value || 'allowStyle' in value)) {
        const pick = key => value[key] !== false;
        return {
            allowTransport: pick('allowTransport'),
            allowVolume: pick('allowVolume'),
            allowQueue: pick('allowQueue'),
            allowLyrics: pick('allowLyrics'),
            allowTheme: pick('allowTheme'),
            allowStyle: pick('allowStyle'),
            allowPair: allowPair !== false,
        };
    }
    // 旧被控端缺 permissions：allowControl=false → 写权限全 false；否则全 true。
    const allow = allowControl !== false;
    return {
        allowTransport: allow,
        allowVolume: allow,
        allowQueue: allow,
        allowLyrics: allow,
        allowTheme: allow,
        allowStyle: allow,
        allowPair: allowPair !== false,
    };
};

const normalizeCapabilities = (value) => {
    const next = { ...BASE_CAPABILITIES };
    if (value && typeof value === 'object') {
        CAPABILITY_KEYS.forEach((key) => {
            if (typeof value[key] === 'boolean') next[key] = value[key];
        });
    }
    return next;
};

const normalizeQueue = (raw) => ({
    rev: Number(raw?.rev) || 0,
    index: Number(raw?.index ?? -1),
    kind: String(raw?.kind || 'queue'),
    items: Array.isArray(raw?.items) ? raw.items.map((item, index) => {
        const entry = {
            index: Number(item?.index ?? index),
            title: String(item?.title ?? ''),
            artist: String(item?.artist ?? ''),
        };
        const key = String(item?.key ?? '');
        if (key) entry.key = key;
        return entry;
    }) : [],
});

const normalizeLyrics = (raw) => ({
    rev: Number(raw?.rev) || 0,
    key: String(raw?.key ?? ''),
    title: String(raw?.title ?? ''),
    artist: String(raw?.artist ?? ''),
    source: String(raw?.source ?? ''),
    lines: Array.isArray(raw?.lines) ? raw.lines.map((line) => {
        const words = Array.isArray(line?.w) ? line.w : [];
        return {
            s: Number(line?.s ?? 0),
            e: Number(line?.e ?? 0),
            t: String(line?.t ?? ''),
            tr: String(line?.tr ?? ''),
            ro: String(line?.ro ?? ''),
            w: words.map(word => ({ t: String(word?.t ?? ''), s: Number(word?.s ?? 0), e: Number(word?.e ?? 0) })),
        };
    }) : [],
});

/**
 * @param {{
 *   log: {info: Function, warn: Function, error: Function},
 *   getPrefs: () => Record<string, any>,
 *   getIdentity: () => {id: string, name: string, platform?: string},
 *   store?: {get: (key: string) => Promise<unknown>, set: (key: string, value: unknown) => Promise<void>},
 *   options?: {
 *     discoveryPort?: number, scanPorts?: number[], scanHosts?: string[] | null,
 *     udpWaitMs?: number, autoScan?: boolean, scanTimeoutMs?: number,
 *   },
 * }} config
 */
const createControlClient = ({ log, getPrefs, getIdentity, store = null, options = {} }) => {
    const discoveryPort = Number(options.discoveryPort) > 0 ? Number(options.discoveryPort) : DISCOVERY_PORT;
    const scanPorts = Array.isArray(options.scanPorts) && options.scanPorts.length > 0 ? options.scanPorts : DEFAULT_SCAN_PORTS;
    const scanHostsOverride = Array.isArray(options.scanHosts) && options.scanHosts.length > 0 ? options.scanHosts : null;
    const udpWaitMs = Number(options.udpWaitMs) > 0 ? Number(options.udpWaitMs) : 1300;
    const scanTimeoutMs = Number(options.scanTimeoutMs) > 0 ? Number(options.scanTimeoutMs) : 420;
    const autoScan = options.autoScan !== false;

    let running = false;
    /** id → {id,name,host,port,platform,pairWindowOpen,allowPair,source,seenAt} */
    let peers = new Map();
    let selectedPeerId = '';
    let scanning = false;
    let scanKind = '';
    let scanStartedAt = 0;
    let scannedAt = 0;
    let scanRun = 0;
    /** 当前连接：{host,port,id,name,platform,version,token,connected,needsPair,allowControl,allowPair,pairedAt} */
    let conn = null;
    let connecting = false;
    let lastError = '';
    let lastErrorAt = 0;
    let needsPair = false;
    /** 被控端状态缓存（标准化 permissions/capabilities 之后）。 */
    let state = null;
    let stateAt = 0;
    let queue = null;
    let queueRev = -1;
    let lyrics = null;
    let lyricsRev = -1;
    let dataRev = 0;
    let pollTimer = null;
    let pollBusy = false;
    let pollRun = 0;
    let pollFailures = 0;
    let lastAcceptLyrics = null;
    /** 持久化的控制端 token：[{token, hostId, hostName, host, port, at}] */
    let tokens = [];
    let tokensLoaded = false;
    let saveTimer = null;

    const own = () => {
        let value = null;
        try {
            value = typeof getIdentity === 'function' ? getIdentity() : null;
        } catch {
            value = null;
        }
        const source = value && typeof value === 'object' ? value : {};
        return {
            id: String(source.id || '').slice(0, 64),
            name: String(source.name || 'Folia').slice(0, 32),
            platform: String(source.platform || process.platform),
        };
    };

    const accept = () => {
        const raw = getPrefs() || {};
        return {
            lyrics: raw.acceptLyrics !== false,
            theme: raw.acceptTheme !== false,
            style: raw.acceptStyle === true,
        };
    };

    const setError = (code, message = '') => {
        lastError = String(code || '');
        lastErrorAt = Date.now();
        if (message) log.warn('[Link] 控制端：' + message);
    };

    const clearError = () => {
        lastError = '';
        lastErrorAt = 0;
    };

    /* ------------------------------------------------------------- token 持久化 */

    const loadTokens = async () => {
        if (tokensLoaded || !store) return;
        tokensLoaded = true;
        try {
            const stored = await store.get('controlTokens');
            if (Array.isArray(stored)) {
                tokens = stored.filter(entry => entry && typeof entry.token === 'string' && entry.token).map(entry => ({
                    token: entry.token,
                    hostId: String(entry.hostId || ''),
                    hostName: String(entry.hostName || ''),
                    host: String(entry.host || ''),
                    port: Number(entry.port) || 0,
                    at: Number(entry.at) || 0,
                }));
            }
        } catch (error) {
            log.warn('[Link] 读取控制端 token 失败', error);
        }
    };

    const saveTokens = (immediate = false) => {
        if (!store) return;
        const write = () => {
            saveTimer = null;
            Promise.resolve(store.set('controlTokens', tokens.map(entry => ({ ...entry })))).catch(error => log.warn('[Link] 保存控制端 token 失败', error));
        };
        if (saveTimer) clearTimeout(saveTimer);
        if (immediate) {
            write();
            return;
        }
        saveTimer = setTimeout(write, 150);
        saveTimer.unref?.();
    };

    const findToken = (id, host, port) => {
        const hostId = String(id || '');
        const h = String(host || '');
        const p = Number(port) || 0;
        return tokens.find(entry => (hostId && entry.hostId === hostId)
            || (entry.host === h && Number(entry.port) === p)) || null;
    };

    const saveToken = (info, token) => {
        const hostId = String(info.id || '');
        const host = String(info.host || '');
        const port = Number(info.port) || 0;
        // 同一设备/地址只保留最新 token。
        tokens = tokens.filter(entry => !((hostId && entry.hostId === hostId) || (entry.host === host && Number(entry.port) === port)));
        tokens.unshift({
            token,
            hostId,
            hostName: String(info.name || ''),
            host,
            port,
            at: Date.now(),
        });
        if (tokens.length > 20) tokens.length = 20;
        saveTokens();
    };

    const removeToken = (id, host, port) => {
        const hostId = String(id || '');
        const h = String(host || '');
        const p = Number(port) || 0;
        const before = tokens.length;
        tokens = tokens.filter(entry => !((hostId && entry.hostId === hostId) || (entry.host === h && Number(entry.port) === p)));
        if (tokens.length !== before) saveTokens();
    };

    /* ------------------------------------------------------------ 状态与归一化 */

    const applyState = (raw, pingInfo = null) => {
        if (!raw || typeof raw !== 'object') return;
        if (pingInfo) {
            if (pingInfo.allowControl !== undefined) conn.allowControl = pingInfo.allowControl !== false;
            if (pingInfo.allowPair !== undefined) conn.allowPair = pingInfo.allowPair !== false;
        }
        const allowControl = conn ? conn.allowControl !== false : true;
        const allowPair = conn ? conn.allowPair !== false : true;
        const permissions = normalizePermissions(raw.permissions, allowControl, allowPair);
        const capabilities = normalizeCapabilities(raw.capabilities);
        const host = raw.host && typeof raw.host === 'object' ? raw.host : null;
        const next = {
            ...raw,
            proto: Number(raw.proto) || 1,
            permissions,
            capabilities,
            ...(host ? { host: { id: String(host.id || conn?.id || ''), name: String(host.name || conn?.name || ''), platform: String(host.platform || conn?.platform || ''), version: String(host.version || conn?.version || '') } } : {}),
        };
        if (conn && host) {
            if (host.id) conn.id = String(host.id);
            if (host.name) conn.name = String(host.name).slice(0, 32);
            if (host.platform) conn.platform = String(host.platform);
            if (host.version) conn.version = String(host.version);
        }
        state = next;
        stateAt = Date.now();
        conn.connected = true;
        conn.needsPair = false;
        pollFailures = 0;
        needsPair = false;
        clearError();
    };

    const peerFromConn = () => {
        if (!conn) return null;
        return {
            id: conn.id,
            name: conn.name,
            host: conn.host,
            port: conn.port,
            platform: conn.platform || '',
            pairWindowOpen: Boolean(conn.pairWindowOpen),
            allowPair: conn.allowPair !== false,
            source: 'connected',
            seenAt: Date.now(),
        };
    };

    const upsertPeer = (info) => {
        if (!info || !info.id) return;
        const existing = peers.get(info.id) || {};
        const next = {
            ...existing,
            id: info.id,
            name: info.name || existing.name || info.host || '',
            host: info.host || existing.host || '',
            port: Number(info.port) || existing.port || DEFAULT_PORT,
            platform: info.platform || existing.platform || '',
            pairWindowOpen: info.pairWindowOpen !== undefined ? Boolean(info.pairWindowOpen) : Boolean(existing.pairWindowOpen),
            allowPair: info.allowPair !== undefined ? info.allowPair !== false : existing.allowPair !== false,
            source: info.source || existing.source || 'manual',
            seenAt: Date.now(),
        };
        peers.set(next.id, next);
    };

    /* ------------------------------------------------------------- 发现（UDP/HTTP） */

    const pingHost = async (host, port, timeoutMs = PING_TIMEOUT_MS) => {
        const resp = await requestJson({ host, port, method: 'GET', path: '/api/ping', timeoutMs });
        if (!resp.ok || !resp.json || typeof resp.json !== 'object') return null;
        const body = resp.json;
        if (body.app !== 'folia-link' && body.product !== 'folia-sync') return null;
        return {
            id: String(body.id || (host + ':' + port)),
            name: String(body.name || body.deviceName || host).slice(0, 32),
            platform: String(body.platform || ''),
            version: String(body.version || ''),
            host,
            port,
            pairWindowOpen: Boolean(body.pairWindowOpen),
            allowPair: body.allowPair !== false,
            allowControl: body.allowControl !== false,
            needsPair: body.needsPair !== false,
        };
    };

    const httpScan = async ({ hosts, ports, onHost, isCurrent }) => {
        let cursor = 0;
        const total = hosts.length;
        const worker = async () => {
            while (isCurrent()) {
                const index = cursor;
                cursor += 1;
                if (index >= total) return;
                const host = hosts[index];
                const results = await Promise.all(ports.map(port => pingHost(host, port, scanTimeoutMs)));
                if (!isCurrent()) return;
                results.forEach((info, i) => {
                    if (info) onHost({ ...info, source: 'http' });
                });
            }
        };
        const workers = Array.from({ length: Math.min(SCAN_CONCURRENCY, Math.max(1, total)) }, () => worker());
        await Promise.all(workers);
    };

    const scan = async () => {
        if (scanning) return { ok: true, scanning: true };
        scanning = true;
        scanKind = scanHostsOverride ? 'http' : 'udp';
        scanStartedAt = Date.now();
        scannedAt = 0;
        scanRun += 1;
        const run = scanRun;
        const found = new Map();
        const isCurrent = () => run === scanRun && running;
        const add = (info) => {
            if (!info || !info.id || !isCurrent()) return;
            const self = own();
            if (info.id && info.id === self.id) return; // 自己的码/自己实例忽略
            const existing = found.get(info.id) || {};
            found.set(info.id, {
                ...existing,
                ...info,
                pairWindowOpen: info.pairWindowOpen !== undefined ? Boolean(info.pairWindowOpen) : Boolean(existing.pairWindowOpen),
                allowPair: info.allowPair !== undefined ? info.allowPair !== false : existing.allowPair !== false,
                source: info.source || existing.source || 'scan',
                seenAt: Date.now(),
            });
        };
        try {
            if (!scanHostsOverride) {
                await probeHosts({
                    clientId: own().id,
                    port: discoveryPort,
                    waitMs: udpWaitMs,
                    targets: probeTargets(),
                    onHost: add,
                    log,
                });
                if (!isCurrent()) return { ok: true, cancelled: true };
            }
            // HTTP 扫描兜底：UDP 没结果（或测试/配置指定了扫描主机）时，按 /24 × 45871..45880 找。
            if (scanHostsOverride || found.size === 0) {
                scanKind = 'http';
                await httpScan({
                    hosts: scanHostsOverride || scanHosts(),
                    ports: scanPorts,
                    onHost: add,
                    isCurrent,
                });
            }
            if (!isCurrent()) return { ok: true, cancelled: true };
            // 当前连接保持可见；其余以本次扫描结果为准（离线设备从列表消失）。
            if (conn) {
                const self = own();
                if (conn.id && conn.id !== self.id) {
                    const connectedPeer = peerFromConn();
                    if (!found.has(conn.id)) found.set(conn.id, connectedPeer);
                }
            }
            peers = found;
            scanning = false;
            scanKind = '';
            scannedAt = Date.now();
            if (selectedPeerId && !peers.has(selectedPeerId) && !(conn && conn.id === selectedPeerId)) selectedPeerId = '';
            if (!selectedPeerId && conn && peers.has(conn.id)) selectedPeerId = conn.id;
            log.info('[Link] 发现完成：' + peers.size + ' 台设备');
            return { ok: true, peers: status().peers };
        } catch (error) {
            log.warn('[Link] 局域网发现失败', error);
            if (isCurrent()) {
                scanning = false;
                scanKind = '';
                scannedAt = Date.now();
                peers = found;
                setError('scan', String(error?.message || error));
            }
            return { ok: false, error: 'scan' };
        }
    };

    const selectPeer = (id) => {
        const value = String(id || '');
        if (value && (peers.has(value) || (conn && conn.id === value))) selectedPeerId = value;
        else if (!value) selectedPeerId = '';
        return status();
    };

    /* ---------------------------------------------------------------- 轮询 */

    const stopPoll = () => {
        if (pollTimer) clearTimeout(pollTimer);
        pollTimer = null;
        pollRun += 1;
    };

    const schedulePoll = (delay = POLL_MS) => {
        if (pollTimer) clearTimeout(pollTimer);
        pollTimer = setTimeout(() => {
            pollTimer = null;
            void pollOnce();
        }, delay);
        pollTimer.unref?.();
    };

    const handleTokenInvalid = (c) => {
        if (conn !== c) return;
        removeToken(c.id, c.host, c.port);
        c.token = '';
        c.connected = false;
        c.needsPair = true;
        needsPair = true;
        stopPoll();
        setError('token', 'token 失效，请重新配对。');
    };

    const handlePollFailure = (c, reason) => {
        if (conn !== c) return;
        pollFailures += 1;
        if (pollFailures >= 2) c.connected = false;
        if (pollFailures >= MAX_POLL_FAILURES) {
            stopPoll();
            setError('network', '连接被控端失败：' + String(reason || 'network'));
        } else if (pollFailures === 1) {
            lastError = 'network';
            lastErrorAt = Date.now();
        }
    };

    const ackRemote = (c, kind, value) => {
        if (!c || !c.token) return;
        requestJson({ host: c.host, port: c.port, method: 'POST', path: '/api/ack', body: { kind, rev: Number(value) || 0 }, token: c.token, timeoutMs: 1500 }).catch(() => undefined);
    };

    const pollOnce = async () => {
        if (pollBusy || !conn || !conn.token) return;
        pollBusy = true;
        const c = conn;
        const run = pollRun;
        const alive = () => conn === c && pollRun === run && c.token;
        try {
            const resp = await requestJson({ host: c.host, port: c.port, method: 'GET', path: '/api/state', token: c.token, timeoutMs: POLL_TIMEOUT_MS });
            if (!alive()) return;
            if (resp.status === 401) {
                handleTokenInvalid(c);
                return;
            }
            if (!resp.ok || !resp.json || typeof resp.json !== 'object') {
                handlePollFailure(c, resp.error || ('http-' + resp.status));
                return;
            }
            pollFailures = 0;
            lastError = '';
            lastErrorAt = 0;
            applyState(resp.json);

            // 队列：版本变化（或首次）才整份拉；控制端打开队列页时直接用缓存。
            const qMeta = state.queue && typeof state.queue === 'object' ? state.queue : {};
            const qRev = Number(qMeta.rev) || 0;
            const qLen = Number(qMeta.length) || 0;
            if (qRev !== queueRev || (qLen > 0 && !queue)) {
                const qResp = await requestJson({ host: c.host, port: c.port, method: 'GET', path: '/api/queue', token: c.token, timeoutMs: 4000 });
                if (!alive()) return;
                if (qResp.status === 401) {
                    handleTokenInvalid(c);
                    return;
                }
                if (qResp.ok && qResp.json) {
                    queue = normalizeQueue(qResp.json);
                    queueRev = Number(qResp.json.rev ?? qRev);
                    dataRev += 1;
                    ackRemote(c, 'queue', queueRev);
                }
            }

            // 歌词：只在接受歌词时拉取；改为不接受时立刻清掉缓存（渲染端改走本机匹配）。
            const wantsLyrics = accept().lyrics;
            if (wantsLyrics) {
                const lMeta = state.lyrics && typeof state.lyrics === 'object' ? state.lyrics : {};
                const lRev = Number(lMeta.rev) || 0;
                const lLines = Number(lMeta.lines) || 0;
                const lKey = String(lMeta.key || '');
                const need = lRev !== lyricsRev
                    || (lLines > 1 && !lyrics)
                    || (lKey && lyrics && lyrics.key && lyrics.key !== lKey);
                if (need) {
                    const lResp = await requestJson({ host: c.host, port: c.port, method: 'GET', path: '/api/lyrics', token: c.token, timeoutMs: 5000 });
                    if (!alive()) return;
                    if (lResp.status === 401) {
                        handleTokenInvalid(c);
                        return;
                    }
                    if (lResp.ok && lResp.json) {
                        lyrics = normalizeLyrics(lResp.json);
                        lyricsRev = Number(lResp.json.rev ?? lRev);
                        dataRev += 1;
                        ackRemote(c, 'lyrics', lyricsRev);
                    }
                }
            } else if (lyrics !== null || lyricsRev !== -1) {
                lyrics = null;
                lyricsRev = -1;
                dataRev += 1;
            }
            lastAcceptLyrics = wantsLyrics;
        } catch (error) {
            if (alive()) handlePollFailure(c, String(error?.message || error));
        } finally {
            pollBusy = false;
            if (conn === c && pollRun === run && c.token && !pollTimer) schedulePoll(POLL_MS);
        }
    };

    /* --------------------------------------------------------------- 连接流程 */

    const fail = (error, message = '', extra = {}) => {
        setError(error, message);
        return { ok: false, error, message, ...extra };
    };

    const establish = (info, token, pingJson) => {
        stopPoll();
        conn = {
            host: info.host,
            port: Number(info.port) || DEFAULT_PORT,
            id: info.id,
            name: info.name,
            platform: info.platform || '',
            version: info.version || '',
            token,
            connected: true,
            needsPair: false,
            allowControl: pingJson?.allowControl !== false,
            allowPair: pingJson?.allowPair !== false,
            pairWindowOpen: Boolean(pingJson?.pairWindowOpen),
            pairedAt: Date.now(),
        };
        selectedPeerId = info.id;
        upsertPeer({ ...info, pairWindowOpen: conn.pairWindowOpen, allowPair: conn.allowPair, source: 'connected' });
        state = null;
        stateAt = 0;
        queue = null;
        queueRev = -1;
        lyrics = null;
        lyricsRev = -1;
        pollFailures = 0;
        needsPair = false;
        clearError();
        pollRun += 1;
        void pollOnce();
        return {
            ok: true,
            connected: true,
            host: { id: conn.id, name: conn.name, platform: conn.platform, version: conn.version, host: conn.host, port: conn.port },
        };
    };

    const resolveTarget = (options = {}) => {
        let target = null;
        const peerId = String(options.peerId || options.id || '');
        if (peerId) target = peers.get(peerId) || null;
        if (!target && peerId && conn && conn.id === peerId) target = peerFromConn();
        if (target && options.host) {
            target = { ...target, host: String(options.host), port: Number(options.port) || target.port };
        }
        if (!target && options.host) {
            target = {
                id: String(options.deviceId || ''),
                name: String(options.name || options.host),
                host: String(options.host),
                port: Number(options.port) || DEFAULT_PORT,
                platform: '',
            };
        }
        return target;
    };

    const connect = async (options = {}) => {
        if (connecting) return fail('busy', '正在连接。');
        connecting = true;
        try {
            const target = resolveTarget(options);
            if (!target) return fail('no-peer', '先选择一台设备。');
            const host = String(target.host || '').trim();
            const port = Number(target.port) || DEFAULT_PORT;
            if (!isPrivateAddress(host)) return fail('not-lan', '只支持局域网地址。');
            const self = own();
            if (options.deviceId && self.id && String(options.deviceId) === self.id) return fail('self', '这是本机自己的二维码。');
            const pingResp = await requestJson({ host, port, method: 'GET', path: '/api/ping', timeoutMs: PING_TIMEOUT_MS });
            if (!pingResp.ok || !pingResp.json || typeof pingResp.json !== 'object') {
                return fail('unreachable', '连不上被控端，检查 Wi-Fi、端口和防火墙。');
            }
            const pingJson = pingResp.json;
            if (pingJson.app !== 'folia-link' && pingJson.product !== 'folia-sync') return fail('unreachable', '目标不是 Folia 多端同步');
            const info = {
                id: String(pingJson.id || target.id || (host + ':' + port)),
                name: String(pingJson.name || pingJson.deviceName || target.name || host).slice(0, 32),
                platform: String(pingJson.platform || target.platform || ''),
                version: String(pingJson.version || ''),
                host,
                port,
            };
            if (self.id && info.id === self.id) return fail('self', '这是本机自己的设备');
            upsertPeer({ ...info, pairWindowOpen: Boolean(pingJson.pairWindowOpen), allowPair: pingJson.allowPair !== false, source: 'connected' });
            selectedPeerId = info.id;
            const code = String(options.code ?? '').replace(/\D/g, '').slice(0, 6);

            // 1) 已有 token：先试 /api/state；401 才需要重新配对。
            let saved = findToken(info.id, host, port);
            let token = saved ? saved.token : '';
            if (token) {
                const probe = await requestJson({ host, port, method: 'GET', path: '/api/state', token, timeoutMs: 3000 });
                if (probe.ok && probe.json) {
                    return establish(info, token, pingJson);
                }
                if (probe.status !== 401) return fail('unreachable', '被控端没有响应。');
                removeToken(info.id, host, port);
                token = '';
            }

            // 2) 没有可用 token：必须带配对码。
            if (!code) {
                needsPair = true;
                setError('needs-pair', '需要配对：输入 6 位配对码或选择二维码图片。');
                return { ok: false, error: 'needs-pair', message: '输入 6 位配对码。', needsPair: true, host: { id: info.id, name: info.name } };
            }
            if (pingJson.allowPair === false) return fail('pairing-closed', '被控端已关闭新设备配对。');
            const pairResp = await requestJson({
                host,
                port,
                method: 'POST',
                path: '/api/pair',
                body: { code, client: self },
                timeoutMs: PAIR_TIMEOUT_MS,
            });
            const pairBody = pairResp.json && typeof pairResp.json === 'object' ? pairResp.json : {};
            if (!pairResp.ok) {
                const codeName = String(pairBody.error || pairResp.error || 'pair-failed');
                const messages = {
                    'pairing-closed': '被控端已关闭新设备配对。',
                    'pair-window-closed': '被控端未打开配对面板。',
                    'pair-blocked': '配对暂停中，约 1 分钟后再试。',
                    'code-mismatch': '配对码错误。',
                    'code-expired': '配对码已过期，用新的 6 位码。',
                    'not-lan': '只支持局域网地址。',
                    'bad-json': '配对请求格式不对。',
                };
                return fail(codeName, messages[codeName] || ('配对失败：' + codeName), {
                    retryAfterMs: pairBody.retryAfterMs,
                    failures: pairBody.failures,
                });
            }
            if (!pairBody.token) return fail('pair-failed', '被控端没有返回 token。');
            if (pairBody.host && pairBody.host.id) {
                info.id = String(pairBody.host.id);
                if (pairBody.host.name) info.name = String(pairBody.host.name).slice(0, 32);
            }
            saveToken(info, String(pairBody.token));
            upsertPeer({ ...info, source: 'connected', pairWindowOpen: false });
            selectedPeerId = info.id;
            log.info('[Link] 已配对并连接被控端：' + info.name + '（' + host + ':' + port + '）');
            return establish(info, String(pairBody.token), pingJson);
        } catch (error) {
            log.warn('[Link] 连接被控端失败', error);
            return fail('unreachable', String(error?.message || error));
        } finally {
            connecting = false;
        }
    };

    const connectLink = async (text) => {
        const parsed = parsePairLink(text);
        if (!parsed.ok) {
            const messages = { 'invalid-link': '二维码或链接格式不对。', 'not-lan': '只支持局域网地址。' };
            return fail(parsed.error, messages[parsed.error] || '链接无效。');
        }
        const link = parsed.link;
        const self = own();
        if (link.deviceId && self.id && link.deviceId === self.id) {
            return fail('self', '这是本机自己的二维码，已忽略。');
        }
        const existing = Array.from(peers.values()).find(peer => (link.deviceId && peer.id === link.deviceId)
            || (peer.host === link.host && Number(peer.port) === link.port));
        const target = existing || { id: link.deviceId || '', name: link.name || link.host, host: link.host, port: link.port, platform: '' };
        if (target.id) selectedPeerId = target.id;
        return connect({
            peerId: existing ? existing.id : '',
            host: link.host,
            port: link.port,
            code: link.code,
            deviceId: link.deviceId,
            name: link.name,
        });
    };

    const disconnect = () => {
        stopPoll();
        // 保留 selectedPeerId 与 peers，方便重新连接。
        conn = null;
        connecting = false;
        state = null;
        stateAt = 0;
        queue = null;
        queueRev = -1;
        lyrics = null;
        lyricsRev = -1;
        pollFailures = 0;
        needsPair = false;
        lastAcceptLyrics = null;
        dataRev += 1;
        clearError();
        return status();
    };

    /* ------------------------------------------------------------------ 命令 */

    const exec = async (cmd, value) => {
        const name = String(cmd || '');
        const group = COMMAND_GROUPS[name];
        if (!group) return { ok: false, error: 'unsupported', cmd: name };
        if (!conn || !conn.token) {
            return { ok: false, error: needsPair || conn?.needsPair ? 'needs-pair' : 'offline', message: '还没有连接被控端' };
        }
        // 本地先按最近一次 state 的权限/能力挡一下；服务端仍会校验。
        const perms = state?.permissions || null;
        if (perms && perms[GROUP_PERMISSION[group]] === false) {
            return { ok: false, error: 'permission', permission: group, cmd: name, message: '被控端未开放该权限。' };
        }
        const capability = COMMAND_CAPABILITY[name];
        if (capability && state?.capabilities && state.capabilities[capability] === false) {
            return { ok: false, error: 'unsupported', capability, cmd: name, message: '被控端不支持该操作。' };
        }
        const c = conn;
        const resp = await requestJson({
            host: c.host,
            port: c.port,
            method: 'POST',
            path: '/api/cmd',
            body: { cmd: name, value },
            token: c.token,
            timeoutMs: 3500,
        });
        if (resp.status === 401) {
            handleTokenInvalid(c);
            return { ok: false, error: 'token', message: 'token 失效，请重新配对。' };
        }
        if (resp.ok && resp.json?.ok) {
            lastError = '';
            lastErrorAt = 0;
            return { ok: true, seq: resp.json.seq };
        }
        const body = resp.json && typeof resp.json === 'object' ? resp.json : {};
        if (resp.status === 403) {
            return { ok: false, error: 'permission', permission: body.permission || group, cmd: name, message: body.message || '被控端未开放该操作。' };
        }
        if (resp.status === 409) {
            return { ok: false, error: 'unsupported', capability: body.capability || capability, cmd: name, message: body.message || '被控端不支持该操作。' };
        }
        if (!resp.status) {
            return { ok: false, error: 'network', message: '连接中断，命令未送达。' };
        }
        return { ok: false, error: body.error || ('http-' + resp.status), message: body.message || '', status: resp.status };
    };

    const pushLyrics = async (doc) => {
        if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lines)) return { ok: false, error: 'invalid-args', message: '歌词格式不对。' };
        return exec('setLyrics', {
            key: String(doc.key ?? ''),
            title: String(doc.title ?? ''),
            artist: String(doc.artist ?? ''),
            source: String(doc.source ?? ''),
            lines: doc.lines.map((line) => {
                const words = Array.isArray(line?.w) ? line.w : [];
                return {
                    s: Number(line?.s ?? 0),
                    e: Number(line?.e ?? 0),
                    t: String(line?.t ?? ''),
                    tr: String(line?.tr ?? ''),
                    ro: String(line?.ro ?? ''),
                    w: words.map(word => ({ t: String(word?.t ?? ''), s: Number(word?.s ?? 0), e: Number(word?.e ?? 0) })),
                };
            }),
        });
    };

    const pushTheme = async (theme) => {
        if (!theme || typeof theme !== 'object') return { ok: false, error: 'invalid-args', message: '主题格式不对。' };
        return exec('setTheme', theme);
    };

    /* ------------------------------------------------------------------ 状态 */

    const status = () => {
        const acc = accept();
        const self = own();
        const peerList = Array.from(peers.values())
            .map(peer => ({
                id: peer.id,
                name: peer.name || peer.host || '',
                host: peer.host,
                port: Number(peer.port) || DEFAULT_PORT,
                platform: peer.platform || '',
                pairWindowOpen: Boolean(peer.pairWindowOpen),
                allowPair: peer.allowPair !== false,
                source: peer.source || 'scan',
                paired: Boolean(findToken(peer.id, peer.host, peer.port)),
            }))
            .sort((a, b) => Number(b.paired) - Number(a.paired) || a.name.localeCompare(b.name));
        return {
            role: 'control',
            self: { id: self.id, name: self.name, platform: self.platform },
            scanning,
            scanKind,
            scanStartedAt,
            scannedAt,
            peers: peerList,
            selectedPeerId,
            connected: Boolean(conn && conn.connected && conn.token),
            connecting,
            host: conn ? {
                id: conn.id,
                name: conn.name,
                platform: conn.platform || '',
                version: conn.version || '',
                host: conn.host,
                port: conn.port,
            } : null,
            needsPair: Boolean(needsPair || (conn && conn.needsPair)),
            tokenSaved: Boolean(conn && findToken(conn.id, conn.host, conn.port)),
            error: lastError,
            errorAt: lastErrorAt,
            permissions: state?.permissions || null,
            capabilities: state?.capabilities || null,
            state: state || null,
            stateAt,
            queue: state?.queue || null,
            lyrics: state?.lyrics || null,
            dataRev,
            accept: acc,
            discovery: { port: discoveryPort, udpWaitMs, scanPorts: scanPorts.slice(), httpFallback: !scanHostsOverride, scanHosts: scanHostsOverride ? scanHostsOverride.slice() : null },
        };
    };

    const data = () => ({
        dataRev,
        queue: queue ? clone(queue) : null,
        lyrics: lyrics ? clone(lyrics) : null,
    });

    /* --------------------------------------------------------------- 生命周期 */

    const start = async () => {
        if (running) return;
        running = true;
        await loadTokens();
        if (autoScan) {
            void scan();
        }
    };

    const stop = async () => {
        running = false;
        scanRun += 1;
        scanning = false;
        scanKind = '';
        stopPoll();
        connecting = false;
        conn = null;
        state = null;
        queue = null;
        lyrics = null;
        peers = new Map();
        selectedPeerId = '';
        needsPair = false;
        dataRev += 1;
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
            if (store) {
                try {
                    await store.set('controlTokens', tokens.map(entry => ({ ...entry })));
                } catch (error) {
                    log.warn('[Link] 保存控制端 token 失败', error);
                }
            }
        }
    };

    const refresh = () => {
        if (conn && conn.token) {
            if (pollTimer) clearTimeout(pollTimer);
            pollTimer = null;
            void pollOnce();
        }
    };

    return {
        start,
        stop,
        scan,
        selectPeer,
        connect,
        connectLink,
        disconnect,
        exec,
        pushLyrics,
        pushTheme,
        refresh,
        status,
        data,
        getState: () => state,
        getConnection: () => conn,
        isConnected: () => Boolean(conn && conn.connected && conn.token),
    };
};

module.exports = { createControlClient, normalizePermissions, normalizeCapabilities, normalizeQueue, normalizeLyrics, DEFAULT_SCAN_PORTS };
