'use strict';

// lib/stagePush.cjs
// 把被控端（手机/另一台电脑）的曲目与歌词推送到本机 Folia 的 Stage API，让电脑进入舞台时直接显示远程歌词。
// 连接文件定位（按顺序，去重）：FOLIA_STAGE_CONNECTION_FILE（显式指定时独占）→ --user-data-dir（process.argv）/
// electron app.getPath('userData') → APPDATA/Folia、APPDATA/folia → XDG_RUNTIME_DIR/folia/stage.json →
// ~/.config/Folia、~/.config/folia → ~/Library/Application Support/Folia。只接受回环 baseUrl。
// 行为：换歌/换歌词/换封面/换来源 → POST /stage/lyrics（新会话）；同一会话 → POST /stage/lyrics/clock
// （暂停/恢复/拖动立即发，播放中约每 3.2 秒纠偏）；断连/切角色/无歌/停用 → DELETE /stage/state。
// 失败安静降级：不抛异常、同一错误节流日志、按 retryMs 重试；连接文件缺失时只提示一次。

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const CONNECTION_FILE_NAME = path.join('stage', 'connection.json');
const DEFAULT_TICK_MS = 350;
const DEFAULT_CLOCK_INTERVAL_MS = 3200;
const DEFAULT_RETRY_MS = 1200;
const DEFAULT_REQUEST_TIMEOUT_MS = 4000;
const DEFAULT_CONNECTION_REFRESH_MS = 1500;
const DEFAULT_LOG_THROTTLE_MS = 60000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1']);

const positive = (value, fallback) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : fallback;
};

/* ------------------------------------------------------------ 连接文件发现 */

const parseUserDataDirs = (argv) => {
    const list = [];
    const args = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < args.length; i += 1) {
        const arg = String(args[i] ?? '');
        if (arg === '--user-data-dir' && args[i + 1]) {
            list.push(String(args[i + 1]));
            i += 1;
        } else if (arg.startsWith('--user-data-dir=')) {
            list.push(arg.slice('--user-data-dir='.length));
        }
    }
    return list.map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
};

const electronUserData = () => {
    try {
        // 主进程里可用；无 Electron 的 Node 测试环境里 require 会失败，直接忽略。
        const electron = require('electron');
        const dir = electron && electron.app && typeof electron.app.getPath === 'function' ? electron.app.getPath('userData') : '';
        return typeof dir === 'string' ? dir : '';
    } catch {
        return '';
    }
};

/**
 * Stage 连接文件候选路径。显式 FOLIA_STAGE_CONNECTION_FILE 时只认它（测试/调试隔离，避免误推真实舞台）。
 * 可传 options 覆盖 env/argv/appData/homedir 等，供测试使用。
 */
