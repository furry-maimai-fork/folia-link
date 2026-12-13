// client.mjs
// 渲染进程这一半：把 Folia 的播放状态做成快照推给主进程的局域网服务，并执行手机下发的命令。
// 主进程拿不到播放器 API（只有 runtime 快照），所以这里才是「眼睛和手」：播放、队列、歌词都在这边读。

const PUSH_MS = 750;
const POLL_MS = 300;
const QUEUE_CHECK_MS = 2_000;
/** 一次 getQueue 的上限（宿主规定的最大值）。 */
const QUEUE_PAGE = 500;
/** 队列最多搬多少条：再长的队列手机上也没人翻到底。 */
const QUEUE_MAX = 1_000;
/** 歌词最多搬多少行：够长了，避免异常数据一次推几百 KB。 */
const LYRICS_MAX_LINES = 2_000;

const clamp01 = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
};

const seconds = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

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
 * 曲目 key：状态和歌词必须用同一个算法，否则手机会把「同一首歌」判成两首（歌词永远贴不上）。
 *
 * `song.ref` / `song.id` 可能是空字符串（本地文件、某些平台），空字符串不能当 key：
 * 之前 `??` 只兜 null，空串会原样变成 key，手机那边又用「标题|歌手」兜底，两边对不上。
 */
const trackKeyOf = (song) => {
    const raw = String(song?.ref ?? song?.id ?? '').trim();
    if (raw) return raw;
    const title = String(song?.title ?? '').trim();
    const artist = String(song?.artist ?? '').trim();
    return title || artist ? `${title}|${artist}` : '';
};

/**
 * 电脑上可选的歌词样式与背景，连同当前选中的那一个一起给手机。
 *
 * `listModes()` / `listBackgrounds()` 是 Folium 1.8/1.9 的只读接口，不需要权限；
 * 手机在联动设置里直接列出来，点一个就把 `setStyle` / `setBackground` 命令发回来。
 * 老宿主没有这两个接口时返回空列表，手机那边显示「电脑端模组版本太旧」。
 */
const buildStyles = (folium) => {
    const visualizer = folium.visualizer;
    const toItems = (list, withTuning = false) => (Array.isArray(list) ? list : [])
        .map(item => {
            const tuningCount = withTuning && item?.tuning && typeof item.tuning === 'object'
                ? Object.keys(item.tuning).length
                : 0;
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
        folium.log.warn('[Link] 读歌词样式失败', error);
    }
    try {
        if (visualizer?.getTuning && styles.mode) styles.tuningValues = visualizer.getTuning(styles.mode) || {};
    } catch (error) {
        folium.log.warn('[Link] 读样式参数失败', error);
    }
    try {
        if (visualizer?.getBackground) styles.background = String(visualizer.getBackground() ?? '');
        if (visualizer?.listBackgrounds) styles.backgrounds = toItems(visualizer.listBackgrounds());
    } catch (error) {
        folium.log.warn('[Link] 读背景样式失败', error);
    }
    try {
        if (visualizer?.getAnimationIntensity) styles.intensity = String(visualizer.getAnimationIntensity() ?? 'normal');
    } catch (error) {
        folium.log.warn('[Link] 读动画强度失败', error);
    }
    return styles;
};

const buildSnapshot = (folium) => {
    const now = Date.now();
    let playback = null;
    try {
        playback = folium.playback.getState();
    } catch (error) {
        folium.log.warn('[Link] 读播放状态失败', error);
    }
    const song = playback?.song ?? null;
    const position = seconds(playback?.position);
    const duration = seconds(playback?.duration);

    let volume = { volume: 0, muted: false };
    try {
        volume = folium.playback.getVolume();
    } catch (error) {
        folium.log.warn('[Link] 读音量失败', error);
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
                // 前奏里没有「当前行」：给第一行的开始时间，手机好判断什么时候该滚动。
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
        folium.log.warn('[Link] 读歌词失败', error);
    }

    return {
        at: now,
        track: song
            ? {
                key: trackKeyOf(song),
                title: String(song.title ?? ''),
                artist: String(song.artist ?? ''),
                album: song.album ? String(song.album) : '',
                source: song.source ? String(song.source) : '',
            }
            : null,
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
        // 电脑正在用的主题：手机在「电脑版」下直接套用，不再自己生成。
        theme: buildTheme(folium),
        // 电脑上所有的歌词样式与背景，手机联动设置里直接列出来改。
        styles: buildStyles(folium),
        // 电脑 UI 的当前语言（Folia 会把 html lang 同步成 en/zh-CN/zh-TW/in/vi）。
        locale: (typeof document !== 'undefined' && document.documentElement.lang) || '',
    };
};

/**
 * 电脑上正在用的主题（强调色 + 关键词高亮色）。
 *
 * 手机在「电脑版」下直接用这一份，不再自己生成 AI 主题——电脑那边是用户挑过的，
 * 两边颜色一致才不会让人觉得「换了个 App」。老宿主没有 `folium.theme.getCurrent` 就回 null。
 */
const buildTheme = (folium) => {
    try {
        const theme = folium.theme?.getCurrent?.() ?? null;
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
    } catch (error) {
        folium.log?.warn?.('[Link] 读主题失败（宿主可能没有 folium.theme）', error);
        return null;
    }
};

/**
 * 电脑上正在显示的歌词，做成手机能直接用的格式。
 *
 * 手机不再自己按歌名/歌手去猜：电脑这边有原版歌词源和用户的手动匹配，屏幕上是什么就发什么，
 * 逐字时间也一并给。返回 null 表示当前没有可用歌词（纯音乐/还没加载）。
 */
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
        lines: mapped,
    };
};

