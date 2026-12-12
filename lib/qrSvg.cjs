'use strict';

// lib/qrSvg.cjs
// 用 vendor/ 里的纯 JS 编码器把配对地址画成 SVG。不引 npm：模组里只放这一个 MIT 单文件。
// 编码器是同步的，一张码 1ms 量级，设置面板每次刷新重画一次没有负担。

const qrcode = require('../vendor/qrcode.js');

/**
 * 把文本编成二维码的 SVG 字符串。
 * @param {string} text 要编进去的内容（配对地址）
 * @param {{size?: number, margin?: number, dark?: string, light?: string}} [options]
 */
const qrSvg = (text, options = {}) => {
    const size = Math.max(64, Math.round(options.size ?? 220));
    const margin = Math.max(0, Math.round(options.margin ?? 8));
    const dark = options.dark ?? '#111114';
    const light = options.light ?? 'transparent';
    if (!text) return '';
    // 0 = 按内容自动选版本；M 级纠错，容错与密度折中，手机屏幕扫得上。
    const qr = qrcode(0, 'M');
    qr.addData(String(text), 'Byte');
    qr.make();
    const count = qr.getModuleCount();
    const box = count + margin * 2;
    const parts = [];
    for (let row = 0; row < count; row += 1) {
        for (let col = 0; col < count; col += 1) {
            if (qr.isDark(row, col)) parts.push(`M${col + margin} ${row + margin}h1v1h-1z`);
        }
    }
    const path = parts.join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="配对二维码">`
        + (light === 'transparent' ? '' : `<rect width="${box}" height="${box}" fill="${light}"/>`)
        + `<path d="${path}" fill="${dark}"/>`
        + '</svg>';
};

module.exports = { qrSvg };