const connectionCandidates = (options = {}) => {
    const env = options.env || process.env;
    const explicit = String(env.FOLIA_STAGE_CONNECTION_FILE || '').trim();
    if (explicit) return [explicit];
    const list = [];
    const push = (value) => {
        const text = String(value || '').trim();
        if (text) list.push(text);
    };
    const userDataDirs = [];
    if (options.userDataDir) userDataDirs.push(options.userDataDir);
    if (options.argv !== null) {
        const dirs = parseUserDataDirs(Array.isArray(options.argv) ? options.argv : process.argv);
        dirs.forEach(dir => userDataDirs.push(dir));
    }
    if (options.electronUserData) userDataDirs.push(options.electronUserData);
    else if (!options.skipElectron && options.electronUserData !== null) {
        const dir = electronUserData();
        if (dir) userDataDirs.push(dir);
    }
    userDataDirs.forEach((dir) => {
        const base = String(dir || '').trim().replace(/^["']|["']$/g, '');
        if (base) push(path.join(base, CONNECTION_FILE_NAME));
    });
    const appData = options.appData !== undefined ? options.appData : env.APPDATA;
    if (appData) {
        push(path.join(appData, 'Folia', CONNECTION_FILE_NAME));
        push(path.join(appData, 'folia', CONNECTION_FILE_NAME));
    }
    const xdg = options.xdgRuntimeDir !== undefined ? options.xdgRuntimeDir : env.XDG_RUNTIME_DIR;
    if (xdg) push(path.join(xdg, 'folia', 'stage.json'));
    const homedir = options.homedir !== undefined ? options.homedir : os.homedir();
    if (homedir) {
        push(path.join(homedir, '.config', 'Folia', CONNECTION_FILE_NAME));
        push(path.join(homedir, '.config', 'folia', CONNECTION_FILE_NAME));
        push(path.join(homedir, 'Library', 'Application Support', 'Folia', CONNECTION_FILE_NAME));
    }
    return Array.from(new Set(list));
};

/** 读并校验一个连接文件；无效/不存在返回 null。只接受回环 baseUrl 与 http(s)。 */
const readConnectionFile = (filePath) => {
    if (!filePath) return null;
    let parsed = null;
    try {
        const text = fs.readFileSync(filePath, 'utf8');
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (!token) return null;
    const port = Number(parsed.port);
    let baseUrl = typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!baseUrl && Number.isInteger(port) && port > 0 && port < 65536) baseUrl = 'http://127.0.0.1:' + port;
    if (!baseUrl) return null;
    let url = null;
    try {
        url = new URL(baseUrl);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = String(url.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) return null;
    return {
        baseUrl,
        token,
        port: Number.isInteger(port) && port > 0 ? port : Number(url.port) || 0,
        version: Number(parsed.version) || 1,
        pid: Number(parsed.pid) || 0,
        filePath,
    };
};

/** 找第一个可用连接；返回 {connection, filePath, checked}。 */
const findStageConnection = (options = {}) => {
    const candidates = connectionCandidates(options);
    for (const candidate of candidates) {
        const connection = readConnectionFile(candidate);
        if (connection) return { connection, filePath: candidate, checked: candidates.length };
    }
    return { connection: null, filePath: null, checked: candidates.length };
};

/* ---------------------------------------------------------- wire 歌词 → LRC */

const pad2 = (value) => String(value).padStart(2, '0');

/** 秒 → LRC 时间标签 [mm:ss.cc]（百分秒）。 */
const formatLrcTime = (seconds, open = '[', close = ']') => {
    const total = Math.round(Math.max(0, Number(seconds) || 0) * 100);
    const minutes = Math.floor(total / 6000);
    const rest = total % 6000;
    const secs = Math.floor(rest / 100);
    const centis = rest % 100;
    return open + pad2(minutes) + ':' + pad2(secs) + '.' + pad2(centis) + close;
};

const hashText = (text) => {
    let hash = 0x811c9dc5;
    const value = String(text || '');
    for (let i = 0; i < value.length; i += 1) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
};

const cleanText = (value) => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * remote wire 歌词（{lines:[{s,e,t,tr,ro,w:[{t,s,e}]}]}）→ Stage LyricSource。
 * 有逐字时间（某行多个词，或单词文本与整行不同）→ enhanced LRC（<mm:ss.cc>）；否则普通 LRC。
 * 有翻译（tr）时生成 tLrcContent。行数不足 2 或无有效文本返回 null。
 */
const wireLyricsToStage = (wireLyrics) => {
    const rawLines = Array.isArray(wireLyrics && wireLyrics.lines) ? wireLyrics.lines : [];
    const lines = [];
    for (const raw of rawLines) {
        if (!raw || typeof raw !== 'object') continue;
        const t = cleanText(raw.t);
        const tr = cleanText(raw.tr);
        const words = Array.isArray(raw.w) ? raw.w.filter(word => word && typeof word === 'object').map(word => ({
            t: cleanText(word.t),
            s: Math.max(0, Number(word.s) || 0),
            e: Math.max(0, Number(word.e) || 0),
        })) : [];
        if (!t && !tr) continue;
        lines.push({
            s: Math.max(0, Number(raw.s) || 0),
            e: Math.max(0, Number(raw.e) || 0),
            t,
            tr,
            words,
        });
    }
    if (lines.length < 2) return null;
    const hasWordTiming = lines.some(line => line.words.length > 0 && (line.words.length > 1 || (line.words[0] && line.words[0].t && line.words[0].t !== line.t)));
    const lrcLines = [];
    if (hasWordTiming) {
        for (const line of lines) {
            if (!line.t && line.words.length === 0) continue;
            const startTag = formatLrcTime(line.s);
            if (line.words.length === 0) {
                lrcLines.push(startTag + line.t);
                continue;
            }
            let body = '';
            for (const word of line.words) {
                body += formatLrcTime(word.s, '<', '>') + word.t;
            }
            lrcLines.push(startTag + body);
        }
    } else {
        for (const line of lines) {
            if (!line.t) continue;
            lrcLines.push(formatLrcTime(line.s) + line.t);
        }
    }
    const translationLines = lines.filter(line => line.tr).map(line => formatLrcTime(line.s) + line.tr);
    const lrcContent = lrcLines.join('\n');
    if (!lrcContent) return null;
    const tLrcContent = translationLines.join('\n');
    const formatHint = hasWordTiming ? 'enhanced-lrc' : 'lrc';
    const lyricSource = {
        type: 'local',
        lrcContent,
        ...(tLrcContent ? { tLrcContent } : {}),
        formatHint,
    };
    return {
        lyricSource,
        formatHint,
        lrcContent,
        tLrcContent,
        lineCount: lines.length,
        hasWordTiming,
        signature: formatHint + ':' + lines.length + ':' + hashText(lrcContent) + ':' + hashText(tLrcContent),
    };
};

/* ------------------------------------------------------------------ HTTP */

const httpJson = ({ baseUrl, method = 'GET', route, body, token, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) => new Promise((resolve) => {
    let target = null;
    try {
        target = new URL(baseUrl + route);
    } catch {
        resolve({ ok: false, status: 0, payload: null, error: 'bad-url' });
        return;
    }
    const transport = target.protocol === 'https:' ? https : http;
    let payload = null;
    try {
        payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    } catch {
        resolve({ ok: false, status: 0, payload: null, error: 'bad-body' });
        return;
    }
    let settled = false;
    const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
    };
    let req = null;
    try {
        req = transport.request({
            hostname: target.hostname,
            port: Number(target.port) || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            method,
            headers: {
                authorization: 'Bearer ' + token,
                accept: 'application/json',
                ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            },
        }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > 4 * 1024 * 1024) {
                    try {
                        req.destroy();
                    } catch {
                        /* ignore */
                    }
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try {
                    parsed = text ? JSON.parse(text) : null;
                } catch {
                    parsed = null;
                }
                const status = Number(res.statusCode) || 0;
                const ok = status >= 200 && status < 300;
                const code = parsed && typeof parsed === 'object' ? String(parsed.code || parsed.error || '') : '';
                finish({ ok, status, payload: parsed, error: ok ? '' : (code || ('http-' + status)) });
            });
            res.on('error', error => finish({ ok: false, status: 0, payload: null, error: String(error?.code || error?.message || error) }));
        });
    } catch (error) {
        finish({ ok: false, status: 0, payload: null, error: String(error?.code || error?.message || error) });
        return;
    }
    req.setTimeout(timeoutMs, () => {
        try {
            req.destroy(new Error('timeout'));
        } catch {
            /* ignore */
        }
    });
    req.on('error', error => finish({ ok: false, status: 0, payload: null, error: String(error?.code || error?.message || error) }));
    if (payload) req.write(payload);
    req.end();
});

