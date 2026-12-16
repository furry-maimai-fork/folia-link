// lib/qrImage.mjs
// 控制端「选择二维码图片 / 粘贴图片」解码：jsQR 解码 + 链接交给主进程 connectLink 解析。
// jsQR 只有在真正解码时才动态加载（vendor/jsQR.js，UMD 挂到 self.jsQR）；测试里可预设 globalThis.jsQR 直接 mock，
// 或只测纯函数 decodeImageData()，不需要 DOM/Canvas。图片只在本机解码，不上传。

let jsQRPromise = null;

/** 取 jsQR 解码函数；优先用已注入的 globalThis.jsQR（测试/宿主），否则动态加载 vendor/jsQR.js。 */
export async function loadJsQR({ importer = null } = {}) {
    if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
    if (!jsQRPromise) {
        const load = importer || (() => import('../vendor/jsQR.js'));
        jsQRPromise = Promise.resolve().then(load).catch(() => undefined);
    }
    await jsQRPromise;
    if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
    const selfObj = typeof globalThis.self !== 'undefined' ? globalThis.self : null;
    if (selfObj && typeof selfObj.jsQR === 'function') return selfObj.jsQR;
    return null;
}

/** 纯函数：RGBA 像素 → 二维码文本（解不出返回 ''）；不碰 DOM，可在 Node 测试里直接跑。 */
export function decodeImageData(data, width, height, jsQR) {
    if (!jsQR || !data || !(width > 0) || !(height > 0)) return '';
    try {
        const result = jsQR(data, width, height);
        return result && result.data ? String(result.data) : '';
    } catch {
        return '';
    }
}

/** 把图片 Blob 画到 canvas 取 RGBA；优先 createImageBitmap（Chromium/Electron），退化到 Image + object URL。 */
export async function blobToImageData(blob, { doc = null, maxSide = 1600 } = {}) {
    const documentRef = doc || (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
    if (!documentRef) throw new Error('no-document');
    let source = null;
    let width = 0;
    let height = 0;
    let release = null;
    if (typeof globalThis.createImageBitmap === 'function') {
        source = await globalThis.createImageBitmap(blob);
        width = Number(source.width) || 0;
        height = Number(source.height) || 0;
        release = () => {
            try {
                source.close?.();
            } catch {
                /* ignore */
            }
        };
    } else {
        if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Image === 'undefined') throw new Error('image-decode-unavailable');
        const objectUrl = URL.createObjectURL(blob);
        try {
            source = await new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('image-load-failed'));
                img.src = objectUrl;
            });
            width = Number(source.naturalWidth || source.width) || 0;
            height = Number(source.naturalHeight || source.height) || 0;
        } finally {
            release = () => URL.revokeObjectURL(objectUrl);
        }
    }
    try {
        if (!(width > 0) || !(height > 0)) throw new Error('empty-image');
        const scale = Math.min(1, maxSide / Math.max(width, height));
        const canvas = documentRef.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('canvas-unavailable');
        if (context.imageSmoothingEnabled !== undefined) context.imageSmoothingEnabled = false;
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        return { data: image.data, width: image.width, height: image.height };
    } finally {
        release?.();
    }
}

/** 图片 Blob → 二维码文本（识别不到返回 ''）。 */
export async function decodeQrBlob(blob, { jsQR = null, doc = null, importer = null } = {}) {
    const library = jsQR || (await loadJsQR({ importer }));
    if (!library) throw new Error('qr-decoder-unavailable');
    const image = await blobToImageData(blob, { doc });
    return decodeImageData(image.data, image.width, image.height, library);
}

/** 把图片 URL 直接画到 canvas 取 RGBA（fetch 读不到 folia-mod:// 时走这条）。 */
export async function imageUrlToImageData(url, { doc = null, maxSide = 1600 } = {}) {
    const documentRef = doc || (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
    if (!documentRef) throw new Error('no-document');
    if (typeof Image === 'undefined') throw new Error('image-decode-unavailable');
    const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('image-load-failed'));
        img.src = url;
    });
    const width = Number(image.naturalWidth || image.width) || 0;
    const height = Number(image.naturalHeight || image.height) || 0;
    if (!(width > 0) || !(height > 0)) throw new Error('empty-image');
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const canvas = documentRef.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('canvas-unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    return { data: pixels.data, width: pixels.width, height: pixels.height };
}

/**
 * 读取图片 URL（如 folium.ui.pickFile 给的 folia-mod:// 地址）→ 二维码文本。
 * 先试 fetch（测试可 mock fetch）；fetch 不可用/失败时退回 <img> 加载（Electron 里 folia-mod:// 可能不支持 fetch）。
 */
export async function decodeQrUrl(url, { jsQR = null, doc = null, importer = null, fetchImpl = null } = {}) {
    const library = jsQR || (await loadJsQR({ importer }));
    if (!library) throw new Error('qr-decoder-unavailable');
    const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? (...args) => globalThis.fetch(...args) : null);
    if (doFetch) {
        try {
            const response = await doFetch(url);
            if (response && response.ok !== false && typeof response.blob === 'function') {
                const blob = await response.blob();
                const image = await blobToImageData(blob, { doc });
                return decodeImageData(image.data, image.width, image.height, library);
            }
        } catch {
            /* 继续走 <img> 兜底 */
        }
    }
    const image = await imageUrlToImageData(url, { doc });
    return decodeImageData(image.data, image.width, image.height, library);
}
