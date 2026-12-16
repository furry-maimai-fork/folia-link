'use strict';

// lib/netInfo.cjs
// 局域网地址工具：挑本机 IPv4、判断私网/回环来源、算 /24 广播地址与扫描主机表。
// 多网卡（VMware、WSL、VPN 虚拟网卡）时按「像不像家里的网」排序：192.168 / 10 / 172.16-31 优先。
// 被控端只回私网/回环来源；控制端 UDP 探测发广播 + 127.0.0.1（同一台机器两个实例也能互发现），
// HTTP 扫描兜底按每个私网网卡的 /24 逐个主机找 45871..45880。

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

/** 只接受局域网/回环地址（IPv4 私网、回环、链路本地；IPv6 唯一本地/链路本地/回环）。 */
const isPrivateAddress = (address) => {
    const value = String(address || '').trim();
    if (!value) return false;
    let ipv4 = value;
    if (ipv4.startsWith('::ffff:')) ipv4 = ipv4.slice(7);
    if (ipv4 === '::1') return true;
    if (ipv4.includes(':')) {
        const head = ipv4.toLowerCase();
        // fc00::/7（唯一本地）与 fe80::/10（链路本地）。
        return head.startsWith('fc') || head.startsWith('fd') || /^fe[89ab]/.test(head);
    }
    if (ipv4 === 'localhost') return true;
    const parts = ipv4.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    return parts[0] === 10
        || parts[0] === 127
        || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
        || (parts[0] === 192 && parts[1] === 168)
        || (parts[0] === 169 && parts[1] === 254);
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

const ipToLong = (ip) => ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
const longToIp = (value) => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');

const lanInterfaces = () => {
    const result = [];
    const interfaces = os.networkInterfaces();
    Object.keys(interfaces).forEach((name) => {
        (interfaces[name] || []).forEach((entry) => {
            if (!entry || entry.internal) return;
            const family = typeof entry.family === 'string' ? entry.family : `IPv${entry.family}`;
            if (family !== 'IPv4' || !isPrivateAddress(entry.address)) return;
            if (entry.address.startsWith('169.254.')) return;
            const mask = entry.netmask || '255.255.255.0';
            const addressLong = ipToLong(entry.address);
            const maskLong = ipToLong(mask);
            const network = (addressLong & maskLong) >>> 0;
            const broadcast = (network | (~maskLong >>> 0)) >>> 0;
            result.push({
                name,
                address: entry.address,
                netmask: mask,
                broadcast: longToIp(broadcast),
                network24: longToIp((addressLong & 0xffffff00) >>> 0),
            });
        });
    });
    return result;
};

/** 各私网网卡的广播地址（去重）。 */
const broadcastAddresses = () => {
    const set = new Set();
    lanInterfaces().forEach((entry) => {
        if (entry.broadcast) set.add(entry.broadcast);
    });
    return Array.from(set);
};

/** HTTP 扫描兜底的主机表：每个私网网卡的 /24，外加 127.0.0.1（同机双实例/本机测试）。 */
const scanHosts = () => {
    const set = new Set(['127.0.0.1']);
    lanInterfaces().forEach((entry) => {
        const base = entry.network24.split('.').map(Number);
        for (let host = 1; host <= 254; host += 1) set.add(`${base[0]}.${base[1]}.${base[2]}.${host}`);
    });
    return Array.from(set);
};

module.exports = {
    isPrivateAddress,
    lanAddresses,
    preferredAddress,
    lanInterfaces,
    broadcastAddresses,
    scanHosts,
};