/**
 * 读完整队列。
 *
 * App 的「队列」页要的是整份队列，不是当前附近几首；`getQueue` 一次最多 500 条，
 * 所以按 `version` 一页页往后翻，翻到队列尾或上限为止。版本变了说明队列换了，
 * 手头这半份已经过期，直接放弃（下一次会从头读）。
 */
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
        items: items.slice(0, QUEUE_MAX).map(item => ({
            i: Number(item?.index ?? 0),
            t: String(item?.song?.title ?? ''),
            a: String(item?.song?.artist ?? ''),
        })),
    };
};

const runCommand = async (folium, entry) => {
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
        case 'setStyle': {
            // 手机联动设置里点了某个歌词样式：和用户在电脑面板里点一样。
            const result = folium.visualizer?.setMode?.(String(value ?? ''));
            if (result && result.ok === false) folium.log.warn(`[Link] 换歌词样式被拒绝：${result.reason}`);
            break;
        }
        case 'setBackground': {
            const result = folium.visualizer?.setBackground?.(String(value ?? ''));
            if (result && result.ok === false) folium.log.warn(`[Link] 换背景被拒绝：${result.reason}`);
            break;
        }
        case 'setIntensity': {
            const result = folium.visualizer?.setAnimationIntensity?.(String(value ?? 'normal'));
            if (result && result.ok === false) folium.log.warn(`[Link] 改动画强度被拒绝：${result.reason}`);
            break;
        }
        case 'setTuning': {
            // 手机「更多设置」里拖参数：value = { mode, patch }
            const payload = value && typeof value === 'object' ? value : {};
            const mode = String(payload.mode ?? '');
            const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : null;
            if (mode && patch && folium.visualizer?.setTuning) {
                const result = folium.visualizer.setTuning(mode, patch);
                if (result && result.ok === false) folium.log.warn(`[Link] 改样式参数被拒绝：${result.reason}`);
            }
            break;
        }
        case 'resetStyle': {
            // 恢复默认：当前内置样式的每个可调参数写回 defaultValue，动画强度回到「标准」。
            const visualizer = folium.visualizer;
            const mode = String(visualizer?.getMode?.() ?? '');
            const info = visualizer?.listModes?.().find(item => item.id === mode);
            const tuning = info?.tuning && typeof info.tuning === 'object' ? info.tuning : {};
            const patch = {};
            for (const [key, meta] of Object.entries(tuning)) {
                if (meta && meta.defaultValue !== undefined) patch[key] = meta.defaultValue;
            }
            if (Object.keys(patch).length > 0) {
                const result = visualizer.setTuning(mode, patch);
                if (result && result.ok === false) folium.log.warn(`[Link] 恢复默认参数被拒绝：${result.reason}`);
            }
            const intensity = visualizer?.setAnimationIntensity?.('normal');
            if (intensity && intensity.ok === false) folium.log.warn(`[Link] 恢复动画强度被拒绝：${intensity.reason}`);
            break;
        }
        default:
            folium.log.warn(`[Link] 不认识的命令：${cmd}`);
    }
};

