// lib/styleSync.mjs
// 歌词样式写入器：把 mode / background / intensity / tuning 的「期望值」合并后，按 Folia 的写入限流
// （每种写入 1 次/秒、20 次/分钟；无变化的写入不计数）排队落地。宿主与控制端共用：
//   - 被控端：执行 setStyle/setBackground/setIntensity/setTuning/resetStyle/applyStyle 命令；
//   - 控制端：接受样式时应用被控端样式、回弹本机修改、恢复本机快照。
// 关键约束：
//   * 写之前先读当前值，已相等就不写（避免无意义重建渲染器、也避免把自己的写入当成新变化）；
//   * 限流/失败（rate-limited、未知 reason、TypeError）都不丢期望值：保留最新期望，按间隔重试/合并；
//   * 未知模式/背景/参数直接忽略（不整块失败），通过 onUnsupported 通知调用方；
//   * tuning 的目标模式 = 本次 patch 的 mode（或当前/待切换模式）；先切模式再写该模式参数；未知键/类型不符忽略。

export const STYLE_MODES = ['calm', 'normal', 'chaotic'];
export const STYLE_LIMITS = { minIntervalMs: 1050, windowMs: 60000, maxPerWindow: 20, retryMs: 1100 };

/** 对象键排序的稳定序列化，用于内容比较/去重。 */
export function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

const isValidIntensity = value => STYLE_MODES.includes(value);

