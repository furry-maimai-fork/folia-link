'use strict';

// lib/discovery.cjs
// UDP 45870 局域网发现：被控端应答器 + 探测包/回包的编解码。
//   probe（控制端广播/单播）: {"folia":"sync","v":2,"op":"probe","clientId":"..."}
//   host （被控端单播回）  : {"folia":"sync","v":2,"op":"host","proto":2,"id","name","platform","port","pairWindowOpen","allowPair"}
// 回包不带配对码/token；只回私网/回环来源，避免把局域网信息泄露给公网。
// 注意：UDP 发现只是「找设备」，配对/状态仍走 HTTP（控制端会用 /api/ping 核实）。

const dgram = require('dgram');
const { isPrivateAddress, broadcastAddresses } = require('./netInfo.cjs');

const DISCOVERY_PORT = 45870;
const DISCOVERY_MAGIC = 'sync';

const probeTargets = () => {
    const set = new Set(['255.255.255.255', '127.0.0.1']);
    broadcastAddresses().forEach(addr => set.add(addr));
    return Array.from(set);
};

const buildProbe = (clientId = '') => ({
    folia: DISCOVERY_MAGIC,
    v: 2,
    op: 'probe',
    ...(clientId ? { clientId: String(clientId).slice(0, 64) } : {}),
});

/** 解析控制端探测包；不是合法探测包返回 null。 */
const readProbe = (buffer) => {
    try {
        const message = JSON.parse(buffer.toString('utf8'));
        if (!message || message.folia !== DISCOVERY_MAGIC || message.op !== 'probe') return null;
        if (message.v !== undefined && Number(message.v) < 2) return null;
        return { clientId: String(message.clientId ?? '').slice(0, 64) };
    } catch {
        return null;
    }
};

/** 解析被控端回包；不是合法回包返回 null。 */
const readHost = (buffer) => {
    try {
        const message = JSON.parse(buffer.toString('utf8'));
        if (!message || message.folia !== DISCOVERY_MAGIC || message.op !== 'host') return null;
        if (message.proto !== undefined && Number(message.proto) < 2) return null;
        const id = String(message.id ?? '').trim();
        const port = Number(message.port);
        if (!id || !Number.isInteger(port) || port < 1 || port > 65535) return null;
        return {
            id: id.slice(0, 64),
            name: String(message.name ?? '').slice(0, 32),
            platform: String(message.platform ?? ''),
            port,
            proto: Number(message.proto ?? 2),
            pairWindowOpen: Boolean(message.pairWindowOpen),
            allowPair: message.allowPair !== false,
        };
    } catch {
        return null;
    }
};

/**
 * 被控端 UDP 应答器：绑 0.0.0.0:port；收到 probe 就单播回 host 包。
 * @param {{
 *   log: {info: Function, warn: Function, error: Function},
 *   getInfo: () => null | {id: string, name: string, platform: string, port: number, pairWindowOpen?: boolean, allowPair?: boolean},
 *   port?: number,
 *   isPrivate?: (address: string) => boolean,
 * }} options
 */
