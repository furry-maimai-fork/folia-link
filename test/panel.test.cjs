'use strict';

// test/panel.test.cjs
// 用 jsdom 把设置面板挂一遍：这一步在真机之前就能拦住「引导写了但没渲染」「二维码字段忘了接」这类错。
// 跑法：node test/panel.test.cjs

const assert = require('assert');
const { JSDOM } = require('D:/folia/folia-major/node_modules/jsdom');

const log = { info: () => {}, warn: (...a) => console.error('[warn]', ...a), error: (...a) => console.error('[error]', ...a) };

const STATUS = {
    running: true,
    port: 47123,
    code: '246810',
    codeExpiresInMs: 240000,
    pairUrl: 'http://192.168.1.5:47123/?c=246810',
    addresses: ['192.168.1.5'],
    paired: 0,
    clients: 0,
    allowControl: true,
    allowPair: true,
    qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M1 1h8v8h-8z"/></svg>',
    linkUrl: 'https://dl.folia-ce.cn/#h=192.168.1.5&p=47123&c=246810&n=PC',
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const main = async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const { document } = dom.window;
    const container = document.getElementById('root');

    let registered = null;
    const values = { enabled: true, allowControl: true, allowPair: true, port: 45871 };
    const changeListeners = new Set();

    const sectionHandle = {
        id: 'link',
        settings: {
            get: () => ({ ...values }),
            set: (patch) => {
                Object.assign(values, patch);
                changeListeners.forEach(listener => listener());
            },
            reset: () => undefined,
            onChange: (listener) => {
                changeListeners.add(listener);
                return () => changeListeners.delete(listener);
            },
            schema: [],
        },
    };

    const rpc = async (name) => {
        if (name === 'status') return STATUS;
        if (name === 'prefs') return STATUS;
        if (name === 'commands') return [];
        if (name === 'state') return { ok: true };
        return null;
    };

    const folium = {
        env: { context: 'main' },
        host: { folia: { minor: 9 } },
        log,
        rpc: { call: rpc, on: () => () => undefined },
        registries: {
            settingsSections: {
                register: (definition) => {
                    registered = definition;
                    return sectionHandle;
                },
            },
        },
        ui: { toast: () => undefined },
        playback: {
            getState: () => ({ song: null, state: 'stopped', position: 0, duration: 0, liked: false, canLike: false }),
            getVolume: () => ({ volume: 1, muted: false }),
            getLoopMode: () => 'off',
            getQueue: () => ({ items: [], length: 0, currentIndex: -1 }),
        },
        lyrics: { getLines: () => [] },
    };

    const mod = await import('file:///D:/folia/folia-link/client.mjs');
    mod.default(folium);

    assert.ok(registered, '应该注册了一个设置分类');
    assert.strictEqual(registered.id, 'link');
    assert.ok(typeof registered.settingsPanel === 'function', '应该有自绘面板');

    const cleanup = await registered.settingsPanel(container, {
        every: (ms, listener) => {
            const timer = setInterval(listener, ms);
            return () => clearInterval(timer);
        },
        onChange: () => () => undefined,
        onFrame: () => () => undefined,
        onResize: () => () => undefined,
        onDispose: () => undefined,
        locale: 'zh-CN',
        getTheme: () => ({}),
        settings: sectionHandle.settings,
    });
    await wait(120);
    const text = container.textContent || '';

    // 1. 三步引导
    const steps = container.querySelectorAll('ol li');
    assert.strictEqual(steps.length, 3, `应有 3 条引导，实际 ${steps.length}`);
    assert.ok(steps[0].textContent.includes('Folia Lite'), '第一步要写装 App');
    assert.ok(steps[1].textContent.includes('下载页'), '第二步要写浏览器扫就是下载页');
    assert.ok(steps[2].textContent.includes('配对码'), '第三步要写配对码');
    console.log('ok  三步引导在');

    // 2. 二维码只有一张：App 扫了连电脑，浏览器扫了进下载页
    const qrNodes = container.querySelectorAll('svg');
    assert.strictEqual(qrNodes.length, 1, `面板上应该只有一张二维码，实际 ${qrNodes.length}`);
    assert.ok(qrNodes[0].outerHTML.includes('viewBox="0 0 10 10"'), '二维码不是状态里那一张');
    console.log('ok  一张二维码，两种归宿');

    // 3. 配对码
    assert.ok(text.includes('246810'), '配对码应显示出来');
    console.log('ok  6 位配对码在');

    // 4. 状态行
    assert.ok(text.includes('局域网服务运行中'), '运行状态要显示');
    assert.ok(text.includes('47123'), '端口要显示');
    console.log('ok  状态行正确');

    // 5. 两个开关（总开关交给 Folia 的模组面板）
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    assert.strictEqual(checkboxes.length, 2, `应有 2 个开关，实际 ${checkboxes.length}`);
    console.log('ok  只剩联动的两个权限开关');

    cleanup?.();
    console.log('\n全部通过');
    process.exit(0);
};

main().catch((error) => {
    console.error('\n失败：', error);
    process.exit(1);
});
