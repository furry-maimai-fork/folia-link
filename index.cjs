'use strict';

// index.cjs
// Folia 多端同步的主进程入口：按角色（被控端 host / 控制端 control）起服务端或客户端。
//   host   ：createLinkServer（HTTP v2 + 配对/权限/命令/状态）+ UDP 45870 发现应答器；
//   control：createControlClient（UDP 发现 + /24 HTTP 扫描兜底、配对/token、轮询 state/queue/lyrics、发命令）。
// 渲染进程（client.mjs）负责播放器/主题/样式/歌词落地与界面；所有网络都在这里，主进程不需要主动调渲染进程。
// 角色、设备名、权限组、接受开关、端口都在 prefs 里持久化；旧 allowControl 会迁移到新权限组；
// 渲染端第一次同步设置时，主进程保留已存/迁移后的非默认值，避免旧版本的「关闭控制」在升级后被渲染端默认值冲掉。
// 总开关仍由 Folia 模组面板控制：禁用模组就 onDispose 收掉端口与定时器。

const os = require('os');
const crypto = require('crypto');

const { createLinkServer } = require('./lib/server.cjs');
const { createControlClient } = require('./lib/controlClient.cjs');
const { createHostResponder } = require('./lib/discovery.cjs');
const { qrSvg } = require('./lib/qrSvg.cjs');
const { createStagePusher } = require('./lib/stagePush.cjs');

const DEFAULT_PORT = 45871;
const PERMISSION_KEYS = ['allowTransport', 'allowVolume', 'allowQueue', 'allowLyrics', 'allowTheme', 'allowStyle'];
const DEFAULT_PREFS = {
    role: 'host',
    allowTransport: true,
    allowVolume: true,
    allowQueue: true,
    allowLyrics: true,
    allowTheme: true,
    allowStyle: true,
    allowPair: true,
    acceptLyrics: true,
    acceptTheme: true,
    acceptStyle: false,
    port: DEFAULT_PORT,
};

const sanitizeName = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);

const defaultDeviceName = () => {
    try {
        return sanitizeName(os.hostname()) || 'Folia';
    } catch {
        return 'Folia';
    }
};

const newDeviceId = () => {
    try {
        if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch {
        /* fall through */
    }
    return crypto.randomBytes(12).toString('hex');
};

const numberOr = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
};

/** 测试/联调用环境覆盖：生产默认 UDP 45870、端口 45871..45880、自动扫描。 */
const envOptions = (env) => {
    const port = numberOr(env.FOLIA_LINK_DISCOVERY_PORT, 45870);
    const portsRaw = String(env.FOLIA_LINK_SCAN_PORTS || '').trim();
    const scanPorts = portsRaw ? portsRaw.split(',').map(item => Number(item.trim())).filter(item => Number.isInteger(item) && item > 0 && item < 65536) : null;
    const hostsRaw = String(env.FOLIA_LINK_SCAN_HOSTS || '').trim();
    const scanHosts = hostsRaw ? hostsRaw.split(',').map(item => item.trim()).filter(Boolean) : null;
    const stagePositive = (value, fallback) => {
        const n = numberOr(value, fallback);
        return n > 0 ? n : fallback;
    };
    return {
        discoveryPort: port > 0 ? port : 45870,
        ...(scanPorts && scanPorts.length > 0 ? { scanPorts } : {}),
        ...(scanHosts && scanHosts.length > 0 ? { scanHosts } : {}),
        autoScan: env.FOLIA_LINK_AUTOSCAN !== '0',
        stage: {
            disabled: env.FOLIA_LINK_STAGE_DISABLE === '1',
            tickMs: stagePositive(env.FOLIA_LINK_STAGE_TICK_MS, 350),
            clockIntervalMs: stagePositive(env.FOLIA_LINK_STAGE_CLOCK_MS, 3200),
            requestTimeoutMs: stagePositive(env.FOLIA_LINK_STAGE_REQUEST_TIMEOUT_MS, 4000),
            retryMs: stagePositive(env.FOLIA_LINK_STAGE_RETRY_MS, 1200),
        },
    };
};