const validTuningValue = (meta, value) => {
    if (!meta || typeof meta !== 'object') return false;
    if (meta.type === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (meta.type === 'boolean') return typeof value === 'boolean';
    if (meta.type === 'choice') return typeof value === 'string' && Array.isArray(meta.options) && meta.options.includes(value);
    // 不认识的参数类型：不碰（Folia 约定：leave a key whose type you do not know alone）。
    return false;
};

/**
 * @param {{
 *   folium: any,
 *   log?: {info?: Function, warn?: Function, error?: Function},
 *   minIntervalMs?: number,
 *   maxPerWindow?: number,
 *   windowMs?: number,
 *   retryMs?: number,
 *   onUnsupported?: (info: {kind: 'mode'|'background'|'tuning', id?: string, key?: string}) => void,
 * }} options
 */
export function createStyleWriter({ folium, log, minIntervalMs = STYLE_LIMITS.minIntervalMs, maxPerWindow = STYLE_LIMITS.maxPerWindow, windowMs = STYLE_LIMITS.windowMs, retryMs = STYLE_LIMITS.retryMs, onUnsupported = null }) {
    const visualizer = folium && folium.visualizer ? folium.visualizer : null;
    const warn = (...args) => {
        try {
            log?.warn?.(...args);
        } catch {
            /* ignore */
        }
    };
    const info = (...args) => {
        try {
            log?.info?.(...args);
        } catch {
            /* ignore */
        }
    };
    const hasApi = () => Boolean(visualizer && typeof visualizer.setMode === 'function' && typeof visualizer.getMode === 'function');

    /** 期望值：undefined 表示不需要改；tuning = {mode, values:{key:value}}。 */
    const desired = { mode: undefined, background: undefined, intensity: undefined, tuning: null };
    const lastWriteAt = { mode: 0, background: 0, intensity: 0, tuning: 0 };
    const writeTimes = { mode: [], background: [], intensity: [], tuning: [] };
    /** 每种写入最近一次被拒原因（调试/测试用）。 */
    const lastRefusal = { mode: '', background: '', intensity: '', tuning: '' };
    let timer = null;
    let disposed = false;
    let busy = false;
    let idleWaiters = [];

    const currentMode = () => {
        try {
            return String(visualizer?.getMode?.() ?? '');
        } catch {
            return '';
        }
    };
    const currentBackground = () => {
        try {
            return String(visualizer?.getBackground?.() ?? '');
        } catch {
            return '';
        }
    };
    const currentIntensity = () => {
        try {
            return String(visualizer?.getAnimationIntensity?.() ?? 'normal');
        } catch {
            return 'normal';
        }
    };
    const listModes = () => {
        try {
            const list = visualizer?.listModes?.();
            return Array.isArray(list) ? list : [];
        } catch {
            return [];
        }
    };
    const listBackgrounds = () => {
        try {
            const list = visualizer?.listBackgrounds?.();
            return Array.isArray(list) ? list : [];
        } catch {
            return [];
        }
    };
    const getTuning = (mode) => {
        try {
            const value = visualizer?.getTuning?.(mode);
            return value && typeof value === 'object' ? value : {};
        } catch {
            return {};
        }
    };

    const prune = (kind, now) => {
        const list = writeTimes[kind];
        while (list.length > 0 && now - list[0] >= windowMs) list.shift();
        return list;
    };

    /** 该种写入还要等多久（毫秒）；0 表示现在可写。 */
    const waitFor = (kind, now) => {
        const list = prune(kind, now);
        let wait = 0;
        if (list.length >= maxPerWindow) wait = Math.max(wait, list[0] + windowMs - now);
        const last = lastWriteAt[kind] || 0;
        if (last > 0) wait = Math.max(wait, last + minIntervalMs - now);
        return Math.max(0, wait);
    };

    const record = (kind, now) => {
        lastWriteAt[kind] = now;
        writeTimes[kind].push(now);
    };

    const unsupported = (payload) => {
        try {
            onUnsupported?.(payload);
        } catch {
            /* ignore */
        }
    };

    const hasPending = () => desired.mode !== undefined
        || desired.background !== undefined
        || desired.intensity !== undefined
        || Boolean(desired.tuning && desired.tuning.values && Object.keys(desired.tuning.values).length > 0);

    const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
    };

    const resolveIdle = () => {
        if (hasPending() || timer || busy) return false;
        const waiters = idleWaiters;
        idleWaiters = [];
        waiters.forEach(resolve => resolve());
        return true;
    };

    const schedule = (delay) => {
        if (disposed) return;
        clearTimer();
        timer = setTimeout(() => {
            timer = null;
            tick();
        }, Math.max(0, Math.round(delay)));
    };

    /** 下一次该多久后再试：按每种待写项各自的间隔/窗口算最小值。 */
    const nextDelay = (now) => {
        let wait = Infinity;
        const modeToWrite = () => desired.mode !== undefined && currentMode() !== desired.mode;
        const modePending = () => modeToWrite();
        if (desired.mode !== undefined) wait = Math.min(wait, waitFor('mode', now));
        if (desired.background !== undefined) wait = Math.min(wait, waitFor('background', now));
        if (desired.intensity !== undefined) wait = Math.min(wait, waitFor('intensity', now));
        if (desired.tuning && desired.tuning.values && Object.keys(desired.tuning.values).length > 0) {
            const tuningWait = waitFor('tuning', now);
            // 还要先切模式：等模式写进去再写参数，避免空转。
            wait = Math.min(wait, modePending() ? Math.max(tuningWait, waitFor('mode', now)) : tuningWait);
        }
        if (!Number.isFinite(wait)) return retryMs;
        return Math.max(20, wait + 5);
    };

    const tick = () => {
        if (disposed || busy) return;
        if (!hasPending()) {
            resolveIdle();
            return;
        }
        if (!hasApi()) {
            // 宿主没有 visualizer：清空期望，避免无限重试。
            desired.mode = undefined;
            desired.background = undefined;
            desired.intensity = undefined;
            desired.tuning = null;
            if (!hasPending()) resolveIdle();
            return;
        }
        busy = true;
        try {
            const now = Date.now();

            // 1) 歌词动画模式
            if (desired.mode !== undefined) {
                const target = desired.mode;
                if (currentMode() === target) {
                    desired.mode = undefined;
                } else if (waitFor('mode', now) === 0) {
                    const modes = listModes();
                    const exists = modes.some(item => item && item.id === target);
                    if (!exists) {
                        unsupported({ kind: 'mode', id: target });
                        desired.mode = undefined;
                        if (desired.tuning && desired.tuning.mode === target) desired.tuning = null;
                    } else {
                        try {
                            const result = visualizer.setMode(target);
                            record('mode', now);
                            if (result && result.ok === false) {
                                lastRefusal.mode = String(result.reason || 'unknown');
                                if (lastRefusal.mode === 'stopped') {
                                    desired.mode = undefined;
                                    if (desired.tuning && desired.tuning.mode === target) desired.tuning = null;
                                }
                            } else {
                                lastRefusal.mode = '';
                                desired.mode = undefined;
                            }
                        } catch (error) {
                            record('mode', now);
                            warn('[Link] 切歌词模式失败，忽略该值', error);
                            unsupported({ kind: 'mode', id: target });
                            desired.mode = undefined;
                            if (desired.tuning && desired.tuning.mode === target) desired.tuning = null;
                        }
                    }
                }
            }

            // 2) 背景类型
            if (desired.background !== undefined) {
                const target = desired.background;
                if (currentBackground() === target) {
                    desired.background = undefined;
                } else if (waitFor('background', now) === 0) {
                    const exists = listBackgrounds().some(item => item && item.id === target);
                    if (!exists) {
                        unsupported({ kind: 'background', id: target });
                        desired.background = undefined;
                    } else {
                        try {
                            const result = visualizer.setBackground(target);
                            record('background', now);
                            if (result && result.ok === false) {
                                lastRefusal.background = String(result.reason || 'unknown');
                                if (lastRefusal.background === 'stopped') desired.background = undefined;
                            } else {
                                lastRefusal.background = '';
                                desired.background = undefined;
                            }
                        } catch (error) {
                            record('background', now);
                            warn('[Link] 切背景失败，忽略该值', error);
                            unsupported({ kind: 'background', id: target });
                            desired.background = undefined;
                        }
                    }
                }
            }

            // 3) 动画强度
            if (desired.intensity !== undefined) {
                const target = desired.intensity;
                if (!isValidIntensity(target)) {
                    unsupported({ kind: 'intensity', id: String(target) });
                    desired.intensity = undefined;
                } else if (currentIntensity() === target) {
                    desired.intensity = undefined;
                } else if (waitFor('intensity', now) === 0) {
                    try {
                        const result = visualizer.setAnimationIntensity(target);
                        record('intensity', now);
                        if (result && result.ok === false) {
                            lastRefusal.intensity = String(result.reason || 'unknown');
                            if (lastRefusal.intensity === 'stopped') desired.intensity = undefined;
                        } else {
                            lastRefusal.intensity = '';
                            desired.intensity = undefined;
                        }
                    } catch (error) {
                        record('intensity', now);
                        warn('[Link] 改动画强度失败，忽略该值', error);
                        unsupported({ kind: 'intensity', id: target });
                        desired.intensity = undefined;
                    }
                }
            }

            // 4) 当前（或待切换）模式的参数
            if (desired.tuning && desired.tuning.values && Object.keys(desired.tuning.values).length > 0) {
                const tuningMode = desired.tuning.mode || currentMode();
                const modeNow = currentMode();
                const switchPending = desired.mode !== undefined && desired.mode !== modeNow;
                // 模式切换还没落地且目标不同：等下一次 tick（模式先写）；目标就是当前模式（或旧式 setTuning 指定了别的模式）时写参数。
                if (!switchPending && (tuningMode === modeNow || desired.tuning.anyMode === true)) {
                    const modeInfo = listModes().find(item => item && item.id === tuningMode);
                    const schema = modeInfo && modeInfo.tuning && typeof modeInfo.tuning === 'object' ? modeInfo.tuning : null;
                    if (!schema) {
                        if (desired.tuning.mode === tuningMode) desired.tuning = null;
                    } else {
                        const current = getTuning(tuningMode);
                        const patch = {};
                        const keys = [];
                        for (const key of Object.keys(desired.tuning.values)) {
                            const value = desired.tuning.values[key];
                            const meta = schema[key];
                            if (!meta) {
                                // 该模式没有这个参数：忽略。
                                delete desired.tuning.values[key];
                                continue;
                            }
                            if (!validTuningValue(meta, value)) {
                                unsupported({ kind: 'tuning', key, id: tuningMode });
                                delete desired.tuning.values[key];
                                continue;
                            }
                            if (current[key] === value) {
                                delete desired.tuning.values[key];
                                continue;
                            }
                            patch[key] = value;
                            keys.push(key);
                        }
                        if (keys.length === 0) {
                            if (Object.keys(desired.tuning.values).length === 0) desired.tuning = null;
                        } else if (waitFor('tuning', now) === 0) {
                            try {
                                const result = visualizer.setTuning(tuningMode, patch);
                                record('tuning', now);
                                if (result && result.ok === false) {
                                    lastRefusal.tuning = String(result.reason || 'unknown');
                                    if (lastRefusal.tuning === 'stopped') desired.tuning = null;
                                    else {
                                        // 限流/未知原因：去掉本次已尝试的键会丢期望，保留等待重试；但把宿主已钳制/已接受的值同步回来。
                                        // setTuning 返回 ok:false 时没有 tuning 字段，保持期望原样重试。
                                    }
                                } else {
                                    lastRefusal.tuning = '';
                                    const actual = result && result.tuning && typeof result.tuning === 'object' ? result.tuning : null;
                                    keys.forEach((key) => {
                                        if (!desired.tuning || !desired.tuning.values) return;
                                        if (actual && actual[key] !== undefined) {
                                            // 宿主可能钳制/联动改值：以宿主为准，避免反复写。
                                            if (actual[key] === patch[key]) delete desired.tuning.values[key];
                                            else desired.tuning.values[key] = actual[key];
                                        } else {
                                            delete desired.tuning.values[key];
                                        }
                                    });
                                    if (Object.keys(desired.tuning.values).length === 0) desired.tuning = null;
                                }
                            } catch (error) {
                                record('tuning', now);
                                warn('[Link] 写样式参数失败，忽略这些键', error);
                                keys.forEach((key) => {
                                    if (desired.tuning && desired.tuning.values) {
                                        delete desired.tuning.values[key];
                                        unsupported({ kind: 'tuning', key, id: tuningMode });
                                    }
                                });
                                if (desired.tuning && Object.keys(desired.tuning.values).length === 0) desired.tuning = null;
                            }
                        }
                    }
                }
            }
        } finally {
            busy = false;
        }
        if (hasPending()) {
            const delay = nextDelay(Date.now());
            schedule(delay);
        } else {
            resolveIdle();
        }
    };

    const kick = () => {
        if (disposed) return;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        schedule(10);
    };

    /**
     * 合并一个样式 patch：{mode?, background?, intensity?, tuning?:{key:value}}。
     * 未知字段忽略；新值覆盖旧期望（合并/防抖）；不影响未给出的字段。
     */
    const applyPatch = (patch) => {
        if (disposed || !patch || typeof patch !== 'object') return;
        const nextMode = typeof patch.mode === 'string' && patch.mode ? patch.mode : undefined;
        if (nextMode) desired.mode = nextMode;
        if (typeof patch.background === 'string' && patch.background) desired.background = patch.background;
        if (typeof patch.intensity === 'string') desired.intensity = patch.intensity;
        const hasTuning = patch.tuning && typeof patch.tuning === 'object' && !Array.isArray(patch.tuning);
        if (hasTuning) {
            const target = nextMode || desired.mode || (desired.tuning && desired.tuning.mode) || currentMode();
            if (!desired.tuning || desired.tuning.mode !== target) desired.tuning = { mode: target, values: {} };
            for (const key of Object.keys(patch.tuning)) {
                const value = patch.tuning[key];
                if (value === undefined || value === null) continue;
                desired.tuning.values[key] = value;
            }
            if (Object.keys(desired.tuning.values).length === 0) desired.tuning = null;
        }
        // 只切模式且没带参数：之前为旧模式排队的参数已无意义，丢弃。
        if (nextMode && !hasTuning && desired.tuning && desired.tuning.mode !== nextMode) desired.tuning = null;
        kick();
    };

    /** 旧式 setTuning({mode, patch})：只改指定模式的参数，不切模式。 */
    const applyTuning = (mode, patch) => {
        if (disposed || !patch || typeof patch !== 'object' || Array.isArray(patch)) return;
        const target = String(mode || '') || desired.mode || currentMode();
        if (!target) return;
        if (!desired.tuning || desired.tuning.mode !== target) desired.tuning = { mode: target, values: {}, anyMode: true }; else desired.tuning.anyMode = true;
        for (const key of Object.keys(patch)) {
            const value = patch[key];
            if (value === undefined || value === null) continue;
            desired.tuning.values[key] = value;
        }
        if (Object.keys(desired.tuning.values).length === 0) desired.tuning = null;
        kick();
    };

    /** resetStyle：当前模式参数回默认值 + 动画强度回 normal（与旧版行为一致）。 */
    const reset = () => {
        if (disposed) return;
        const mode = desired.mode || currentMode();
        const modeInfo = listModes().find(item => item && item.id === mode);
        const schema = modeInfo && modeInfo.tuning && typeof modeInfo.tuning === 'object' ? modeInfo.tuning : {};
        const defaults = {};
        for (const key of Object.keys(schema)) {
            if (schema[key] && schema[key].defaultValue !== undefined) defaults[key] = schema[key].defaultValue;
        }
        const patch = { intensity: 'normal' };
        if (Object.keys(defaults).length > 0) patch.tuning = defaults;
        applyPatch(patch);
    };

    /** 丢弃所有未落地的期望（切角色/断开时调用）。 */
    const clear = () => {
        desired.mode = undefined;
        desired.background = undefined;
        desired.intensity = undefined;
        desired.tuning = null;
        clearTimer();
        resolveIdle();
    };

    const whenIdle = () => {
        if (!hasPending() && !timer && !busy) return Promise.resolve();
        return new Promise((resolve) => {
            idleWaiters.push(resolve);
        });
    };

    const dispose = () => {
        disposed = true;
        clearTimer();
        desired.mode = undefined;
        desired.background = undefined;
        desired.intensity = undefined;
        desired.tuning = null;
        resolveIdle();
    };

    return {
        applyPatch,
        applyTuning,
        reset,
        clear,
        whenIdle,
        dispose,
        hasPending,
        getPending: () => ({
            mode: desired.mode,
            background: desired.background,
            intensity: desired.intensity,
            tuning: desired.tuning ? { mode: desired.tuning.mode, values: { ...desired.tuning.values } } : null,
        }),
        getLastRefusal: () => ({ ...lastRefusal }),
        isAvailable: hasApi,
    };
}

