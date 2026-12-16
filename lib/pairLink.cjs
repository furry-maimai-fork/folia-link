'use strict';

// lib/pairLink.cjs
// 配对链接：被控端生成二维码内容，控制端解析二维码/粘贴链接。主进程与测试共用这一份。
// v2 形如 https://dl.folia-ce.cn/#v=2&h=<ip>&p=<port>&c=<6位码>&n=<name>&d=<deviceId>&r=host
// 兼容旧 ?h=… 查询串、folialite://pair?… 与 http://<ip>:<port>/?c=…；参数只认私网/回环地址。
// 二维码里永远不放 token（截图会外传）；token 由配对成功后的响应发放。

const { isPrivateAddress } = require('./netInfo.cjs');

const LINK_ORIGIN = 'https://dl.folia-ce.cn';
const DEFAULT_PORT = 45871;

/** 生成被控端二维码链接（参数放 # 片段，浏览器打开下载页时不会把内网信息发给站点）。 */
const buildLinkUrl = ({ host, port, code, name = '', deviceId = '', role = 'host', origin = LINK_ORIGIN } = {}) => {
    const params = new URLSearchParams();
    params.set('v', '2');
    params.set('h', String(host || '127.0.0.1'));
    params.set('p', String(Number(port) || DEFAULT_PORT));
    if (code) params.set('c', String(code));
    if (name) params.set('n', String(name).slice(0, 32));
    if (deviceId) params.set('d', String(deviceId));
    params.set('r', String(role || 'host'));
    return `${origin || LINK_ORIGIN}/#${params.toString()}`;
};

const cleanCode = (value) => String(value ?? '').replace(/\D/g, '').slice(0, 6);

/**
 * 解析二维码链接 / 粘贴文本。
 * @returns {{ok: true, link: {host: string, port: number, code: string, name: string, deviceId: string, role: string, version: number, source: 'fragment'|'query'|'legacy'|'raw', raw: string}} | {ok: false, error: string}}
 */
const parsePairLink = (input) => {
    let raw = String(input ?? '').trim().replace(/^["'<\s]+|[">'\s]+$/g, '');
    if (!raw || raw.length > 4096) return { ok: false, error: 'invalid-link' };
    let legacy = false;
    if (/^folialite:\/\/pair/i.test(raw)) {
        legacy = true;
        raw = raw.replace(/^folialite:\/\/pair/i, 'https://dl.folia-ce.cn/');
        if (!raw.includes('?') && !raw.includes('#')) raw += '/';
    } else if (/^dl\.folia-ce\.cn\//i.test(raw)) {
        raw = `https://${raw}`;
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        // 允许直接粘贴 "192.168.1.5:45871" 或 "?h=…&p=…&c=…" 这样的片段。
        if (/^\?/.test(raw) || /(?:^|&)h=/.test(raw)) raw = `${LINK_ORIGIN}/${raw.startsWith('?') ? '' : '#'}${raw.replace(/^[?#]/, '')}`;
        else raw = `http://${raw}`;
    }
    let url;
    try {
        url = new URL(raw);
    } catch {
        return { ok: false, error: 'invalid-link' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'invalid-link' };
    const fragment = url.hash && url.hash.length > 1 ? url.hash.slice(1) : '';
    // 片段里可能再带一个 '?'（旧式 #?h=…）；URLSearchParams 能容忍前导 '?'。
    const sources = [];
    if (fragment) sources.push({ source: 'fragment', params: new URLSearchParams(fragment.replace(/^\?/, '')) });
    if (url.search && url.search.length > 1) sources.push({ source: legacy ? 'legacy' : 'query', params: new URLSearchParams(url.search) });
    // 片段与查询串都可能有参数：片段优先，缺的字段用查询串补。
    const get = (names) => {
        for (const entry of sources) {
            for (const name of names) {
                const value = entry.params.get(name);
                if (value !== null && String(value).trim() !== '') return { value: String(value).trim(), source: entry.source };
            }
        }
        return null;
    };
    const h = get(['h', 'host']);
    const p = get(['p', 'port']);
    const c = get(['c', 'code']);
    const n = get(['n', 'name']);
    const d = get(['d', 'id', 'device', 'deviceId']);
    const r = get(['r', 'role']);
    const v = get(['v', 'proto', 'version']);
    let host = h ? h.value : '';
    if (!host) {
        // 旧链接 http://<ip>:<port>/?c=… 没写 h：用 URL 主机名。
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) || url.hostname === 'localhost') host = url.hostname;
        else return { ok: false, error: 'invalid-link' };
    }
    if (host === 'localhost') host = '127.0.0.1';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || !isPrivateAddress(host)) return { ok: false, error: 'not-lan' };
    const portNumber = Number(p ? p.value : url.port || DEFAULT_PORT);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return { ok: false, error: 'invalid-link' };
    const code = cleanCode(c ? c.value : '');
    const source = (h && h.source) || (n && n.source) || (c && c.source) || (v && v.source) || 'raw';
    return {
        ok: true,
        link: {
            host,
            port: portNumber,
            code,
            name: n ? n.value.slice(0, 32) : '',
            deviceId: d ? d.value.slice(0, 64) : '',
            role: r ? r.value : '',
            version: v && Number.isFinite(Number(v.value)) ? Number(v.value) : 1,
            source,
            raw: String(input ?? '').trim(),
        },
    };
};

/** 按主机与端口生成 token 存储键（二维码里没有端口/设备 id 时也能用）。 */
const peerKey = ({ deviceId = '', host = '', port = 0 } = {}) => (deviceId ? `id:${deviceId}` : `addr:${host}:${port}`);

module.exports = { LINK_ORIGIN, DEFAULT_PORT, buildLinkUrl, parsePairLink, peerKey };