/* ------------------------------------------------------------ 歌词/会话选择 */

/** 选当前应投送的歌词：接受歌词时被控端优先、本机匹配兜底；不接受时只用本机匹配。要求曲目 key 对齐。 */
const pickStageLyrics = (desired, trackKey) => {
    const keyOk = (doc) => {
        if (!doc || !Array.isArray(doc.lines) || doc.lines.length < 2) return false;
        const key = String(doc.key || '');
        if (key && trackKey && key !== trackKey) return false;
        return true;
    };
    if (desired.acceptLyrics !== false) {
        if (keyOk(desired.hostLyrics)) return { lyrics: desired.hostLyrics, source: 'host' };
        if (keyOk(desired.localLyrics)) return { lyrics: desired.localLyrics, source: 'local' };
        return { lyrics: null, source: 'none' };
    }
    if (keyOk(desired.localLyrics)) return { lyrics: desired.localLyrics, source: 'local' };
    return { lyrics: null, source: 'none' };
};

const desiredTrackKey = (track) => {
    if (!track || typeof track !== 'object') return '';
    const key = String(track.key || '').trim();
    if (key) return key;
    const title = String(track.title || '').trim();
    const artist = String(track.artist || '').trim();
    return title || artist ? title + '|' + artist : '';
};

const buildStagePayload = (desired, track, trackKey) => {
    const picked = pickStageLyrics(desired, trackKey);
    const built = picked.lyrics ? wireLyricsToStage(picked.lyrics) : null;
    const title = cleanText(track.title);
    const artist = cleanText(track.artist);
    const album = cleanText(track.album);
    const coverRaw = cleanText(track.cover || track.coverUrl || '');
    const coverUrl = /^https?:\/\//i.test(coverRaw) ? coverRaw : '';
    const durationMs = Number(desired.durationMs) > 0 ? Math.round(Number(desired.durationMs)) : 0;
    const payload = {};
    if (title) payload.title = title;
    if (artist) payload.artist = artist;
    if (album) payload.album = album;
    if (coverUrl) payload.coverUrl = coverUrl;
    if (built) payload.lyricSource = built.lyricSource;
    if (!payload.title && !built) payload.title = '未知曲目';
    if (durationMs > 0) payload.durationMs = durationMs;
    payload.positionMs = Math.max(0, Math.round(Number(desired.positionMs) || 0));
    payload.paused = Boolean(desired.paused);
    const sessionKey = JSON.stringify([trackKey, title, artist, album, coverUrl, built ? built.signature : '', picked.source]);
    return {
        payload,
        sessionKey,
        trackKey,
        lyricLines: built ? built.lineCount : 0,
        lyricsSource: built ? picked.source : 'none',
        formatHint: built ? built.formatHint : '',
    };
};

