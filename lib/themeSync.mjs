// lib/themeSync.mjs
// 主题同步辅助：读取本机当前主题（flat）、flat → folium.theme.apply 的 DualThemeInput、主题覆盖控制器。
// Folia 1.10 的 folium.theme.apply({light, dark}) 接受两侧配色；控制端/被控端只拿得到一份 flat theme，
// 这里把同一套配色同时填进 light 与 dark（isDaylight 只作状态回显，不参与 apply）。
// 写入限制 1 次/秒、20 次/分钟；custom-preferred 时等用户/覆盖状态变化再试；release 不计数。

export const THEME_LIMITS = { minIntervalMs: 1050, windowMs: 60000, maxPerWindow: 20, retryMs: 1200, customPreferredRetryMs: 2500 };

export function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

const HEX6 = /^#[0-9a-f]{6}$/i;
const HEX3 = /^#[0-9a-f]{3}$/i;

/** 把 CSS 颜色规整成 FoliumThemeInput 接受的 hex（#rgb/#rrggbb）；不认识的返回 ''。 */
export function toHexColor(value) {
    const raw = String(value ?? '').trim();
    if (HEX6.test(raw)) return raw.toLowerCase();
    if (HEX3.test(raw)) return ('#' + raw[1] + raw[1] + raw[2] + raw[2] + raw[3] + raw[3]).toLowerCase();
    const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(raw);
    if (rgb) {
        if (rgb[4] !== undefined && Number(rgb[4]) === 0) return '';
        const channels = [rgb[1], rgb[2], rgb[3]].map(part => Math.min(255, Math.max(0, Number(part))));
        return '#' + channels.map(part => part.toString(16).padStart(2, '0')).join('');
    }
    return '';
}

/** flat theme（state.theme / 本机 getCurrent() 的平铺形状）→ folium.theme.apply 的输入。 */
export function flatThemeToInput(flat) {
    const source = flat && typeof flat === 'object' ? flat : {};
    const input = {};
    const name = String(source.name ?? '').trim();
    if (name) input.name = name.slice(0, 200);
    for (const key of ['accentColor', 'primaryColor', 'secondaryColor', 'backgroundColor']) {
        const color = toHexColor(source[key]);
        if (color) input[key] = color;
    }
    if (Array.isArray(source.wordColors)) {
        const words = [];
        const seen = new Set();
        for (const entry of source.wordColors) {
            if (!entry || typeof entry !== 'object') continue;
            const word = String(entry.word ?? '').trim().slice(0, 200);
            const color = toHexColor(entry.color);
            if (!word || !color) continue;
            const key = word + '|' + color;
            if (seen.has(key)) continue;
            seen.add(key);
            words.push({ word, color });
            if (words.length >= 64) break;
        }
        if (words.length > 0) input.wordColors = words;
    }
    return input;
}

/** 读取本机当前主题的 flat 形状（与 state.theme 同形）；宿主没有 folium.theme.getCurrent 时返回 null。 */
export function flatThemeFromCurrent(folium) {
    try {
        const theme = folium?.theme?.getCurrent?.() ?? null;
        if (!theme) return null;
        const words = Array.isArray(theme.wordColors) ? theme.wordColors.slice(0, 80) : [];
        return {
            name: String(theme.name ?? ''),
            accentColor: String(theme.accentColor ?? ''),
            primaryColor: String(theme.primaryColor ?? ''),
            secondaryColor: String(theme.secondaryColor ?? ''),
            backgroundColor: String(theme.backgroundColor ?? ''),
            isDaylight: Boolean(theme.isDaylight),
            wordColors: words
                .map(entry => ({ word: String(entry?.word ?? ''), color: String(entry?.color ?? '') }))
                .filter(entry => entry.word && entry.color),
        };
    } catch {
        return null;
    }
}

/**
 * 主题覆盖控制器：维护一个期望的 remote theme；apply 失败（限流/用户偏好自定义主题）时按间隔重试。
 * 用户自己选主题导致覆盖结束时，是否重新覆盖由调用方决定：被控端不重试；控制端接受主题时重新 apply。
 * @param {{folium: any, log?: any, minIntervalMs?: number, retryMs?: number, customPreferredRetryMs?: number, onUnavailable?: Function}} options
 */