/** @param {import('../folia').FoliumMainApi} api */
module.exports = function activate(api) {
    const log = api.log;
    const env = process.env || {};
    const options = envOptions(env);
    const version = String(api.manifest?.version || '0.3.0');

    let prefs = { ...DEFAULT_PREFS, deviceName: defaultDeviceName() };
    let deviceId = '';
    let bootHadPrefs = false;
    let rendererSynced = false;
    let activeRole = 'none';
    let ready = null;
    let disposed = false;
    /** 设置版本：每次 applyPrefs 递增；渲染端据此忽略迟到的旧 status（不弹旧值）。 */
    let prefsRev = 0;
    /** prefs RPC 串行链：快速连续改设置时按顺序落地，避免角色/端口来回切。 */
    let prefsChain = Promise.resolve();
    /** 渲染端交来的本机匹配歌词（acceptLyrics=false 或等待兜底时给 Stage 用），key 需对齐当前远程曲目。 */
    let stageLocalLyrics = null;
    let stagePusher = null;

    const identity = () => ({
        id: deviceId || 'host',
        name: prefs.deviceName || defaultDeviceName(),
        platform: process.platform,
        version,
    });

    const allowControl = () => prefs.allowTransport && prefs.allowVolume && prefs.allowQueue;

    const persistPrefs = () => {
        const saved = {
            role: prefs.role,
            deviceName: prefs.deviceName,
            allowControl: allowControl(),
            allowTransport: prefs.allowTransport,
            allowVolume: prefs.allowVolume,
            allowQueue: prefs.allowQueue,
            allowLyrics: prefs.allowLyrics,
            allowTheme: prefs.allowTheme,
            allowStyle: prefs.allowStyle,
            allowPair: prefs.allowPair,
            acceptLyrics: prefs.acceptLyrics,
            acceptTheme: prefs.acceptTheme,
            acceptStyle: prefs.acceptStyle,
            port: prefs.port,
        };
        Promise.resolve(api.storage.set('prefs', saved)).catch(error => log.warn('[Link] 保存设置失败', error));
    };

    /**
     * 合并设置。
     * - 旧 allowControl（且没有新的 allow* 字段）：映射到 transport/volume/queue/lyrics/theme/style；
     * - firstSync：渲染端启动后第一次推设置时，凡是等于默认值的项，若主进程已存了不同值则保留主进程值
     *   （迁移旧 allowControl=false、旧端口/角色/接受开关不被默认值冲掉）。
     */
    const applyPrefs = (patch, opts = {}) => {
        const raw = patch && typeof patch === 'object' ? patch : {};
        const next = { ...prefs, ...raw };
        const firstSync = Boolean(opts.firstSync);
        const legacyKeysPresent = raw.allowControl !== undefined
            && PERMISSION_KEYS.every(key => raw[key] === undefined)
            && raw.allowControl !== undefined;
        const legacyValue = raw.allowControl !== false;

        const pickPermission = (key) => {
            if (raw[key] !== undefined) {
                if (firstSync && raw[key] === DEFAULT_PREFS[key] && prefs[key] !== DEFAULT_PREFS[key]) return prefs[key] !== false;
                return raw[key] !== false;
            }
            if (legacyKeysPresent && raw[key] === undefined) {
                // 旧端只发了 allowControl：所有写权限组统一跟随。
                if (firstSync && legacyValue === DEFAULT_PREFS[key] && prefs[key] !== DEFAULT_PREFS[key]) return prefs[key] !== false;
                return legacyValue;
            }
            if (next[key] !== undefined) return next[key] !== false;
            return true;
        };

        const pickBoolean = (key, fallback) => {
            if (raw[key] !== undefined) {
                const value = raw[key] === true;
                if (firstSync && value === fallback && prefs[key] !== fallback) return prefs[key];
                return value;
            }
            return next[key] !== undefined ? next[key] === true : fallback;
        };

        let role = next.role === 'control' ? 'control' : 'host';
        if (firstSync && raw.role === 'host' && prefs.role === 'control') role = 'control';
        if (raw.role !== undefined && raw.role !== 'host' && raw.role !== 'control') role = prefs.role;

        let port = numberOr(next.port, DEFAULT_PORT);
        if (!Number.isFinite(port) || port < 1024 || port > 65535) port = DEFAULT_PORT;
        port = Math.round(port);
        if (firstSync && raw.port === DEFAULT_PORT && prefs.port !== DEFAULT_PORT) port = prefs.port;

        let deviceName = prefs.deviceName || defaultDeviceName();
        if (raw.deviceName !== undefined) {
            const cleaned = sanitizeName(raw.deviceName);
            if (cleaned) deviceName = cleaned;
            else if (!deviceName) deviceName = defaultDeviceName();
        }
        if (!deviceName) deviceName = defaultDeviceName();

        prefs = {
            role,
            deviceName,
            allowTransport: pickPermission('allowTransport'),
            allowVolume: pickPermission('allowVolume'),
            allowQueue: pickPermission('allowQueue'),
            allowLyrics: pickPermission('allowLyrics'),
            allowTheme: pickPermission('allowTheme'),
            allowStyle: pickPermission('allowStyle'),
            allowPair: pickBoolean('allowPair', true),
            acceptLyrics: pickBoolean('acceptLyrics', true),
            acceptTheme: pickBoolean('acceptTheme', true),
            acceptStyle: pickBoolean('acceptStyle', false),
            port,
        };
        prefsRev += 1;
        persistPrefs();
        return prefs;
    };

    const server = createLinkServer({
        log,
        getPrefs: () => prefs,
        getIdentity: () => identity(),
        store: api.storage,
    });

    let responder = null;

    const control = createControlClient({
        log,
        getPrefs: () => prefs,
        getIdentity: () => identity(),
        store: api.storage,
        options: {
            discoveryPort: options.discoveryPort,
            ...(options.scanPorts ? { scanPorts: options.scanPorts } : {}),
            ...(options.scanHosts ? { scanHosts: options.scanHosts } : {}),
            autoScan: options.autoScan,
        },
    });


    /* ---------------------------------------------------- Stage API 歌词投送 */

    const stageDesired = () => {
        const status = control.status();
        const data = control.data();
        const connected = Boolean(status && status.connected);
        const state = connected && status.state ? status.state : null;
        const track = state && state.track ? state.track : null;
        let positionMs = 0;
        let paused = true;
        let durationMs = 0;
        if (state) {
            const base = Number(state.position) || 0;
            const at = Number(status.stateAt) || 0;
            const elapsed = state.playing && at > 0 ? Math.max(0, (Date.now() - at) / 1000) : 0;
            const duration = Number(state.duration) || 0;
            let pos = base + elapsed;
            if (duration > 0) pos = Math.min(duration, pos);
            positionMs = Math.max(0, Math.round(pos * 1000));
            paused = !state.playing;
            durationMs = duration > 0 ? Math.round(duration * 1000) : 0;
        }
        // 接受歌词时：被控端 state 说当前曲有歌词（key 对齐且行数>1），但 /api/lyrics 还没取到 → 短暂等歌词再推 Stage。
        const hostLyrics = data && data.lyrics ? data.lyrics : null;
        const lyricsKey = hostLyrics ? String(hostLyrics.key || '') : '';
        const trackKeyNow = track ? (String(track.key || '').trim() || ((String(track.title || '').trim() + '|' + String(track.artist || '').trim()).trim())) : '';
        const stateLyrics = state && state.lyrics ? state.lyrics : null;
        const hostLyricsReady = Boolean(hostLyrics && Array.isArray(hostLyrics.lines) && hostLyrics.lines.length > 1 && (!lyricsKey || lyricsKey === trackKeyNow));
        const lyricsExpected = Boolean(stateLyrics && Number(stateLyrics.lines) > 1 && String(stateLyrics.key || '') && String(stateLyrics.key || '') === trackKeyNow);
        return {
            role: prefs.role,
            connected: Boolean(connected && track),
            acceptLyrics: prefs.acceptLyrics !== false,
            lyricsPending: Boolean(prefs.acceptLyrics !== false && track && lyricsExpected && !hostLyricsReady),
            track: track ? {
                key: String(track.key || ''),
                title: String(track.title || ''),
                artist: String(track.artist || ''),
                album: String(track.album || ''),
                cover: String(track.cover || ''),
            } : null,
            positionMs,
            paused,
            durationMs,
            hostLyrics,
            localLyrics: stageLocalLyrics,
        };
    };

    const stageStatusPayload = () => {
        if (stagePusher) return stagePusher.status();
        return {
            enabled: false,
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
        };
    };

    if (!options.stage.disabled) {
        stagePusher = createStagePusher({
            log,
            getDesired: stageDesired,
            options: {
                tickMs: options.stage.tickMs,
                clockIntervalMs: options.stage.clockIntervalMs,
                requestTimeoutMs: options.stage.requestTimeoutMs,
                retryMs: options.stage.retryMs,
            },
        });
    }

    /* ---------------------------------------------------- 角色：被控端 / 控制端 */

    const makeResponder = () => {
        if (responder) return responder;
        responder = createHostResponder({
            log,
            port: options.discoveryPort,
            getInfo: () => {
                if (prefs.role !== 'host') return null;
                const st = server.status();
                if (!st.running) return null;
                return {
                    id: st.id,
                    name: st.name,
                    platform: st.platform,
                    port: st.port,
                    pairWindowOpen: st.pairWindowOpen,
                    allowPair: st.allowPair,
                };
            },
        });
        return responder;
    };

    const startHost = async () => {
        await server.start();
        makeResponder();
        await responder.start();
    };

    const stopHost = async () => {
        if (responder) await responder.stop().catch(() => undefined);
        await server.stop().catch(() => undefined);
    };

    const stopActive = async () => {
        if (activeRole === 'host') await stopHost();
        else if (activeRole === 'control') await control.stop().catch(() => undefined);
        activeRole = 'none';
    };

    const startRole = async (role) => {
        const target = role === 'control' ? 'control' : 'host';
        if (target === 'host') {
            try {
                await startHost();
            } catch (error) {
                log.error('[Link] 被控端服务没起来；先看端口是否被占用、防火墙是否拦了', error);
            }
        } else {
            try {
                await control.start();
            } catch (error) {
                log.error('[Link] 控制端启动失败', error);
            }
        }
        activeRole = target;
    };

    /**
     * 切换/重启当前角色。
     * portChanged：同一被控端角色下改端口，把 HTTP 服务搬过去（UDP 应答器不用重建，getInfo 每次读最新端口）。
     */
    const applyRole = async (role, { portChanged = false } = {}) => {
        const target = role === 'control' ? 'control' : 'host';
        if (activeRole === target) {
            if (target === 'host' && portChanged) {
                await server.stop().catch(() => undefined);
                try {
                    await server.start();
                } catch (error) {
                    log.error('[Link] 重启局域网服务失败', error);
                }
            }
            return;
        }
        await stopActive();
        await startRole(target);
    };

    /* --------------------------------------------------------------- 描述状态 */

    const describe = () => {
        const base = server.status();
        const own = identity();
        const qr = prefs.role === 'host' && base.running ? qrSvg(base.linkUrl) : '';
        return {
            ...base,
            role: prefs.role,
            deviceId: own.id,
            deviceName: own.name,
            device: own,
            qr,
            allowControl: allowControl(),
            accept: { lyrics: prefs.acceptLyrics, theme: prefs.acceptTheme, style: prefs.acceptStyle },
            prefsRev,
            stage: stageStatusPayload(),
            discovery: responder ? responder.info() : { running: false, port: 0, error: '' },
        };
    };

    const ensureRole = async (target) => {
        await prefsChain;
        const role = target === 'control' ? 'control' : 'host';
        if (prefs.role !== role) {
            applyPrefs({ role }, { firstSync: false });
        }
        await applyRole(role);
    };

    /* --------------------------------------------------------------------- 启动 */

    const boot = async () => {
        let stored = null;
        try {
            stored = await api.storage.get('prefs');
            if (stored && typeof stored === 'object') {
                bootHadPrefs = true;
                applyPrefs(stored, { boot: true });
            }
        } catch (error) {
            log.warn('[Link] 读取设置失败，用默认值', error);
        }
        // 设备身份：deviceId 持久化（随机生成一次）；旧版存于 prefs.deviceId 也接住。
        try {
            let savedId = await api.storage.get('deviceId');
            if (!savedId && stored && typeof stored.deviceId === 'string') savedId = stored.deviceId;
            if (typeof savedId === 'string' && savedId.trim()) {
                deviceId = savedId.trim().slice(0, 64);
            } else {
                deviceId = newDeviceId();
                await api.storage.set('deviceId', deviceId);
            }
        } catch (error) {
            deviceId = deviceId || newDeviceId();
            log.warn('[Link] 保存设备 id 失败', error);
        }
        await applyRole(prefs.role);
        if (stagePusher) stagePusher.start();
    };
    ready = boot();

    /* ------------------------------------------------------------------ RPC */

    api.rpc.handle('status', async () => {
        await ready;
        await prefsChain;
        return describe();
    });

    /** 设置串行落地：每步先 applyPrefs（同步更新 prefs/prefsRev），再切角色/端口，最后返回新值；渲染端按 prefsRev/序号忽略迟到响应。 */
    const handlePrefs = async (patch) => {
        await ready;
        const first = !rendererSynced;
        rendererSynced = true;
        const before = prefs;
        applyPrefs(patch, { firstSync: first && bootHadPrefs });
        const portChanged = before.role === 'host' && prefs.role === 'host' && before.port !== prefs.port;
        await applyRole(prefs.role, { portChanged });
        if (stagePusher) stagePusher.poke();
        return describe();
    };

    api.rpc.handle('prefs', (patch) => {
        const run = prefsChain.then(() => handlePrefs(patch));
        prefsChain = run.then(() => undefined, () => undefined);
        return run;
    });

    /** 渲染端每 ~750ms 推一次快照；主进程只做转手（服务端会补全 v2 字段/版本号）。 */
    api.rpc.handle('state', async (snapshot) => {
        await ready;
        if (prefs.role === 'host') server.setState(snapshot);
        return { ok: true };
    });

    /** 渲染端拿命令：带上次处理到的 seq，避免重复执行。 */
    api.rpc.handle('commands', async (since) => {
        await ready;
        if (prefs.role !== 'host') return [];
        return server.takeCommands(since);
    });

    /** 完整队列：渲染端只在队列或当前曲变化时推一次，控制端/手机打开队列页时来取。 */
    api.rpc.handle('queue', async (payload) => {
        await ready;
        if (prefs.role === 'host') server.setQueue(payload);
        return { ok: true };
    });

    /** 被控端屏幕上正在显示的歌词：换歌或歌词变了才推。 */
    api.rpc.handle('lyrics', async (payload) => {
        await ready;
        const rev = prefs.role === 'host' ? server.setLyrics(payload) : null;
        return { ok: true, rev: rev ?? null };
    });

    /** 控制端收到歌词/队列后的回执（握手）。 */
    api.rpc.handle('ackState', async () => {
        await ready;
        return prefs.role === 'host' ? server.ackState() : { lyrics: 0, queue: 0, lyricsRev: 0, queueRev: 0, at: 0 };
    });

    /** 被控端面板打开/关闭时开关配对窗口：面板没开时 /api/pair 直接拒绝。 */
    api.rpc.handle('pairWindow', async (open) => {
        await ready;
        if (prefs.role !== 'host') return { ok: true, open: false };
        const value = server.setPairWindow(Boolean(open));
        return { ok: true, open: value };
    });

    api.rpc.handle('rotate', async () => {
        await ready;
        if (prefs.role === 'host') server.rotateCode();
        return describe();
    });

    api.rpc.handle('revoke', async () => {
        await ready;
        if (prefs.role === 'host') server.revokeAll();
        return describe();
    });

    /** 按设备撤销被控端配对（传 client.id）。 */
    api.rpc.handle('revokeClient', async (clientId) => {
        await ready;
        if (prefs.role === 'host') server.revokeClient(clientId);
        return describe();
    });

    api.rpc.handle('restart', async () => {
        await ready;
        await prefsChain;
        await stopActive();
        await startRole(prefs.role);
        if (stagePusher) stagePusher.poke();
        return describe();
    });

    /* ------------------------------------------------------------- 控制端 RPC */

    const controlStatusPayload = () => {
        const own = identity();
        return {
            ...control.status(),
            role: 'control',
            deviceId: own.id,
            deviceName: own.name,
            prefsRev,
            accept: { lyrics: prefs.acceptLyrics, theme: prefs.acceptTheme, style: prefs.acceptStyle },
            stage: stageStatusPayload(),
        };
    };

    api.rpc.handle('controlStatus', async () => {
        await ready;
        await prefsChain;
        return controlStatusPayload();
    });

    /** Stage 投送状态（面板可读 controlStatus.stage 或单独调这个）。 */
    api.rpc.handle('stageStatus', async () => {
        await ready;
        await prefsChain;
        return stageStatusPayload();
    });

    /** 渲染端上报本机匹配歌词（给 Stage 用）：doc = {key,title,artist,source,lines} 或 null。 */
    api.rpc.handle('stageLyrics', async (doc) => {
        await ready;
        if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lines) || doc.lines.length < 2) {
            stageLocalLyrics = null;
        } else {
            const lines = doc.lines.slice(0, 2000).map((line) => {
                const words = Array.isArray(line && line.w) ? line.w.slice(0, 400) : [];
                return {
                    s: Number(line && line.s) || 0,
                    e: Number(line && line.e) || 0,
                    t: String((line && line.t) ?? ''),
                    tr: String((line && line.tr) ?? ''),
                    ro: String((line && line.ro) ?? ''),
                    w: words.map(word => ({ t: String((word && word.t) ?? ''), s: Number(word && word.s) || 0, e: Number(word && word.e) || 0 })),
                };
            });
            if (lines.length < 2) stageLocalLyrics = null;
            else {
                stageLocalLyrics = {
                    key: String(doc.key || ''),
                    title: String(doc.title || ''),
                    artist: String(doc.artist || ''),
                    source: String(doc.source || 'local'),
                    lines,
                };
            }
        }
        if (stagePusher) stagePusher.poke();
        return { ok: true, stage: stageStatusPayload() };
    });

    api.rpc.handle('controlData', async () => {
        await ready;
        return control.data();
    });

    api.rpc.handle('scan', async () => {
        await ready;
        if (prefs.role !== 'control') return { ok: false, error: 'role' };
        void control.scan();
        return { ok: true, started: true };
    });

    api.rpc.handle('selectPeer', async (id) => {
        await ready;
        control.selectPeer(id);
        return { ok: true, ...controlStatusPayload() };
    });

    /** 连接选中的/指定的设备；没有有效 token 时用 code 配对。 */
    api.rpc.handle('connect', async (request) => {
        await ready;
        await prefsChain;
        await ensureRole('control');
        const result = await control.connect(request && typeof request === 'object' ? request : {});
        if (stagePusher) stagePusher.poke();
        return { ...result, ...(result.ok ? { status: controlStatusPayload() } : {}) };
    });

    /** 选择/粘贴二维码图片解码或粘贴链接后：自动切到控制端，解析链接并连接（同设备自己的码忽略）。 */
    api.rpc.handle('connectLink', async (text) => {
        await ready;
        await prefsChain;
        const parsedProbe = String(text || '');
        if (!parsedProbe.trim()) return { ok: false, error: 'invalid-link', message: '链接内容为空' };
        await ensureRole('control');
        const result = await control.connectLink(parsedProbe);
        if (stagePusher) stagePusher.poke();
        return { ...result, ...(result.ok ? { status: controlStatusPayload() } : {}) };
    });

    api.rpc.handle('disconnect', async () => {
        await ready;
        const result = control.disconnect();
        if (stagePusher) stagePusher.poke();
        return { ok: true, status: { ...result, role: 'control', prefsRev, stage: stageStatusPayload() } };
    });

    /** 控制端发命令；403/409/401/网络错误都以 {ok:false,error,...} 返回给渲染端提示。 */
    api.rpc.handle('controlCmd', async (cmd, value) => {
        await ready;
        if (prefs.role !== 'control') return { ok: false, error: 'role', message: '当前不是控制端' };
        return control.exec(cmd, value);
    });

    /** 显式回写：把本机歌词/主题推到被控端（allowLyrics / allowTheme 打开时由面板按钮触发）。 */
    api.rpc.handle('pushLyrics', async (doc) => {
        await ready;
        if (prefs.role !== 'control') return { ok: false, error: 'role', message: '当前不是控制端' };
        return control.pushLyrics(doc);
    });

    api.rpc.handle('pushTheme', async (theme) => {
        await ready;
        if (prefs.role !== 'control') return { ok: false, error: 'role', message: '当前不是控制端' };
        return control.pushTheme(theme);
    });

    if (typeof api.onDispose === 'function') {
        api.onDispose(async () => {
            disposed = true;
            await ready.catch(() => undefined);
            if (stagePusher) await stagePusher.stop({ clear: true }).catch(() => undefined);
            await stopHost().catch(() => undefined);
            await control.stop().catch(() => undefined);
            activeRole = 'none';
        });
    }
};