/* ------------------------------------------------------------------ 推送器 */

const emptyStatus = () => ({
    enabled: true,
    available: false,
    active: false,
    lyricLines: 0,
    lyricsSource: 'none',
    trackKey: '',
    sessionUpdatedAt: null,
    lastOkAt: 0,
    lastClockAt: 0,
    lastError: '',
    lastErrorAt: 0,
    connectionFile: null,
});

/**
 * @param {{
 *   log: {info?: Function, warn?: Function, error?: Function},
 *   getDesired: () => {role?: string, connected?: boolean, acceptLyrics?: boolean, track?: any, positionMs?: number, paused?: boolean, durationMs?: number, hostLyrics?: any, localLyrics?: any},
 *   options?: {
 *     tickMs?: number, clockIntervalMs?: number, retryMs?: number, requestTimeoutMs?: number,
 *     connectionRefreshMs?: number, logThrottleMs?: number,
 *     env?: any, argv?: string[]|null, userDataDir?: string, electronUserData?: string|null, skipElectron?: boolean,
 *     appData?: string|null, homedir?: string|null, xdgRuntimeDir?: string|null,
 *   },
 * }} config
 */
const createStagePusher = ({ log, getDesired, options = {} }) => {
    const tickMs = positive(options.tickMs, DEFAULT_TICK_MS);
    const clockIntervalMs = positive(options.clockIntervalMs, DEFAULT_CLOCK_INTERVAL_MS);
    const retryMs = positive(options.retryMs, DEFAULT_RETRY_MS);
    const requestTimeoutMs = positive(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    const connectionRefreshMs = positive(options.connectionRefreshMs, DEFAULT_CONNECTION_REFRESH_MS);
    const logThrottleMs = positive(options.logThrottleMs, DEFAULT_LOG_THROTTLE_MS);
    const lyricsHoldMs = options.lyricsHoldMs === 0 ? 0 : positive(options.lyricsHoldMs, 1200);
    const discoveryOptions = {
        env: options.env,
        argv: options.argv === undefined ? process.argv : options.argv,
        userDataDir: options.userDataDir,
        electronUserData: options.electronUserData,
        skipElectron: options.skipElectron,
        appData: options.appData,
        homedir: options.homedir,
        xdgRuntimeDir: options.xdgRuntimeDir,
    };

    let timer = null;
    let running = false;
    let ticking = false;
    let tickAgain = false;
    let stopped = false;
    let connection = null;
    let lastConnReadAt = 0;
    let lastConnSig = '';
    let active = null;
    let needsClear = false;
    let retryAt = 0;
    let lastErrorLog = { key: '', at: 0 };
    let lastMissingLogAt = 0;
    let lastStatus = emptyStatus();
    let firstConnectionLogged = false;
    /** 接受歌词且被控端说当前曲有词、歌词还没取到时，短暂等歌词再推，避免同一首歌先推无词再推有词（舞台重载两次）。 */
    let pendingLyricsTrack = null;

    const note = (level, message) => {
        try {
            const fn = log && (log[level] || log.info);
            if (typeof fn === 'function') fn.call(log, message);
        } catch {
            /* ignore */
        }
    };
    const logThrottled = (key, message, level = 'warn') => {
        const now = Date.now();
        if (lastErrorLog.key === key && now - lastErrorLog.at < logThrottleMs) return;
        lastErrorLog = { key, at: now };
        note(level, message);
    };
    const setError = (code) => {
        lastStatus.lastError = String(code || 'error');
        lastStatus.lastErrorAt = Date.now();
    };
    const clearError = () => {
        lastStatus.lastError = '';
        lastStatus.lastErrorAt = 0;
        lastErrorLog = { key: '', at: 0 };
    };
    const syncStatus = () => {
        lastStatus.available = Boolean(connection);
        lastStatus.connectionFile = connection ? connection.filePath : null;
        lastStatus.active = Boolean(active);
        lastStatus.lyricLines = active ? active.lyricLines : 0;
        lastStatus.lyricsSource = active ? active.lyricsSource : 'none';
        lastStatus.trackKey = active ? active.trackKey : '';
        lastStatus.sessionUpdatedAt = active ? active.updatedAt : null;
    };

    const refreshConnection = (force = false) => {
        const now = Date.now();
        if (!force && now - lastConnReadAt < Math.min(connectionRefreshMs, 800)) {
            syncStatus();
            return connection;
        }
        if (!force && connection && now - lastConnReadAt < connectionRefreshMs) {
            syncStatus();
            return connection;
        }
        lastConnReadAt = now;
        let found = null;
        try {
            found = findStageConnection(discoveryOptions).connection;
        } catch {
            found = null;
        }
        const sig = found ? (found.filePath + '|' + found.baseUrl + '|' + found.token) : '';
        if (sig !== lastConnSig) {
            lastConnSig = sig;
            if (found) {
                connection = found;
                // 换了连接（Stage 重启/换端口/token）：旧会话失效；若之前推过，先在恢复时补清一次再推新会话。
                if (active) {
                    active = null;
                    needsClear = true;
                }
                if (!firstConnectionLogged || force) {
                    firstConnectionLogged = true;
                    lastErrorLog = { key: '', at: 0 };
                    note('info', '[Link] 找到 Stage 连接：' + found.filePath);
                }
            } else {
                connection = null;
                if (active) {
                    active = null;
                    needsClear = true;
                }
            }
        } else {
            connection = found;
        }
        if (!found && lastMissingLogAt === 0) {
            lastMissingLogAt = now;
            note('info', '[Link] 未找到 Stage 连接文件；进入舞台模式后会开始投送');
        } else if (found) {
            lastMissingLogAt = 0;
        }
        syncStatus();
        return connection;
    };

    const clearNow = async () => {
        refreshConnection(false);
        const conn = connection;
        if (!conn) {
            syncStatus();
            return false;
        }
        if (!active && !needsClear) {
            syncStatus();
            return true;
        }
        const res = await httpJson({ baseUrl: conn.baseUrl, method: 'DELETE', route: '/stage/state', token: conn.token, timeoutMs: requestTimeoutMs });
        if (res.ok || res.status === 404) {
            active = null;
            needsClear = false;
            retryAt = 0;
            clearError();
            lastStatus.lastOkAt = Date.now();
            syncStatus();
            return true;
        }
        setError(res.error || ('http-' + res.status));
        logThrottled('clear:' + lastStatus.lastError, '[Link] 清空 Stage 失败：' + lastStatus.lastError);
        return false;
    };

    const tick = async () => {
        if (stopped) return;
        if (ticking) {
            tickAgain = true;
            return;
        }
        ticking = true;
        try {
            const now = Date.now();
            let desired = null;
            try {
                desired = typeof getDesired === 'function' ? getDesired() : null;
            } catch (error) {
                desired = null;
                logThrottled('desired:' + String(error?.message || error), '[Link] 读取 Stage 投送数据失败：' + String(error?.message || error));
            }
            desired = desired && typeof desired === 'object' ? desired : {};
            const hasTrack = Boolean(desired.track && (desired.track.title || desired.track.key || desired.track.artist));
            const roleOk = desired.role === 'control' && desired.connected === true && hasTrack;
            refreshConnection(false);
            const conn = connection;
            syncStatus();
            if (!conn) {
                if (roleOk) setError('no-connection');
                else if (lastStatus.lastError === 'no-connection') clearError();
                return;
            }
            if (now < retryAt) return;

            // 1) 需要清空：非控制端 / 断连 / 无歌。
            if (!roleOk) {
                pendingLyricsTrack = null;
                if (active || needsClear) {
                    await clearNow();
                } else {
                    if (lastStatus.lastError && lastStatus.lastError !== 'no-connection') clearError();
                    syncStatus();
                }
                return;
            }

            // 2) 组织当前会话。
            const track = desired.track;
            const trackKey = desiredTrackKey(track);
            const built = buildStagePayload(desired, track, trackKey);
            const positionMs = built.payload.positionMs;
            const paused = built.payload.paused;
            const durationMs = Number(built.payload.durationMs) || 0;

            // 3) 换歌/换歌词/换封面/换来源：新会话（POST /stage/lyrics）。
            //    接受歌词 + 被控端当前曲有词但 /api/lyrics 还没取到时，短暂等歌词（默认 1.2s），避免先推无词再推有词。
            if (built.lyricLines === 0 && desired.lyricsPending === true) {
                if (!pendingLyricsTrack || pendingLyricsTrack.trackKey !== trackKey) pendingLyricsTrack = { trackKey, since: now };
            } else {
                pendingLyricsTrack = null;
            }
            if (!active || active.sessionKey !== built.sessionKey) {
                if (built.lyricLines === 0 && desired.lyricsPending === true && pendingLyricsTrack && now - pendingLyricsTrack.since < lyricsHoldMs) {
                    return;
                }
                const res = await httpJson({ baseUrl: conn.baseUrl, method: 'POST', route: '/stage/lyrics', body: built.payload, token: conn.token, timeoutMs: requestTimeoutMs });
                if (res.ok) {
                    const rawUpdated = res.payload && res.payload.lyricsSession ? Number(res.payload.lyricsSession.updatedAt) : NaN;
                    const updatedAt = Number.isFinite(rawUpdated) ? rawUpdated : null;
                    const at = Date.now();
                    active = {
                        sessionKey: built.sessionKey,
                        updatedAt,
                        trackKey,
                        lyricLines: built.lyricLines,
                        lyricsSource: built.lyricsSource,
                        pushedAt: at,
                        lastClockAt: at,
                        lastClockPositionMs: positionMs,
                        lastClockPaused: paused,
                        lastClockDurationMs: durationMs,
                    };
                    needsClear = false;
                    retryAt = 0;
                    clearError();
                    lastStatus.lastOkAt = at;
                    lastStatus.lastClockAt = at;
                    syncStatus();
                    note('info', '[Link] 已投送 Stage：' + (built.payload.title || trackKey) + '（歌词 ' + built.lyricLines + ' 行，来源 ' + built.lyricsSource + '）');
                } else {
                    retryAt = now + retryMs;
                    setError(res.error || ('http-' + res.status));
                    logThrottled('push:' + lastStatus.lastError, '[Link] Stage 投送失败：' + lastStatus.lastError);
                    if (res.status === 401) {
                        lastConnReadAt = 0;
                        lastConnSig = '';
                        refreshConnection(true);
                    }
                    syncStatus();
                }
                return;
            }

            // 4) 同一会话：暂停/恢复/拖动立即 clock，播放中按 clockIntervalMs 纠偏。
            const predicted = active.lastClockPositionMs + (active.lastClockPaused ? 0 : Math.max(0, now - active.lastClockAt));
            const drift = Math.abs(predicted - positionMs);
            const pausedChanged = paused !== active.lastClockPaused;
            const durationChanged = durationMs > 0 && durationMs !== active.lastClockDurationMs;
            const seek = drift > 1500;
            const periodic = !paused && now - active.lastClockAt >= clockIntervalMs;
            if (pausedChanged || durationChanged || seek || periodic) {
                const clockBody = {
                    positionMs,
                    paused,
                    ...(durationMs > 0 ? { durationMs } : {}),
                    ...(active.updatedAt ? { sessionUpdatedAt: active.updatedAt } : {}),
                };
                const res = await httpJson({ baseUrl: conn.baseUrl, method: 'POST', route: '/stage/lyrics/clock', body: clockBody, token: conn.token, timeoutMs: requestTimeoutMs });
                if (res.ok) {
                    const at = Date.now();
                    active.lastClockAt = at;
                    active.lastClockPositionMs = positionMs;
                    active.lastClockPaused = paused;
                    if (durationMs > 0) active.lastClockDurationMs = durationMs;
                    retryAt = 0;
                    clearError();
                    lastStatus.lastOkAt = at;
                    lastStatus.lastClockAt = at;
                    syncStatus();
                } else if (res.status === 409) {
                    const code = String(res.error || '');
                    // 会话被替换/清空/无时钟：下一拍重新 POST。
                    active = null;
                    retryAt = 0;
                    clearError();
                    syncStatus();
                    note('info', '[Link] Stage 会话已变化（' + (code || '409') + '），重新投送');
                } else {
                    retryAt = now + retryMs;
                    setError(res.error || ('http-' + res.status));
                    logThrottled('clock:' + lastStatus.lastError, '[Link] Stage 时钟同步失败：' + lastStatus.lastError);
                    if (res.status === 401) {
                        lastConnReadAt = 0;
                        lastConnSig = '';
                        refreshConnection(true);
                    }
                    syncStatus();
                }
            }
        } catch (error) {
            retryAt = Date.now() + retryMs;
            setError(String(error?.message || error));
            logThrottled('tick:' + lastStatus.lastError, '[Link] Stage 投送异常：' + lastStatus.lastError);
        } finally {
            ticking = false;
            if (tickAgain) {
                tickAgain = false;
                if (running && !stopped) void tick();
            }
        }
    };

    let loopTimer = null;
    const schedule = (delay) => {
        if (!running || stopped) return;
        if (loopTimer) clearTimeout(loopTimer);
        loopTimer = setTimeout(() => {
            loopTimer = null;
            if (!running || stopped) return;
            void tick().finally(() => {
                if (running && !stopped) schedule(tickMs);
            });
        }, Math.max(0, Math.round(delay)));
        loopTimer.unref?.();
    };

    const start = () => {
        if (running || stopped) return;
        running = true;
        schedule(0);
    };

    /** 立即检查一次（连接/断开/切角色/歌词变化后调用），不等待结果。 */
    const poke = () => {
        if (!running || stopped) return;
        schedule(0);
    };

    const stop = async ({ clear = false } = {}) => {
        running = false;
        if (loopTimer) clearTimeout(loopTimer);
        loopTimer = null;
        if (clear) {
            try {
                await clearNow();
            } catch {
                /* ignore */
            }
        }
        stopped = true;
    };

    // 预先同步一次连接状态，让 controlStatus.stage 在首拍前就带 available/connectionFile。
    try {
        refreshConnection(true);
    } catch {
        /* ignore */
    }

    return {
        start,
        stop,
        poke,
        tick,
        clearNow,
        refreshConnection,
        status: () => {
            syncStatus();
            return { ...lastStatus };
        },
        getConnection: () => connection,
    };
};

module.exports = {
    CONNECTION_FILE_NAME,
    DEFAULT_TICK_MS,
    DEFAULT_CLOCK_INTERVAL_MS,
    connectionCandidates,
    readConnectionFile,
    findStageConnection,
    formatLrcTime,
    wireLyricsToStage,
    pickStageLyrics,
    desiredTrackKey,
    buildStagePayload,
    httpJson,
    createStagePusher,
};