/** 设置面板：二维码、配对码、在线情况，以及几个开关。宿主只给一个容器，DOM 自己画。 */
const mountPanel = (folium, section, container, ctx) => {
    const doc = container.ownerDocument || document;
    let status = null;
    let busy = false;
    /** 面板文案：Folium 2 读 mod 自己的 locales；老宿主没有 i18n 就回退中文。 */
    const tr = (key, fallback, params) => {
        try {
            return folium.i18n?.text?.(key, params) || fallback;
        } catch {
            return fallback;
        }
    };

    const root = doc.createElement('div');
    root.style.cssText = 'display:flex;flex-direction:column;gap:14px;padding:4px 0;color:var(--folium-primary,#e9e9ee);font-size:13px;';
    container.appendChild(root);

    // 面板开着才允许配对：关掉面板 /api/pair 直接拒绝，别人不能趁服务在后台一直猜码。
    folium.rpc.call('pairWindow', true).catch(error => folium.log.warn('[Link] 打开配对窗口失败', error));

    const el = (tag, css, text) => {
        const node = doc.createElement(tag);
        if (css) node.style.cssText = css;
        if (text !== undefined) node.textContent = text;
        return node;
    };

    const head = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:10px;');
    const dot = el('span', 'width:8px;height:8px;border-radius:999px;background:#6b6b76;');
    const summary = el('span', 'font-weight:600;', tr('panel.reading', '正在读取…'));
    const detail = el('span', 'opacity:.65;font-size:12px;');
    head.append(dot, summary, detail);

    /*
     * 先教一遍：很多人以为打开这个面板就能用，结果手机上没有 App。
     * 三步写死在这里，比塞进描述文字里更容易被看到。
     */
    const steps = el('ol', 'margin:0;padding-left:18px;font-size:11.5px;line-height:1.7;opacity:.82;');
    [
        tr('panel.step1', '手机扫下面这张码：装了 Folia Lite 会直接打开 App 并连上这台电脑。'),
        tr('panel.step2', '还没装？同一张码用相机（浏览器）扫，打开的就是下载页，装完再扫一次。'),
        tr('panel.step3', '也可以手输下面这 6 位配对码：App 里「设置 → Folia 联动 → 电脑版 → 扫描」。'),
    ].forEach(text => steps.appendChild(el('li', '', text)));

    const body = el('div', 'display:flex;flex-wrap:wrap;gap:18px;align-items:flex-start;');
    const qrBox = el('div', 'width:200px;height:200px;border-radius:14px;padding:8px;background:rgba(255,255,255,.92);display:flex;align-items:center;justify-content:center;');
    const side = el('div', 'display:flex;flex-direction:column;gap:8px;min-width:240px;');
    body.append(qrBox, side);

    const codeLine = el('div', 'font-size:11px;letter-spacing:.06em;opacity:.6;', tr('panel.codeLabel', '配对码'));
    const codeText = el('div', 'font-size:30px;font-weight:700;letter-spacing:.22em;font-variant-numeric:tabular-nums;', '······');
    const hint = el('div', 'font-size:11px;opacity:.6;', tr('panel.codeHint', '手机连同一个 Wi-Fi；这 6 位码 5 分钟内有效，配对成功后自动换一个。'));
    side.append(codeLine, codeText, hint);

    const buttons = el('div', 'display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;');
    const button = (label, onClick) => {
        const node = el(
            'button',
            'cursor:pointer;border:1px solid color-mix(in srgb, var(--folium-primary,#fff) 24%, transparent);background:color-mix(in srgb, var(--folium-primary,#fff) 10%, transparent);'
            + 'color:inherit;border-radius:9px;padding:5px 10px;font-size:12px;',
            label,
        );
        node.type = 'button';
        node.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            node.style.opacity = '.55';
            try {
                await onClick();
            } catch (error) {
                folium.log.warn(`[Link] ${label} 失败`, error);
                folium.ui?.toast?.(tr('panel.actionFailed', `${label}失败：${error?.message || error}`, { action: label, error: String(error?.message || error) }), { type: 'error' });
            } finally {
                busy = false;
                node.style.opacity = '';
                await refresh();
            }
        });
        buttons.appendChild(node);
        return node;
    };

    button(tr('panel.rotate', '换一个配对码'), async () => {
        status = await folium.rpc.call('rotate');
    });
    button(tr('panel.clear', '清空所有配对'), async () => {
        status = await folium.rpc.call('revoke');
        folium.ui?.toast?.(tr('panel.clearedToast', '已清空配对，手机需要重新扫码'), { type: 'success', durationMs: 3500 });
    });
    button(tr('panel.restart', '重启服务'), async () => {
        status = await folium.rpc.call('restart');
    });

    const prefsBox = el('div', 'display:flex;flex-direction:column;gap:8px;border-top:1px solid color-mix(in srgb, var(--folium-primary,#fff) 16%, transparent);padding-top:12px;');
    const toggleRow = (key, label, text) => {
        const row = el('label', 'display:flex;align-items:flex-start;gap:9px;cursor:pointer;');
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.style.cssText = 'margin-top:2px;accent-color:var(--folium-accent,#8b7bff);';
        const words = el('span', 'display:flex;flex-direction:column;gap:2px;');
        words.append(el('span', 'font-size:12px;', label), el('span', 'font-size:11px;opacity:.6;', text));
        row.append(input, words);
        input.addEventListener('change', () => {
            section.settings.set({ [key]: input.checked });
        });
        prefsBox.appendChild(row);
        return input;
    };
    /*
     * 总开关不在这里：模组开不开由 Folia 自己的模组面板决定（禁用模组就整段不跑，
     * activate 不执行、onDispose 收掉服务）。这里只留两个「联动本身」的权限开关。
     */
    const inputControl = toggleRow('allowControl', tr('panel.allowControl', '允许手机控制播放'), tr('panel.allowControlHint', '关掉后手机只能看歌词和进度，不能暂停、切歌、改音量。'));
    const inputPair = toggleRow('allowPair', tr('panel.allowPair', '允许新的手机配对'), tr('panel.allowPairHint', '关掉后已经配对的手机还能用，新的码不再生效。'));

    root.append(head, steps, body, buttons, prefsBox);

    const paint = () => {
        if (!status) return;
        const running = Boolean(status.running);
        dot.style.background = running ? '#4ade80' : '#6b6b76';
        summary.textContent = running ? tr('panel.running', '局域网服务运行中') : tr('panel.stopped', '没有运行');
        detail.textContent = running
            ? tr('panel.detailRunning', `端口 ${status.port} · 已配对 ${status.paired} · 在线 ${status.clients}`, {
                port: status.port,
                paired: status.paired,
                clients: status.clients,
            })
            : tr('panel.detailStopped', '启动失败，检查端口和防火墙');
        codeText.textContent = running ? (status.code || '······') : '······';
        /*
         * 原生表单（宿主不用自绘面板时看到的就是它）里也要有配对信息：
         * 把当前码和链接写回 schema 的两个 text 字段。值没变就不写，免得 onChange 空转。
         */
        if (running) {
            const values = section.settings.get();
            const wantedCode = status.code || '';
            const wantedUrl = status.linkUrl || '';
            if (values.pairCode !== wantedCode || values.pairUrl !== wantedUrl) {
                section.settings.set({ pairCode: wantedCode, pairUrl: wantedUrl });
            }
        }
        if (running && status.qr) {
            qrBox.innerHTML = status.qr;
            const svg = qrBox.firstElementChild;
            if (svg) {
                svg.style.width = '184px';
                svg.style.height = '184px';
            }
        } else {
            qrBox.textContent = '';
            qrBox.appendChild(el('div', 'font-size:12px;opacity:.75;color:#333;text-align:center;', tr('panel.noQr', '服务没开，没有二维码')));
        }
        const secondsLeft = Math.max(0, Math.round((status.codeExpiresInMs || 0) / 1000));
        hint.textContent = running
            ? tr('panel.expires', `手机连同一个 Wi-Fi；这 6 位码 ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')} 后失效，配对成功后自动换一个。`, {
                m: Math.floor(secondsLeft / 60),
                s: String(secondsLeft % 60).padStart(2, '0'),
            })
            : tr('panel.expiresStopped', '服务没开时手机连不上；先检查端口有没有被别的程序占用。');
        const values = section.settings.get();
        inputControl.checked = values.allowControl !== false;
        inputPair.checked = values.allowPair !== false;
    };

    const refresh = async () => {
        try {
            status = await folium.rpc.call('status');
            paint();
        } catch (error) {
            summary.textContent = tr('panel.statusError', '读不到服务状态');
            detail.textContent = String(error?.message || error);
        }
    };

    const stopSettings = section.settings.onChange(() => {
        // 设置变了：先告诉主进程，再刷新面板（端口一改服务会重启）。
        folium.rpc.call('prefs', section.settings.get()).then((next) => {
            status = next;
            paint();
        }).catch(error => folium.log.warn('[Link] 同步设置失败', error));
    });

    refresh();
    const stopTimer = ctx.every(2000, refresh);

    return () => {
        folium.rpc.call('pairWindow', false).catch(() => undefined);
        stopSettings?.();
        stopTimer?.();
        root.remove();
    };
};

