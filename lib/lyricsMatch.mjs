// lib/lyricsMatch.mjs
// 控制端本机歌词匹配：优先 folium.omni（宿主已登录的在线音源）搜歌 + getLyrics；
// 找不到/不可用时，用轻量公共源 LRCLIB 兜底（只发送歌名/歌手/时长，不发 token、设备名、语言等）。
// 全程异步、带超时/缓存/并发去重，失败返回 null，不阻塞面板。纯函数（parseLrc/pickBestSong/相似度）可无 DOM 测。
// 匹配结果只用于控制端面板显示/显式回写，不替换 Folia 本机歌词。

const LRCLIB_SEARCH = 'https://lrclib.net/api/search';
const MAX_LINES = 2000;

/** 归一化歌名/歌手：小写、去括号补充说明、去 feat/live 等后缀、去空白与标点符号。 */
export function normText(value) {
    return String(value ?? '')
        .toLowerCase()
        .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
        .replace(/\b(feat|ft|featuring|live|remaster(?:ed)?|version|edit|mix|instrumental|off vocal)\b\.?/g, ' ')
        .replace(/[\s\p{P}\p{S}]+/gu, '');
}

const bigrams = (text) => {
    const set = new Set();
    const value = String(text || '');
    if (value.length === 1) set.add(value);
    for (let i = 0; i < value.length - 1; i += 1) set.add(value.slice(i, i + 2));
    return set;
};

/** Dice 相似度（按字符二元组），中文/英文都可用。 */
export function similarity(a, b) {
    const left = normText(a);
    const right = normText(b);
    if (!left || !right) return 0;
    if (left === right) return 1;
    const A = bigrams(left);
    const B = bigrams(right);
    if (A.size === 0 || B.size === 0) return 0;
    let overlap = 0;
    A.forEach((item) => {
        if (B.has(item)) overlap += 1;
    });
    return (2 * overlap) / (A.size + B.size);
}