/** 读本机当前样式，用于「接受样式」快照或显式把本机样式应用到被控端。 */
export function captureStyle(folium) {
    const visualizer = folium && folium.visualizer ? folium.visualizer : null;
    if (!visualizer || typeof visualizer.getMode !== 'function') return null;
    try {
        const mode = String(visualizer.getMode() ?? '');
        const snapshot = {
            mode,
            background: typeof visualizer.getBackground === 'function' ? String(visualizer.getBackground() ?? '') : '',
            intensity: typeof visualizer.getAnimationIntensity === 'function' ? String(visualizer.getAnimationIntensity() ?? 'normal') : 'normal',
            tuning: mode && typeof visualizer.getTuning === 'function' ? (visualizer.getTuning(mode) || {}) : {},
        };
        return snapshot;
    } catch {
        return null;
    }
}

/** 把快照转成 writer 能直接消费的 patch。 */
export function snapshotToPatch(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    const patch = {};
    if (typeof snapshot.mode === 'string' && snapshot.mode) patch.mode = snapshot.mode;
    if (typeof snapshot.background === 'string' && snapshot.background) patch.background = snapshot.background;
    if (isValidIntensity(snapshot.intensity)) patch.intensity = snapshot.intensity;
    if (snapshot.tuning && typeof snapshot.tuning === 'object' && Object.keys(snapshot.tuning).length > 0) patch.tuning = { ...snapshot.tuning };
    return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * 把被控端 styles 描述转成本机可应用的 patch：
 *   - 本机没有的模式/背景跳过并放进 unsupported（不整块失败）；
 *   - 强度只接受 calm/normal/chaotic；
 *   - 参数随模式：被控端模式本机没有时，参数也不套到本机别的模式上。
 * @param {any} remote state.styles
 * @param {{localModeIds?: Iterable<string>, localBackgroundIds?: Iterable<string>, currentMode?: string}} local
 */
export function buildRemoteStylePatch(remote, local = {}) {
    if (!remote || typeof remote !== 'object') return { patch: null, unsupported: [] };
    const localModes = new Set(Array.from(local.localModeIds || []));
    const localBackgrounds = new Set(Array.from(local.localBackgroundIds || []));
    const unsupported = [];
    const patch = {};
    let modeUnsupported = false;
    if (typeof remote.mode === 'string' && remote.mode) {
        if (localModes.size > 0 && !localModes.has(remote.mode)) {
            unsupported.push({ kind: 'mode', id: remote.mode });
            modeUnsupported = true;
        } else {
            patch.mode = remote.mode;
        }
    }
    if (typeof remote.background === 'string' && remote.background) {
        if (localBackgrounds.size > 0 && !localBackgrounds.has(remote.background)) unsupported.push({ kind: 'background', id: remote.background });
        else patch.background = remote.background;
    }
    if (isValidIntensity(remote.intensity)) patch.intensity = remote.intensity;
    if (!modeUnsupported && remote.tuningValues && typeof remote.tuningValues === 'object' && !Array.isArray(remote.tuningValues)) {
        const tuning = {};
        for (const key of Object.keys(remote.tuningValues)) {
            const value = remote.tuningValues[key];
            if (value === undefined || value === null) continue;
            tuning[key] = value;
        }
        if (Object.keys(tuning).length > 0) patch.tuning = tuning;
    }
    return { patch: Object.keys(patch).length > 0 ? patch : null, unsupported };
}

/** 从本机当前样式组一个完整 patch（显式「应用本机样式到被控端」用）。 */
export function localStylePatch(folium) {
    const snapshot = captureStyle(folium);
    return snapshotToPatch(snapshot);
}