export default function activate(folium) {
    if (!folium || folium.env?.context === 'export') return;
    const log = folium.log;

    const section = folium.registries.settingsSections.register({
        id: 'link',
        label: {
            'zh-CN': '安卓遥控器',
            'zh-TW': '安卓遙控器',
            en: 'Android Remote',
            in: 'Remote Android',
            vi: 'Điều khiển Android',
        },
        description: {
            'zh-CN': '把当前播放推给安卓上的 Folia Lite：手机上看歌词、看进度、控制播放和静音。手机和电脑连同一个 Wi-Fi。',
            'zh-TW': '把目前播放推給安卓上的 Folia Lite：手機上看歌詞、看進度、控制播放和靜音。手機和電腦連同一個 Wi-Fi。',
            en: 'Pushes the current playback to Folia Lite on Android: lyrics, progress, transport and mute over the same Wi-Fi.',
            in: 'Mengirim pemutaran saat ini ke Folia Lite di Android: lirik, progres, kontrol, dan mute lewat Wi-Fi yang sama.',
            vi: 'Đẩy nội dung đang phát sang Folia Lite trên Android: lời, tiến trình, điều khiển và tắt tiếng qua cùng một Wi-Fi.',
        },
        settings: [
            {
                key: 'allowControl',
                type: 'boolean',
                label: {
                    'zh-CN': '允许手机控制播放',
                    'zh-TW': '允許手機控制播放',
                    en: 'Let the phone control playback',
                    in: 'Izinkan ponsel mengontrol pemutaran',
                    vi: 'Cho phép điện thoại điều khiển phát nhạc',
                },
                description: {
                    'zh-CN': '关掉后手机只能看歌词和进度，不能暂停、切歌、改音量。',
                    'zh-TW': '關掉後手機只能看歌詞和進度，不能暫停、切歌、改音量。',
                    en: 'Off: the phone can watch lyrics and progress but not pause, skip or change the volume.',
                    in: 'Mati: ponsel hanya bisa melihat lirik dan progres, tidak bisa menjeda, melewati, atau mengubah volume.',
                    vi: 'Tắt: điện thoại chỉ xem được lời và tiến trình, không tạm dừng, chuyển bài hay đổi âm lượng.',
                },
                defaultValue: true,
            },
            {
                key: 'allowPair',
                type: 'boolean',
                label: {
                    'zh-CN': '允许新的手机配对',
                    'zh-TW': '允許新的手機配對',
                    en: 'Allow new phones to pair',
                    in: 'Izinkan ponsel baru melakukan pairing',
                    vi: 'Cho phép điện thoại mới ghép nối',
                },
                description: {
                    'zh-CN': '关掉后已经配对的手机还能用，新的配对码不再生效。',
                    'zh-TW': '關掉後已經配對的手機還能用，新的配對碼不再生效。',
                    en: 'Off: paired phones keep working, new codes stop working.',
                    in: 'Mati: ponsel yang sudah dipasangkan tetap berfungsi, kode baru tidak berlaku.',
                    vi: 'Tắt: điện thoại đã ghép nối vẫn dùng được, mã mới không còn hiệu lực.',
                },
                defaultValue: true,
            },
            {
                key: 'port',
                type: 'number',
                label: { 'zh-CN': '端口', 'zh-TW': '連接埠', en: 'Port', in: 'Port', vi: 'Cổng' },
                defaultValue: 45871,
                min: 1024,
                max: 65535,
                step: 1,
            },
            /*
             * 这两项由模组自己写（用户不用改）：手机扫码用的链接、以及手输用的 6 位码。
             * 自绘面板在部分宿主上不生效，只看到原生表单时，这两行就是唯一的配对信息——
             * 所以必须进 schema，而不是只画在面板里。
             */
            {
                key: 'pairCode',
                type: 'text',
                label: { 'zh-CN': '配对码', 'zh-TW': '配對碼', en: 'Pairing code', in: 'Kode pairing', vi: 'Mã ghép nối' },
                description: {
                    'zh-CN': '在手机「设置 → Folia 联动 → 电脑版 → 扫描」后输入这 6 位。',
                    'zh-TW': '在手機「設定 → Folia 關聯 → 電腦版 → 掃描」後輸入這 6 位。',
                    en: 'Type these 6 digits in Folia Lite: Settings → Folia Link → Desktop → Scan.',
                    in: 'Ketik 6 digit ini di Folia Lite: Setelan → Tautan Folia → Komputer → Pindai.',
                    vi: 'Nhập 6 chữ số này trong Folia Lite: Cài đặt → Liên kết Folia → Máy tính → Quét.',
                },
                defaultValue: '',
            },
            {
                key: 'pairUrl',
                type: 'text',
                label: { 'zh-CN': '配对链接', 'zh-TW': '配對連結', en: 'Pairing link', in: 'Tautan pairing', vi: 'Liên kết ghép nối' },
                description: {
                    'zh-CN': '手机扫面板上的二维码等价于打开这条链接：装了 App 会直接连上，没装就是下载页。',
                    'zh-TW': '手機掃面板上的 QR Code 等於開啟這條連結：裝了 App 會直接連上，沒裝就是下載頁。',
                    en: 'The QR code opens this link: the app connects, a browser shows the download page.',
                    in: 'Kode QR membuka tautan ini: aplikasi tersambung, browser menampilkan halaman unduhan.',
                    vi: 'Mã QR mở liên kết này: ứng dụng kết nối, trình duyệt hiện trang tải xuống.',
                },
                defaultValue: '',
            },
        ],
        settingsPanel: (container, ctx) => mountPanel(folium, section, container, ctx),
    });

    /*
     * 同一个面板再挂到「播放右下角」的播放器面板上：配对码/二维码不藏在
     * 设置 → 模组 里，打开播放器面板就能看到、就能改设置。
     */
    let panelHandle = null;
    try {
        panelHandle = folium.registries.playerPanelTabs?.register({
            id: 'link',
            label: {
                'zh-CN': '安卓遥控器',
                'zh-TW': '安卓遙控器',
                en: 'Android Remote',
                in: 'Remote Android',
                vi: 'Điều khiển Android',
            },
            icon: 'smartphone',
            order: 420,
            mount: (container, ctx) => mountPanel(folium, section, container, ctx),
        });
    } catch (error) {
        log.warn('[Link] 注册播放器面板失败（宿主可能没有 playerPanelTabs）', error);
    }

    const pushPrefs = () => {
        folium.rpc.call('prefs', section.settings.get()).catch(error => log.warn('[Link] 同步设置失败', error));
    };
    pushPrefs();
    const stopPrefs = section.settings.onChange(pushPrefs);

    let pushing = false;
    const pushState = () => {
        if (pushing) return;
        pushing = true;
        let snapshot = null;
        try {
            snapshot = buildSnapshot(folium);
        } catch (error) {
            log.warn('[Link] 生成快照失败', error);
        }
        if (!snapshot) {
            pushing = false;
            return;
        }
        folium.rpc.call('state', snapshot)
            .catch(error => log.warn('[Link] 推状态失败', error))
            .finally(() => {
                pushing = false;
            });
    };
    pushState();
    const pushTimer = setInterval(pushState, PUSH_MS);

    /*
     * 队列单独推：只在「队列换了 / 当前曲换了 / 条数变了」时读整份并送过去。
     * 手机平时只拿状态里的队列版本号，打开队列页才来取 /api/queue —— 几百首歌名
     * 跟着 700ms 的轮询来回搬，既费电又没意义。
     */
    let lastQueueKey = '';
    let queueBusy = false;
    const pushQueue = () => {
        if (queueBusy) return;
        let head = null;
        try {
            // 只读 1 条就够判断：version + currentIndex + length 一起变了才算换队列。
            head = folium.playback.getQueue({ limit: 1 });
        } catch (error) {
            log.warn('[Link] 读队列失败', error);
            return;
        }
        const key = `${head?.version ?? ''}|${head?.currentIndex ?? -1}|${head?.length ?? 0}`;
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
            // 队列在读的过程中变了：下一次 tick 重来。
            lastQueueKey = '';
            return;
        }
        folium.rpc.call('queue', full)
            .catch(error => log.warn('[Link] 推队列失败', error))
            .finally(() => {
                queueBusy = false;
            });
    };
    pushQueue();
    const queueTimer = setInterval(pushQueue, QUEUE_CHECK_MS);

    /*
     * 歌词单独推：只在换歌、歌词行数/首尾时间变了，或者宿主说 lyrics.loaded 时读一遍。
     * 一份逐字歌词可能几十到几百 KB，绝不能跟 750ms 的状态一起走。
     */
    let lastLyricsKey = '';
    let lyricsBusy = false;
    /** 最近一次推出去的歌词版本，以及等手机回执的计时（握手）。 */
    let pendingLyricsRev = 0;
    let pendingLyricsAt = 0;
    let lyricsAttempts = 0;

    const pushLyrics = (force = false) => {
        if (lyricsBusy) return;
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
        const key = `${doc.key}|${doc.lines.length}|${first}|${last}`;
        if (!force && key === lastLyricsKey) return;
        lastLyricsKey = key;
        lyricsBusy = true;
        folium.rpc.call('lyrics', doc)
            .then((answer) => {
                const rev = Number(answer?.rev) || 0;
                if (rev > 0) {
                    pendingLyricsRev = rev;
                    pendingLyricsAt = Date.now();
                    lyricsAttempts = 0;
                }
            })
            .catch(error => {
                log.warn('[Link] 推歌词失败', error);
                lastLyricsKey = ''; // 失败就允许下一轮重试
            })
            .finally(() => {
                lyricsBusy = false;
            });
    };

    /*
     * 握手：手机收到歌词会 POST /api/ack 回执。4 秒没回执就重推一次，最多 3 次。
     * 目的不是「确认送达」好看，而是手机切歌太快/断开重连时，丢的那份能自己补上。
     */
    const checkLyricsAck = async () => {
        if (!pendingLyricsRev || lyricsBusy) return;
        let ack = null;
        try {
            ack = await folium.rpc.call('ackState');
        } catch {
            return;
        }
        if ((Number(ack?.lyrics) || 0) >= pendingLyricsRev) {
            pendingLyricsRev = 0;
            return;
        }
        if (Date.now() - pendingLyricsAt < 4000) return;
        if (lyricsAttempts >= 3) {
            log.warn(`[Link] 歌词 rev ${pendingLyricsRev} 没有收到手机回执，放弃重推`);
            pendingLyricsRev = 0;
            return;
        }
        lyricsAttempts += 1;
        pendingLyricsAt = Date.now();
        log.info(`[Link] 歌词没有回执，第 ${lyricsAttempts} 次重推`);
        pushLyrics(true);
    };

    pushLyrics();
    const lyricsTimer = setInterval(() => {
        pushLyrics();
        void checkLyricsAck();
    }, QUEUE_CHECK_MS);
    // 用户手动换了歌词/歌词源重新加载：立刻重推，不用等下一轮。
    try {
        folium.events?.on?.('lyrics.loaded', () => {
            lastLyricsKey = '';
            pushLyrics();
        });
    } catch (error) {
        log.warn('[Link] 订阅歌词事件失败', error);
    }

    let lastSeq = 0;
    let polling = false;
    const pollCommands = async () => {
        if (polling) return;
        polling = true;
        try {
            const list = await folium.rpc.call('commands', lastSeq);
            if (Array.isArray(list)) {
                for (const entry of list) {
                    if (!entry || typeof entry.seq !== 'number') continue;
                    lastSeq = Math.max(lastSeq, entry.seq);
                    try {
                        await runCommand(folium, entry);
                    } catch (error) {
                        log.warn(`[Link] 执行 ${entry.cmd} 失败`, error);
                    }
                }
                if (list.length > 0) pushState();
            }
        } catch (error) {
            // 主进程还没起来（模组刚加载、服务没开）时会走到这里，不刷屏。
            if (!String(error?.message || error).includes('rpc-not-found')) {
                log.warn('[Link] 取命令失败', error);
            }
        } finally {
            polling = false;
        }
    };
    const pollTimer = setInterval(pollCommands, POLL_MS);

    return () => {
        clearInterval(pushTimer);
        clearInterval(queueTimer);
        clearInterval(lyricsTimer);
        clearInterval(pollTimer);
        stopPrefs?.();
        try {
            panelHandle?.unregister?.();
        } catch {
            /* 宿主会在模组停止时自己清掉 */
        }
    };
}