/** 从 omni 搜索结果里挑最像的一首；标题相似度太低时宁可不匹配（避免配错歌）。 */
export function pickBestSong(songs, track) {
    const list = Array.isArray(songs) ? songs.filter(song => song && typeof song === 'object') : [];
    if (list.length === 0) return null;
    const title = String(track?.title ?? '');
    const artist = String(track?.artist ?? '');
    let best = null;
    let bestScore = -1;
    let bestSimilarity = 0;
    for (const song of list) {
        const titleSim = similarity(song.title, title);
        const artistSim = similarity(song.artist, artist);
        const score = titleSim + (artistSim > 0.35 ? 0.35 : 0) + (normText(song.title) === normText(title) ? 0.2 : 0);
        if (score > bestScore) {
            bestScore = score;
            best = song;
            bestSimilarity = titleSim;
        }
    }
    if (!best) return null;
    if (bestSimilarity < 0.45 && !(list.length === 1 && bestSimilarity > 0)) return null;
    return best;
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** 解析 LRC 文本为 wire 行 [{s,e,t,tr,ro,w}]；同一时间戳的第二行作为翻译；无时间戳的元数据行忽略。 */
export function parseLrc(text) {
    const source = String(text ?? '');
    if (!source.trim()) return [];
    const raw = source.split(/\r?\n/);
    const entries = [];
    let order = 0;
    for (const line of raw) {
        if (!line || !line.trim()) continue;
        if (/^\s*\[offset\s*:/i.test(line)) continue;
        const tags = [];
        TIME_TAG.lastIndex = 0;
        let match = TIME_TAG.exec(line);
        while (match) {
            const minutes = Number(match[1]);
            const seconds = Number(match[2]);
            const fraction = match[3] ? Number(String(match[3]).padEnd(3, '0').slice(0, 3)) / 1000 : 0;
            const time = minutes * 60 + seconds + fraction;
            if (Number.isFinite(time)) tags.push(time);
            match = TIME_TAG.exec(line);
        }
        if (tags.length === 0) continue;
        const textPart = line.replace(TIME_TAG, '').replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
        if (!textPart) continue;
        for (const time of tags) {
            entries.push({ s: time, text: textPart, order });
            order += 1;
        }
    }
    if (entries.length === 0) return [];
    entries.sort((a, b) => a.s - b.s || a.order - b.order);
    const groups = [];
    for (const entry of entries) {
        const last = groups[groups.length - 1];
        if (last && Math.abs(last.s - entry.s) < 0.02) {
            if (!last.t) last.t = entry.text;
            else if (!last.tr && entry.text !== last.t) last.tr = entry.text;
        } else {
            groups.push({ s: entry.s, t: entry.text, tr: '' });
        }
    }
    const lines = [];
    for (let i = 0; i < groups.length; i += 1) {
        const group = groups[i];
        if (!group.t && !group.tr) continue;
        const next = groups[i + 1];
        const start = Number(group.s.toFixed(3));
        let end = next ? Number(next.s.toFixed(3)) : Number((group.s + 5).toFixed(3));
        if (!(end > start)) end = Number((start + 0.5).toFixed(3));
        lines.push({ s: start, e: end, t: group.t || group.tr || '', tr: group.tr || '', ro: '', w: [] });
        if (lines.length >= MAX_LINES) break;
    }
    return lines;
}

/** 无时间戳的纯文本歌词：按远程曲目时长均分（只作兜底；没有时长就放弃）。 */
export function parsePlainLyrics(text, duration) {
    const total = Number(duration);
    if (!(total > 0)) return [];
    const rows = String(text ?? '').split(/\r?\n/).map(row => row.replace(/\[[^\]]*\]/g, '').trim()).filter(Boolean);
    if (rows.length < 2) return [];
    const step = total / rows.length;
    return rows.slice(0, MAX_LINES).map((row, index) => ({
        s: Number((index * step).toFixed(3)),
        e: Number(((index + 1) * step).toFixed(3)),
        t: row,
        tr: '',
        ro: '',
        w: [],
    }));
}

/** 读 Folia 本机当前歌词，转 wire 行。 */
export function linesFromFolium(folium, maxLines = MAX_LINES) {
    let lines = [];
    try {
        lines = folium?.lyrics?.getLines?.() || [];
    } catch {
        return [];
    }
    return lines.slice(0, maxLines).map((line) => ({
        s: Number(line?.startTime ?? 0) || 0,
        e: Number(line?.endTime ?? 0) || 0,
        t: String(line?.fullText ?? ''),
        tr: line?.translation ? String(line.translation) : '',
        ro: line?.romanization ? String(line.romanization) : '',
        w: (Array.isArray(line?.words) ? line.words : []).slice(0, 400).map(word => ({
            t: String(word?.text ?? ''),
            s: Number(word?.startTime ?? 0) || 0,
            e: Number(word?.endTime ?? 0) || 0,
        })),
    })).filter(line => line.t || line.tr);
}

/** omni getLyrics 结果 → wire 歌词文档。 */
export function normalizeOmniLyrics(result, track, providerId = '') {
    const lines = Array.isArray(result?.lines) ? result.lines : [];
    if (lines.length < 2) return null;
    const mapped = lines.slice(0, MAX_LINES).map((line) => ({
        s: Number(line?.startTime ?? 0) || 0,
        e: Number(line?.endTime ?? 0) || 0,
        t: String(line?.fullText ?? ''),
        tr: line?.translation ? String(line.translation) : '',
        ro: line?.romanization ? String(line.romanization) : '',
        w: (Array.isArray(line?.words) ? line.words : []).slice(0, 400).map(word => ({
            t: String(word?.text ?? ''),
            s: Number(word?.startTime ?? 0) || 0,
            e: Number(word?.endTime ?? 0) || 0,
        })),
    })).filter(line => line.t || line.tr);
    if (mapped.length < 2) return null;
    return {
        key: String(track?.key ?? ''),
        title: String(track?.title ?? ''),
        artist: String(track?.artist ?? ''),
        source: 'omni:' + String(providerId || 'online'),
        lines: mapped,
    };
}

const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('timeout:' + (label || 'request')));
    }, Math.max(1, ms));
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

