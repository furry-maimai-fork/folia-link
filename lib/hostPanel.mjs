// lib/hostPanel.mjs
// 被控端面板：桌面化布局。角色/设备名/服务状态、二维码与配对码、权限开关、已配对设备、主题覆盖。
// 设置区（宽）用两栏；播放页右下角页签（窄）单栏堆叠。所有开关与设备名先写本地设置并立即回显。

import {
    h, hintText, makeButton, createSegmented, createCard, platformLabel, syncColorScheme,
} from './ui.mjs';

// 权限 chip：与 Lite「强制横屏 → 用到」同款紧凑勾选块；标签用 5 语言短 key。
const PERM_ITEMS = [
    { key: 'allowTransport', chipKey: 'perm.chipTransport', fallback: '播放控制' },
    { key: 'allowVolume', chipKey: 'perm.chipVolume', fallback: '音量' },
    { key: 'allowQueue', chipKey: 'perm.chipQueue', fallback: '队列' },
    { key: 'allowLyrics', chipKey: 'perm.chipLyrics', fallback: '歌词' },
    { key: 'allowTheme', chipKey: 'perm.chipTheme', fallback: '主题' },
    { key: 'allowStyle', chipKey: 'perm.chipStyle', fallback: '样式' },
    { key: 'allowPair', chipKey: 'perm.chipPair', fallback: '新配对' },
];

const every = (ctx, ms, fn) => {
    if (ctx && typeof ctx.every === 'function') return ctx.every(ms, fn);
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
};

const cleanName = (raw) => String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);

