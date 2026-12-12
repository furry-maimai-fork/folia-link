'use strict';

// lib/netInfo.cjs
// 找出这台机器在局域网里的 IPv4 地址。多网卡（VMware、WSL、VPN 虚拟网卡）时按「像不像家里的网」排序：
// 192.168 / 10 / 172.16-31 优先，其余（公网、容器网段）排后面。手机扫二维码要连的那个地址就是这里第一个。

const os = require('os');

const privateRank = (address) => {
    if (address.startsWith('192.168.')) return 0;
    if (address.startsWith('10.')) return 1;
    const m = /^172\.(\d+)\./.exec(address);
    if (m) {
        const second = Number(m[1]);
        if (second >= 16 && second <= 31) return 2;
    }
    if (address.startsWith('169.254.')) return 9; // 链路本地：基本连不上
    return 5;
};

/** 局域网 IPv4 地址，最像家里网的那个在前。 */
const lanAddresses = () => {
    const list = [];
    const interfaces = os.networkInterfaces();
    Object.keys(interfaces).forEach((name) => {
        (interfaces[name] || []).forEach((entry) => {
            if (!entry || entry.internal) return;
            const family = typeof entry.family === 'string' ? entry.family : `IPv${entry.family}`;
            if (family !== 'IPv4') return;
            if (entry.address.startsWith('169.254.')) return;
            list.push({ name, address: entry.address, rank: privateRank(entry.address) });
        });
    });
    list.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
    const seen = new Set();
    return list.filter((entry) => {
        if (seen.has(entry.address)) return false;
        seen.add(entry.address);
        return true;
    });
};

/** 一个能写进二维码的基地址；没有局域网地址时回环，至少本机能开。 */
const preferredAddress = () => lanAddresses()[0] || { name: 'loopback', address: '127.0.0.1' };

module.exports = { lanAddresses, preferredAddress };