const defaultFetchText = (folium) => async (url, { timeoutMs = 8000 } = {}) => {
    const net = folium?.net;
    if (net && typeof net.fetch === 'function') {
        const response = await net.fetch(url, { method: 'GET', timeoutMs, headers: { accept: 'application/json' } });
        if (!response || response.ok === false) throw new Error('http-' + (response?.status || 'error'));
        return response.text();
    }
    if (typeof globalThis.fetch === 'function') {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
            const response = await globalThis.fetch(url, { headers: { accept: 'application/json' }, signal: controller?.signal });
            if (!response || response.ok === false) throw new Error('http-' + (response?.status || 'error'));
            return await response.text();
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    throw new Error('no-fetch');
};

const pickLrclibCandidate = (list, track) => {
    const candidates = (Array.isArray(list) ? list : []).filter(item => item && typeof item === 'object' && (item.syncedLyrics || item.plainLyrics));
    if (candidates.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const item of candidates) {
        const titleSim = similarity(item.trackName, track?.title);
        const artistSim = similarity(item.artistName, track?.artist);
        let score = titleSim + (artistSim > 0.35 ? 0.35 : 0);
        if (item.syncedLyrics) score += 0.15;
        if (Number.isFinite(Number(item.duration)) && Number(track?.duration) > 0) {
            const diff = Math.abs(Number(item.duration) - Number(track.duration));
            if (diff <= 3) score += 0.1;
            else if (diff > 30) score -= 0.2;
        }
        if (score > bestScore) {
            bestScore = score;
            best = item;
        }
    }
    if (!best) return null;
    const titleSim = similarity(best.trackName, track?.title);
    if (titleSim < 0.4 && !(candidates.length === 1 && titleSim > 0)) return null;
    return best;
};

/**
 * 创建匹配器：match(track) → wire 歌词文档或 null（永不 reject）。
 * @param {{folium:any, log?:any, omni?:any, fetchText?:Function|false|null, timeoutMs?:number, cacheMs?:number, fallback?:boolean}} options
 */
export function createLyricsMatcher({ folium, log, omni = null, fetchText = undefined, timeoutMs = 9000, cacheMs = 10 * 60 * 1000, fallback = true } = {}) {
    const cache = new Map();
    const inflight = new Map();
    const warn = (...args) => {
        try {
            log?.warn?.(...args);
        } catch {
            /* ignore */
        }
    };
    const fetchImpl = fetchText === false || fetchText === null ? null : (typeof fetchText === 'function' ? fetchText : (fallback ? defaultFetchText(folium) : null));
    const omniApi = omni || (folium && folium.omni) || null;

    const cacheKeyOf = (track) => String(track?.key || '') || ((String(track?.title || '') + '|' + String(track?.artist || '')).trim() || 'unknown');

    const lookupOmni = async (track) => {
        if (!omniApi || typeof omniApi.searchSongs !== 'function' || typeof omniApi.getLyrics !== 'function') return null;
        const title = String(track?.title || '').trim();
        if (!title) return null;
        const query = [title, String(track?.artist || '').trim()].filter(Boolean).join(' ').slice(0, 200);
        const page = await withTimeout(omniApi.searchSongs(query, { limit: 10 }), timeoutMs, 'omni-search');
        const songs = Array.isArray(page?.items) ? page.items : (Array.isArray(page) ? page : []);
        const best = pickBestSong(songs, track);
        if (!best) return null;
        const lyrics = await withTimeout(omniApi.getLyrics(best), timeoutMs, 'omni-lyrics');
        if (!lyrics || lyrics.isPureMusic) return null;
        return normalizeOmniLyrics(lyrics, track, best.source || '');
    };

    const lookupPublic = async (track) => {
        if (!fetchImpl) return null;
        const title = String(track?.title || '').trim();
        const artist = String(track?.artist || '').trim();
        if (!title && !artist) return null;
        const query = [title ? 'track_name=' + encodeURIComponent(title) : '', artist ? 'artist_name=' + encodeURIComponent(artist) : ''].filter(Boolean).join('&');
        const raw = await withTimeout(fetchImpl(LRCLIB_SEARCH + '?' + query, { timeoutMs: Math.min(timeoutMs, 8000) }), timeoutMs, 'lrclib-search');
        let list;
        try {
            list = JSON.parse(raw);
        } catch {
            return null;
        }
        const best = pickLrclibCandidate(list, track);
        if (!best) return null;
        let lines = [];
        let source = 'lrclib';
        if (best.syncedLyrics) {
            lines = parseLrc(best.syncedLyrics);
        }
        if (lines.length < 2 && best.plainLyrics) {
            const duration = Number(best.duration) > 0 ? Number(best.duration) : Number(track?.duration) || 0;
            lines = parsePlainLyrics(best.plainLyrics, duration);
            if (lines.length >= 2) source = 'lrclib:plain';
        }
        if (lines.length < 2) return null;
        return {
            key: String(track?.key ?? ''),
            title: String(track?.title ?? ''),
            artist: String(track?.artist ?? ''),
            source,
            lines,
        };
    };

    const match = (track) => {
        const key = cacheKeyOf(track);
        const cached = cache.get(key);
        if (cached && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.result);
        if (inflight.has(key)) return inflight.get(key);
        const promise = (async () => {
            let result = null;
            try {
                result = await lookupOmni(track);
            } catch (error) {
                warn('[Link] 本机在线音源匹配歌词失败（尝试公共源兜底）', error);
            }
            if (!result) {
                try {
                    result = await lookupPublic(track);
                } catch (error) {
                    warn('[Link] 公共歌词源匹配失败', error);
                }
            }
            cache.set(key, { at: Date.now(), result });
            if (cache.size > 40) {
                const oldest = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)[0];
                if (oldest) cache.delete(oldest[0]);
            }
            return result;
        })().finally(() => {
            inflight.delete(key);
        });
        inflight.set(key, promise);
        return promise;
    };

    return {
        match,
        clear: () => {
            cache.clear();
            inflight.clear();
        },
        getCached: (track) => {
            const cached = cache.get(cacheKeyOf(track));
            return cached ? cached.result : null;
        },
        updateTrackDuration: () => undefined,
        cacheKeyOf,
    };
}

export { LRCLIB_SEARCH, MAX_LINES };