export function mountHostPanel(app, root, ctx, { surface = 'settings' } = {}) {
    const doc = root.ownerDocument || document;
    const { t } = app;
    const isPlayer = surface === 'player';
    const wrap = h(doc, 'div', 'fk-view');
    wrap.setAttribute('data-fk', 'host-panel');
    wrap.setAttribute('data-surface', surface);
    root.appendChild(wrap);

    let disposed = false;
    try {
        app.acquireHostPanel?.();
    } catch {
        /* ignore */
    }
    app.refresh?.();

    let paintNow = null;
    const applySetting = (patch) => {
        app.setSettings(patch);
        paintNow?.();
    };

    /* ------------------------------------------------------------------ 头部：角色 / 状态 / 设备名 */
    const roleSeg = createSegmented(doc, {
        options: [
            { value: 'host', label: t('role.host', '被控端') },
            { value: 'control', label: t('role.control', '控制端') },
        ],
        value: 'host',
        fkPrefix: 'role',
        onChange: (value) => {
            if (value === 'control') app.setRole('control');
            else {
                roleSeg.setValue('host');
                paintNow?.();
            }
        },
    });
    const statusDot = h(doc, 'span', 'fk-dot');
    const statusText = h(doc, 'span', 'fk-status-text', t('host.reading', '正在读取…'));
    statusText.setAttribute('data-fk', 'host-status');
    const statusDetail = h(doc, 'span', 'fk-status-detail');
    statusDetail.setAttribute('data-fk', 'host-detail');
    const statusWords = h(doc, 'div', 'fk-status-words');
    statusWords.append(statusText, statusDetail);
    const statusCluster = h(doc, 'div', 'fk-status');
    statusCluster.append(statusDot, statusWords);
    const headMain = h(doc, 'div', 'fk-head-main');
    headMain.append(roleSeg.root, statusCluster);

    const nameField = h(doc, 'label', 'fk-name-field');
    nameField.append(h(doc, 'span', 'fk-name-label', t('common.deviceName', '设备名')));
    const nameInput = h(doc, 'input', 'fk-input');
    nameInput.type = 'text';
    nameInput.maxLength = 32;
    nameInput.setAttribute('data-fk', 'device-name');
    nameInput.setAttribute('aria-label', t('common.deviceName', '设备名'));
    nameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            nameInput.blur?.();
        }
    });
    nameInput.addEventListener('change', () => {
        const value = cleanName(nameInput.value);
        const previous = cleanName(getCurrentValues().deviceName || currentStatus?.deviceName || '');
        if (!value) {
            nameInput.value = previous;
            return;
        }
        if (value !== cleanName(app.getSettings?.().deviceName || '')) applySetting({ deviceName: value });
        else nameInput.value = value;
    });
    nameField.appendChild(nameInput);
    const head = h(doc, 'div', 'fk-head');
    head.append(headMain, nameField);
    wrap.appendChild(head);

    /* ------------------------------------------------------------------ 卡片：配对 */
    const pairCard = createCard(doc, { title: t('host.codeLabel', '配对码') });
    const pairBody = h(doc, 'div', 'fk-pair');
    const qrBox = h(doc, 'div', 'fk-qr');
    qrBox.setAttribute('data-fk', 'host-qr');
    const pairSide = h(doc, 'div', 'fk-pair-side');
    const codeHead = h(doc, 'div', 'fk-pair-code-label');
    const codeExpire = h(doc, 'span', 'fk-pair-expire');
    codeHead.append(codeExpire);
    const codeText = h(doc, 'div', 'fk-pair-code', '······');
    codeText.setAttribute('data-fk', 'host-code');
    const pairMeta = h(doc, 'div', 'fk-pair-meta');
    pairMeta.setAttribute('data-fk', 'host-pair-meta');
    pairSide.append(codeHead, codeText, pairMeta);

    const actionError = (label, error) => {
        const message = t('common.actionFailed', '{{action}}失败：{{error}}', { action: label, error: String(error?.message || error) });
        app.toast(message, 'error');
    };
    const runAction = async (label, fn) => {
        try {
            await fn();
        } catch (error) {
            app.log?.warn?.('[Link] ' + label + ' 失败', error);
            actionError(label, error);
        }
    };
    const btnRotate = makeButton(doc, {
        label: t('host.rotate', '换一个配对码'),
        icon: 'refresh',
        fk: 'host-rotate',
        onClick: () => runAction(t('host.rotate', '换一个配对码'), () => app.hostAction('rotate')),
    });
    const btnClear = makeButton(doc, {
        label: t('host.clear', '清空所有配对'),
        icon: 'unlink',
        fk: 'host-clear',
        ghost: true,
        onClick: () => runAction(t('host.clear', '清空所有配对'), async () => {
            await app.hostAction('revoke');
            app.toast(t('host.clearedToast', '已清空配对，控制端需要重新配对'), 'success');
        }),
    });
    const btnRestart = makeButton(doc, {
        icon: 'power',
        iconOnly: true,
        small: true,
        fk: 'host-restart',
        ariaLabel: t('host.restart', '重启服务'),
        title: t('host.restart', '重启服务'),
        onClick: () => runAction(t('host.restart', '重启服务'), () => app.hostAction('restart')),
    });
    const pairActions = h(doc, 'div', 'fk-pair-actions');
    pairActions.append(btnRotate, btnClear, btnRestart);
    pairSide.appendChild(pairActions);
    pairBody.append(qrBox, pairSide);
    pairCard.body.appendChild(pairBody);

    /* ------------------------------------------------------------------ 主题覆盖提示 */
    const overrideBox = h(doc, 'div', 'fk-stage');
    overrideBox.setAttribute('data-fk', 'host-theme-override');
    overrideBox.style.display = 'none';
    const overrideText = h(doc, 'span', 'fk-stage-text');
    const btnRestoreTheme = makeButton(doc, {
        label: t('host.restoreTheme', '恢复本机主题'),
        small: true,
        ghost: true,
        fk: 'host-restore-theme',
        onClick: () => runAction(t('host.restoreTheme', '恢复本机主题'), async () => {
            app.hostRestoreTheme();
            app.toast(t('host.themeRestoredToast', '已恢复本机主题'), 'success');
        }),
    });
    overrideBox.append(overrideText, btnRestoreTheme);

    /* ------------------------------------------------------------------ 卡片：权限（紧凑 chip，整颗可点） */
    const permCard = createCard(doc, { title: t('host.permTitle', '被控端权限') });
    const permCount = h(doc, 'span', 'fk-card-meta', '');
    permCount.setAttribute('data-fk', 'perm-count');
    permCard.head.appendChild(permCount);
    const permChipsBox = h(doc, 'div', 'fk-chips');
    permChipsBox.setAttribute('role', 'group');
    permChipsBox.setAttribute('aria-label', t('host.permTitle', '被控端权限'));
    permChipsBox.setAttribute('data-fk', 'perm-chips');
    const permChips = new Map();
    const permPending = new Map();
    const permTimers = new Set();
    const applyPerm = (key, next) => {
        permPending.set(key, next);
        applySetting({ [key]: next });
        const timer = setTimeout(() => {
            permTimers.delete(timer);
            if (disposed) return;
            if (permPending.get(key) === next) permPending.delete(key);
            paintNow?.();
        }, 900);
        permTimers.add(timer);
    };
    for (const item of PERM_ITEMS) {
        const chip = h(doc, 'button', 'fk-chip');
        chip.type = 'button';
        chip.setAttribute('role', 'checkbox');
        chip.setAttribute('aria-checked', 'true');
        chip.setAttribute('data-fk', 'perm-' + item.key);
        chip.textContent = t(item.chipKey, item.fallback);
        chip.addEventListener('click', () => {
            const current = (app.getSettings() || {})[item.key] !== false;
            applyPerm(item.key, !current);
        });
        permChips.set(item.key, chip);
        permChipsBox.appendChild(chip);
    }
    permCard.body.appendChild(permChipsBox);
    const permHint = hintText(doc, t('host.permHint', '关闭后控制端不能修改，仍可查看'));
    permCard.body.appendChild(permHint);

    /* ------------------------------------------------------------------ 卡片：已配对设备 */
    const clientsCard = createCard(doc, { title: t('host.clientsTitle', '已配对设备') });
    const clientsBox = h(doc, 'div', 'fk-list');
    clientsBox.setAttribute('data-fk', 'host-clients');
    clientsCard.body.appendChild(clientsBox);

    /* ------------------------------------------------------------------ 布局 */
    if (isPlayer) {
        wrap.append(pairCard.root, overrideBox, permCard.root, clientsCard.root);
    } else {
        const layout = h(doc, 'div', 'fk-layout');
        const mainCol = h(doc, 'div', 'fk-col');
        const sideCol = h(doc, 'div', 'fk-col');
        mainCol.append(pairCard.root);
        wrap.appendChild(overrideBox);
        mainCol.append(clientsCard.root);
        sideCol.append(permCard.root);
        layout.append(mainCol, sideCol);
        wrap.appendChild(layout);
    }

    /* ------------------------------------------------------------------ 同步 */
    let lastQrSig = null;
    let lastClientsSig = '';
    let currentStatus = app.hostStatus() || null;
    let currentValues = app.getSettings() || {};

    function getCurrentValues() {
        return app.getSettings() || currentValues || {};
    }

    const paint = () => {
        if (disposed) return;
        syncColorScheme(root);
        currentStatus = app.hostStatus() || currentStatus;
        currentValues = getCurrentValues();
        const role = app.role();
        roleSeg.setValue(role === 'control' ? 'control' : 'host');

        // 设备名：settings 优先；只有不在编辑时才写回输入框（乐观更新不被旧 hostStatus 覆盖）。
        const nameNow = cleanName(currentValues.deviceName || currentStatus?.deviceName || app.runtime?.identity?.name || '');
        if (doc.activeElement !== nameInput && nameInput.value !== nameNow) nameInput.value = nameNow;

        const status = currentStatus;
        const running = Boolean(status && status.running);
        statusDot.className = 'fk-dot ' + (running ? 'is-ok' : 'is-off');
        statusText.textContent = running ? t('host.statusRunning', '局域网服务运行中') : t('host.statusStopped', '没有运行');
        statusDetail.textContent = running
            ? t('host.detailRunning', '端口 {{port}} · 已配对 {{paired}} · 在线 {{clients}}', {
                port: status.port,
                paired: status.paired,
                clients: status.clients,
            })
            : t('host.detailStopped', '启动失败，检查端口和防火墙');

        codeText.textContent = running ? (status.code || '······') : '······';
        const expiresAt = (app.hostStatusAt?.() || Date.now()) + Number(status?.codeExpiresInMs || 0);
        const secondsLeft = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
        codeExpire.textContent = running ? String(Math.floor(secondsLeft / 60)) + ':' + String(secondsLeft % 60).padStart(2, '0') : '';
        codeExpire.title = running ? t('host.codeHint', '5 分钟内有效，配对成功后换码；一码一设备。') : '';
        const address = Array.isArray(status?.addresses) && status.addresses.length ? status.addresses[0] : '';
        pairMeta.textContent = running
            ? [address ? address + ':' + status.port : t('host.detailRunning', '端口 {{port}} · 已配对 {{paired}} · 在线 {{clients}}', { port: status.port, paired: status.paired, clients: status.clients }), t('host.expires', '{{m}}:{{s}} 后失效，配对成功后换码；一码一设备。', { m: Math.floor(secondsLeft / 60), s: String(secondsLeft % 60).padStart(2, '0') })]
                .filter(Boolean).join(' · ')
            : t('host.expiresStopped', '服务未运行。检查端口是否被占用。');
        pairMeta.style.display = 'none'; // 状态行已给出端口/设备；避免重复长句。保留节点供测试兼容。
        codeText.title = pairMeta.textContent;

        // 原生表单兜底：把当前码和链接写回 schema 字段。
        if (running && app.setSettings) {
            const wantedCode = status.code || '';
            const wantedUrl = status.linkUrl || '';
            if (currentValues.pairCode !== wantedCode || currentValues.pairUrl !== wantedUrl) {
                try {
                    app.setSettings({ pairCode: wantedCode, pairUrl: wantedUrl });
                } catch {
                    /* ignore */
                }
            }
        }

        const qrSig = running ? String((status.linkUrl || '') + '\n' + (status.qr || '')) : '';
        if (qrSig !== lastQrSig) {
            lastQrSig = qrSig;
            if (running && status.qr) {
                qrBox.innerHTML = status.qr;
            } else {
                qrBox.textContent = '';
                qrBox.appendChild(h(doc, 'div', 'fk-qr-empty', t('host.noQr', '服务没开，没有二维码')));
            }
        }

        let allowedCount = 0;
        for (const item of PERM_ITEMS) {
            const chip = permChips.get(item.key);
            if (!chip) continue;
            const value = currentValues[item.key] !== false;
            if (value) allowedCount += 1;
            const pending = permPending.get(item.key);
            if (pending !== undefined && value !== pending) permPending.delete(item.key);
            if (permPending.get(item.key) !== undefined) chip.setAttribute('aria-busy', 'true');
            else chip.removeAttribute('aria-busy');
            chip.setAttribute('aria-checked', value ? 'true' : 'false');
        }
        permCount.textContent = allowedCount + '/' + PERM_ITEMS.length;

        const override = Boolean(app.hostThemeOverride?.());
        overrideBox.style.display = override ? 'flex' : 'none';
        if (override) overrideText.textContent = t('host.themeOverride', '控制端正在覆盖本机主题');

        const list = Array.isArray(status?.clientList) ? status.clientList : [];
        const sig = JSON.stringify(list.map(entry => [entry.id, entry.name, entry.platform, entry.online, entry.at]));
        if (sig !== lastClientsSig) {
            lastClientsSig = sig;
            clientsBox.textContent = '';
            if (list.length === 0) {
                clientsBox.appendChild(h(doc, 'div', 'fk-empty', t('host.clientsEmpty', '暂无已配对设备')));
            } else {
                list.forEach((entry) => {
                    const row = h(doc, 'div', 'fk-client-row');
                    row.setAttribute('data-fk', 'client-row');
                    row.setAttribute('data-client-id', String(entry.id || ''));
                    const dot = h(doc, 'span', 'fk-dot ' + (entry.online ? 'is-ok' : 'is-off'));
                    const words = h(doc, 'div', 'fk-client-words');
                    const name = String(entry.name || '').trim() || t('host.clientUnnamed', '未命名设备');
                    const platform = platformLabel(entry.platform);
                    words.append(
                        h(doc, 'span', 'fk-client-name', name),
                        h(doc, 'span', 'fk-client-meta', [platform, entry.online ? t('host.clientOnline', '在线') : t('host.clientOffline', '离线')].filter(Boolean).join(' · ')),
                    );
                    row.append(dot, words);
                    if (entry.id) {
                        const revokeBtn = makeButton(doc, {
                            label: t('host.revoke', '撤销'),
                            small: true,
                            ghost: true,
                            danger: true,
                            fk: 'revoke-client',
                            onClick: () => runAction(t('host.revoke', '撤销'), async () => {
                                await app.hostAction('revokeClient', entry.id);
                                app.toast(t('host.revokeToast', '已撤销 {{name}} 的配对', { name }), 'success');
                            }),
                        });
                        revokeBtn.setAttribute('data-client-id', String(entry.id));
                        row.appendChild(revokeBtn);
                    }
                    clientsBox.appendChild(row);
                });
            }
        }
    };

    paintNow = paint;
    const offUpdate = app.onUpdate ? app.onUpdate(paint) : null;
    const stopTimer = every(ctx, 700, paint);
    paint();

    return () => {
        if (disposed) return;
        disposed = true;
        try {
            offUpdate?.();
        } catch {
            /* ignore */
        }
        try {
            stopTimer?.();
        } catch {
            /* ignore */
        }
        permTimers.forEach(timer => clearTimeout(timer));
        permTimers.clear();
        try {
            app.releaseHostPanel?.();
        } catch {
            /* ignore */
        }
        wrap.remove();
    };
}