const createHostResponder = ({ log, getInfo, port = DISCOVERY_PORT, isPrivate = isPrivateAddress }) => {
    let socket = null;
    let started = false;
    let boundPort = 0;
    let lastError = '';

    const reply = (buffer, rinfo) => {
        if (!buffer || !rinfo) return;
        if (!isPrivate(rinfo.address)) return;
        const probe = readProbe(buffer);
        if (!probe) return;
        let info = null;
        try {
            info = getInfo();
        } catch (error) {
            log?.warn?.('[Link] 读发现应答信息失败', error);
            return;
        }
        if (!info || !info.id || !info.port) return;
        const payload = Buffer.from(JSON.stringify({
            folia: DISCOVERY_MAGIC,
            v: 2,
            op: 'host',
            proto: 2,
            id: info.id,
            name: info.name || '',
            platform: info.platform || '',
            port: Number(info.port),
            pairWindowOpen: Boolean(info.pairWindowOpen),
            allowPair: info.allowPair !== false,
        }));
        try {
            socket?.send(payload, rinfo.port, rinfo.address);
        } catch (error) {
            log?.warn?.('[Link] 发送发现应答失败', error);
        }
    };

    const start = () => new Promise((resolve) => {
        if (started) {
            resolve({ ok: true, port: boundPort });
            return;
        }
        const next = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };
        next.on('error', (error) => {
            lastError = String(error?.message || error);
            // 端口被占（例如同时开了两个被控端）：HTTP 服务照常跑，只是发现不可用。
            log?.warn?.(`[Link] UDP 发现端口 ${port} 不可用（HTTP 服务不受影响）：${lastError}`);
            try {
                next.close();
            } catch {
                /* already closed */
            }
            if (socket === next) socket = null;
            started = false;
            finish({ ok: false, port: 0, error: lastError });
        });
        next.on('message', (buffer, rinfo) => reply(buffer, rinfo));
        next.bind(port, '0.0.0.0', () => {
            socket = next;
            started = true;
            try {
                boundPort = next.address().port;
            } catch {
                boundPort = port;
            }
            boundPort = boundPort || port;
            log?.info?.(`[Link] UDP 发现应答已启动：端口 ${boundPort}`);
            finish({ ok: true, port: boundPort });
        });
    });

    const stop = () => {
        const closing = socket;
        socket = null;
        started = false;
        boundPort = 0;
        if (!closing) return Promise.resolve();
        return new Promise((resolve) => {
            try {
                closing.close(() => resolve());
            } catch {
                resolve();
            }
            setTimeout(resolve, 300).unref?.();
        });
    };

    return {
        start,
        stop,
        info: () => ({ running: started, port: boundPort || 0, error: lastError }),
    };
};


/**
 * 控制端 UDP 探测：发 probe 广播/单播（默认 255.255.255.255、127.0.0.1、各网卡广播），
 * 在 waitMs 窗口内收集 host 回包，逐个回调 {id,name,platform,port,host:rinfo.address,pairWindowOpen,allowPair}。
 * 窗口结束即关 socket；调用方据此决定要不要走 HTTP /24 扫描兜底。
 */
const probeHosts = ({ clientId = '', port = DISCOVERY_PORT, waitMs = 1300, targets = probeTargets(), onHost, log, probeTimes = null } = {}) => new Promise((resolve) => {
    let socket = null;
    let finished = false;
    const timers = [];
    const finish = () => {
        if (finished) return;
        finished = true;
        timers.forEach(timer => clearTimeout(timer));
        try {
            socket?.close();
        } catch {
            /* already closed */
        }
        socket = null;
        resolve();
    };
    try {
        socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (error) {
        log?.warn?.('[Link] 创建 UDP 探测 socket 失败', error);
        resolve();
        return;
    }
    socket.on('error', (error) => {
        log?.warn?.('[Link] UDP 探测失败（将走 HTTP 扫描兜底）', error);
        finish();
    });
    socket.on('message', (buffer, rinfo) => {
        if (!rinfo || !isPrivateAddress(rinfo.address)) return;
        const host = readHost(buffer);
        if (!host) return;
        try {
            onHost?.({ ...host, host: rinfo.address, source: 'udp' });
        } catch (error) {
            log?.warn?.('[Link] 处理 UDP 发现回包失败', error);
        }
    });
    socket.bind(0, () => {
        if (finished) return;
        try {
            socket.setBroadcast(true);
        } catch {
            /* 某些系统不允许广播：127.0.0.1 仍可用 */
        }
        const payload = Buffer.from(JSON.stringify(buildProbe(clientId)));
        const sendAll = () => {
            if (finished) return;
            targets.forEach((target) => {
                try {
                    socket.send(payload, port, target, () => undefined);
                } catch {
                    /* 某个广播地址不可用就跳过 */
                }
            });
        };
        sendAll();
        const followUps = Array.isArray(probeTimes) ? probeTimes : [Math.min(350, Math.floor(waitMs / 3)), Math.min(700, Math.floor((waitMs * 2) / 3))];
        followUps.forEach((ms) => {
            if (!(ms > 0) || ms >= waitMs) return;
            const timer = setTimeout(sendAll, ms);
            timers.push(timer);
        });
        const end = setTimeout(finish, waitMs);
        timers.push(end);
    });
});

module.exports = {
    DISCOVERY_PORT,
    DISCOVERY_MAGIC,
    probeTargets,
    buildProbe,
    readProbe,
    readHost,
    createHostResponder,
    probeHosts,
};
