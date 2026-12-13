'use strict';

// index.cjs
// Folia Link 的主进程入口：起局域网服务、把渲染进程推上来的快照转给 App、
// 把 App 下发的命令排进队列等渲染进程取走。main 里没有播放器 API，所有播放相关的
// 事都由 client.mjs 做完再通过 rpc 送过来。
//
// 总开关不在这里：模组开不开由 Folia 自己的模组面板决定——禁用模组就不会 activate，
// 重新启用会重新 activate，停用/退出时 onDispose 释放端口。

const { createLinkServer } = require('./lib/server.cjs');
const { qrSvg } = require('./lib/qrSvg.cjs');

const DEFAULT_PREFS = {
    allowControl: true,
    allowPair: true,
    port: 45871,
};

/** @param {import('../folia').FoliumMainApi} api */
module.exports = function activate(api) {
    const log = api.log;
    let prefs = { ...DEFAULT_PREFS };
    let ready = null;

    const server = createLinkServer({
        log,
        getPrefs: () => prefs,
        store: api.storage,
    });

    const describe = () => {
        const status = server.status();
        return {
            ...status,
            allowControl: prefs.allowControl,
            allowPair: prefs.allowPair,
            // 一个二维码两种归宿：App Link 进 App 配对，浏览器进下载页。
            qr: status.running ? qrSvg(status.linkUrl) : '',
        };
    };

    const applyPrefs = (patch) => {
        const next = { ...prefs, ...(patch && typeof patch === 'object' ? patch : {}) };
        const port = Number(next.port);
        prefs = {
            allowControl: next.allowControl !== false,
            allowPair: next.allowPair !== false,
            port: Number.isFinite(port) && port >= 1024 && port <= 65535 ? Math.round(port) : DEFAULT_PREFS.port,
        };
        Promise.resolve(api.storage.set('prefs', prefs)).catch(error => log.warn('[Link] 保存设置失败', error));
        return prefs;
    };

    const boot = async () => {
        try {
            const stored = await api.storage.get('prefs');
            if (stored && typeof stored === 'object') applyPrefs(stored);
        } catch (error) {
            log.warn('[Link] 读取设置失败，用默认值', error);
        }
        try {
            await server.start();
        } catch (error) {
            log.error('[Link] 局域网服务没起来；先看端口是否被占用、防火墙是否拦了', error);
        }
    };
    ready = boot();

    api.rpc.handle('status', () => describe());

    api.rpc.handle('prefs', async (patch) => {
        const before = prefs;
        applyPrefs(patch);
        // 端口改了就把服务搬过去；其余开关立即生效，不用重启。
        if (before.port !== prefs.port && server.status().running) {
            await server.stop();
            try {
                await server.start();
            } catch (error) {
                log.error('[Link] 重启局域网服务失败', error);
            }
        }
        return describe();
    });

    /** 客户端每 ~750ms 推一次快照；这里只做转手，不解析内容。 */
    api.rpc.handle('state', (snapshot) => {
        server.setState(snapshot);
        return { ok: true };
    });

    /** 客户端拿命令：带上次处理到的 seq，避免重复执行。 */
    api.rpc.handle('commands', (since) => server.takeCommands(since));

    /** 完整队列：客户端只在队列或当前曲变化时推一次，App 打开队列页时来取。 */
    api.rpc.handle('queue', (payload) => {
        server.setQueue(payload);
        return { ok: true };
    });

    /** 电脑上正在显示的歌词：换歌或歌词变了才推，App 按版本号来取。 */
    api.rpc.handle('lyrics', (payload) => {
        const rev = server.setLyrics(payload);
        return { ok: true, rev: rev ?? null };
    });

    /** 手机回执状态：客户端据此判断歌词/队列要不要重推（握手）。 */
    api.rpc.handle('ackState', () => server.ackState());

    /** 设置面板打开/关闭时开关配对窗口：面板没开时 /api/pair 直接拒绝。 */
    api.rpc.handle('pairWindow', (open) => {
        const value = server.setPairWindow(Boolean(open));
        return { ok: true, open: value };
    });

    api.rpc.handle('rotate', () => {
        server.rotateCode();
        return describe();
    });

    api.rpc.handle('revoke', () => {
        server.revokeAll();
        return describe();
    });

    api.rpc.handle('restart', async () => {
        await server.stop();
        try {
            await server.start();
        } catch (error) {
            log.error('[Link] 重启局域网服务失败', error);
        }
        return describe();
    });

    if (typeof api.onDispose === 'function') {
        api.onDispose(async () => {
            await ready.catch(() => undefined);
            await server.stop().catch(() => undefined);
        });
    }
};