export function createThemeController({ folium, log, minIntervalMs = THEME_LIMITS.minIntervalMs, retryMs = THEME_LIMITS.retryMs, customPreferredRetryMs = THEME_LIMITS.customPreferredRetryMs, onUnavailable = null }) {
    const modId = String(folium?.modId || 'folia-link');
    let desired = null;
    let desiredKey = '';
    let lastAppliedKey = '';
    let lastAttemptAt = 0;
    let lastReason = '';
    let timer = null;
    let disposed = false;
    let idleWaiters = [];
    let warnedUnavailable = false;

    const themeApi = () => {
        const theme = folium && folium.theme ? folium.theme : null;
        if (!theme || typeof theme.apply !== 'function' || typeof theme.release !== 'function') return null;
        return theme;
    };

    const oursOnScreen = () => {
        try {
            const override = folium?.theme?.getOverride?.();
            return Boolean(override && override.modId === modId);
        } catch {
            return false;
        }
    };

    const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
    };

    const resolveIdle = () => {
        if (desired && !(oursOnScreen() && lastAppliedKey === desiredKey)) return;
        const waiters = idleWaiters;
        idleWaiters = [];
        waiters.forEach(resolve => resolve());
    };

    const schedule = (delay) => {
        if (disposed) return;
        clearTimer();
        timer = setTimeout(() => {
            timer = null;
            tick();
        }, Math.max(0, Math.round(delay)));
    };

    const tick = () => {
        if (disposed || !desired) {
            resolveIdle();
            return;
        }
        const api = themeApi();
        if (!api) {
            if (!warnedUnavailable) {
                warnedUnavailable = true;
                try {
                    log?.warn?.('[Link] 当前 Folia 版本没有 folium.theme.apply/release（需要 1.10+），主题同步不可用');
                } catch {
                    /* ignore */
                }
                onUnavailable?.();
            }
            desired = null;
            desiredKey = '';
            lastReason = 'unavailable';
            resolveIdle();
            return;
        }
        // 已经是我们的覆盖、且内容没变：不重复 apply（无变化写入虽不计数，但没必要）。
        if (oursOnScreen() && lastAppliedKey === desiredKey) {
            resolveIdle();
            return;
        }
        const now = Date.now();
        if (lastAttemptAt > 0 && now - lastAttemptAt < minIntervalMs) {
            schedule(minIntervalMs - (now - lastAttemptAt) + 5);
            return;
        }
        lastAttemptAt = now;
        let result;
        try {
            result = api.apply({ light: desired, dark: desired });
        } catch (error) {
            try {
                log?.warn?.('[Link] 应用主题失败', error);
            } catch {
                /* ignore */
            }
            lastReason = 'error';
            schedule(retryMs);
            return;
        }
        if (result && result.ok) {
            lastAppliedKey = desiredKey;
            lastReason = '';
            resolveIdle();
            return;
        }
        const reason = String(result?.reason || 'rate-limited');
        lastReason = reason;
        if (reason === 'stopped') {
            desired = null;
            desiredKey = '';
            resolveIdle();
            return;
        }
        if (reason === 'custom-preferred') {
            schedule(customPreferredRetryMs);
            return;
        }
        // rate-limited 或未知原因：按 retryMs 重试（未知原因不当成立即失败）。
        schedule(retryMs);
    };

    /** 期望显示这份 remote theme（flat）；相同内容且已生效时不重复写。 */
    const apply = (flat) => {
        if (disposed) return { ok: false, reason: 'disposed' };
        const input = flatThemeToInput(flat);
        const key = stableStringify(input);
        if (desired && desiredKey === key) {
            schedule(0);
            return { ok: true, queued: true, unchanged: true };
        }
        desired = input;
        desiredKey = key;
        lastAttemptAt = 0;
        schedule(0);
        return { ok: true, queued: true };
    };

    /** 立刻重试（例如 theme.overrideChanged 的 writable 变为 true）。 */
    const retryNow = ({ force = false } = {}) => {
        if (disposed || !desired) return;
        if (force) lastAttemptAt = 0;
        schedule(0);
    };

    /** 释放本模组的主题覆盖；清掉期望值。 */
    const release = () => {
        desired = null;
        desiredKey = '';
        lastAppliedKey = '';
        lastReason = '';
        clearTimer();
        const api = themeApi();
        if (!api) {
            resolveIdle();
            return false;
        }
        try {
            const released = api.release();
            resolveIdle();
            return Boolean(released);
        } catch (error) {
            try {
                log?.warn?.('[Link] 释放主题覆盖失败', error);
            } catch {
                /* ignore */
            }
            resolveIdle();
            return false;
        }
    };

    const whenIdle = () => {
        if (!desired || (oursOnScreen() && lastAppliedKey === desiredKey)) return Promise.resolve();
        return new Promise((resolve) => {
            idleWaiters.push(resolve);
        });
    };

    const dispose = () => {
        disposed = true;
        clearTimer();
        desired = null;
        desiredKey = '';
        resolveIdle();
    };

    return {
        apply,
        release,
        retryNow,
        whenIdle,
        dispose,
        hasDesired: () => Boolean(desired),
        getDesired: () => desired,
        isApplied: oursOnScreen,
        getLastReason: () => lastReason,
        releaseOnDispose: () => {
            try {
                return release();
            } catch {
                return false;
            }
        },
    };
}
