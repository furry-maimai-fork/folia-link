// lib/controlPanel.mjs
// 控制端面板：桌面化布局。
//   - 设置区（surface='settings'）：宽屏两栏，连接/权限在左，接受/样式/主题/音量在右；
//   - 播放页右下角页签（surface='player'）：窄栏单列，曲目/进度/播放控制/舞台歌词状态/队列置顶。
// 歌词正文由 Folia 舞台显示（后端 Stage API 投送），面板只显示紧凑的舞台状态，不再自绘歌词框。
// 开关/设备名先写本地设置并立即回显；失败与超时回滚由 client 的 prefs 流程负责，面板只跟随 app.getSettings()。

import {
    h, icon, makeButton, createToggle, createSegmented, createDropdown, createCard,
    setDisabled, setButtonIcon, setButtonLabel, fmtTime, platformLabel, syncColorScheme,
} from './ui.mjs';

const every = (ctx, ms, fn) => {
    if (ctx && typeof ctx.every === 'function') return ctx.every(ms, fn);
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
};

const PERM_ROWS = [
    { key: 'allowTransport', chipKey: 'perm.chipTransport', fallback: '播放控制' },
    { key: 'allowVolume', chipKey: 'perm.chipVolume', fallback: '音量' },
    { key: 'allowQueue', chipKey: 'perm.chipQueue', fallback: '队列' },
    { key: 'allowLyrics', chipKey: 'perm.chipLyrics', fallback: '歌词' },
    { key: 'allowTheme', chipKey: 'perm.chipTheme', fallback: '主题' },
    { key: 'allowStyle', chipKey: 'perm.chipStyle', fallback: '样式' },
    { key: 'allowPair', chipKey: 'perm.chipPair', fallback: '新配对' },
];

const INTENSITY_OPTIONS = [
    { value: 'calm', fallback: '舒缓' },
    { value: 'normal', fallback: '标准' },
    { value: 'chaotic', fallback: '强烈' },
];

const LOOP_ORDER = ['off', 'all', 'one'];

const cleanName = (raw) => String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);

export function mountControlPanel(app, root, ctx, { surface = 'settings' } = {}) {
    const doc = root.ownerDocument || document;
    const { t } = app;
    const isPlayer = surface === 'player';
    const wrap = h(doc, 'div', 'fk-view');
    wrap.setAttribute('data-fk', 'control-panel');
    wrap.setAttribute('data-surface', surface);
    root.appendChild(wrap);

    let disposed = false;
    let peerFilter = '';
    let peersSig = '';
    let queueSig = '';
    let stageSig = '';
    let pendingStyle = { mode: null, background: null, intensity: null };
    let volumeEditing = false;
    let localActionError = null;
    let lastStatus = null;
    let lastState = null;
    let lastCaps = null;
    let lastPerms = null;
    let paintNow = null;
    // 传输控制的乐观值：点击立即回显，收到新 state 对齐；失败/超时回滚。
    const pendingTransport = { playing: null, liked: null, loop: null, muted: null, until: 0 };
    const transportTimers = new Set();

    const getCurrentValues = () => app.getSettings() || {};
    const applySetting = (patch) => {
        app.setSettings(patch);
        paintNow?.();
    };
    app.refresh?.();

    /* ------------------------------------------------------------------ 头部：角色 / 状态 / 设备名 */
    const roleSeg = createSegmented(doc, {
        options: [
            { value: 'host', label: t('role.host', '被控端') },
            { value: 'control', label: t('role.control', '控制端') },
        ],
        value: 'control',
        fkPrefix: 'role',
        onChange: (value) => {
            if (value === 'host') app.setRole('host');
            else {
                roleSeg.setValue('control');
                paintNow?.();
            }
        },
    });
    const statusDot = h(doc, 'span', 'fk-dot');
    const statusText = h(doc, 'span', 'fk-status-text', t('control.disconnected', '未连接'));
    statusText.setAttribute('data-fk', 'control-status');
    const statusDetail = h(doc, 'span', 'fk-status-detail');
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
        const previous = cleanName(getCurrentValues().deviceName || app.runtime?.identity?.name || app.control()?.status?.deviceName || app.hostStatus?.()?.deviceName || '');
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

    /* ------------------------------------------------------------------ 错误 / 提示 */
    const errorBox = h(doc, 'div', 'fk-error');
    errorBox.setAttribute('data-fk', 'control-error');
    wrap.appendChild(errorBox);

    /* ================================================================== 卡片：连接与配对 */
    const btnDisconnect = makeButton(doc, {
        label: t('control.disconnect', '断开'),
        icon: 'unlink',
        fk: 'disconnect-btn',
        ghost: true,
        danger: true,
        small: true,
        onClick: () => app.disconnect(),
    });
    btnDisconnect.style.display = 'none';
    const connCard = createCard(doc, {
        title: t('control.connectTitle', '搜索与配对'),
        actions: [btnDisconnect],
    });

    const btnScan = makeButton(doc, {
        label: t('control.scan', '搜索设备'),
        icon: 'search',
        fk: 'scan-btn',
        primary: true,
        onClick: () => app.scan(),
    });
    const peerSearch = h(doc, 'input', 'fk-input fk-grow');
    peerSearch.type = 'search';
    peerSearch.placeholder = t('control.searchDevices', '按设备名搜索…');
    peerSearch.setAttribute('data-fk', 'peer-search');
    peerSearch.addEventListener('input', () => {
        peerFilter = String(peerSearch.value || '').trim().toLowerCase();
        peersSig = '';
        paintPeers();
    });
    const searchRow = h(doc, 'div', 'fk-row is-nowrap');
    searchRow.append(peerSearch, btnScan);
    connCard.body.appendChild(searchRow);

    const peerList = h(doc, 'div', 'fk-list is-scroll');
    peerList.setAttribute('data-fk', 'peer-list');
    connCard.body.appendChild(peerList);

    const connectBox = h(doc, 'div', 'fk-stack');
    connectBox.setAttribute('data-fk', 'connect-box');
    const selectedLabel = h(doc, 'div', 'fk-hint', t('control.noSelected', '还没有选中设备'));
    selectedLabel.setAttribute('data-fk', 'selected-label');
    const codeRow = h(doc, 'div', 'fk-row is-nowrap');
    const codeInput = h(doc, 'input', 'fk-input fk-grow');
    codeInput.type = 'text';
    codeInput.maxLength = 2048;
    codeInput.placeholder = t('control.codePlaceholder', '6 位配对码，或粘贴二维码链接');
    codeInput.setAttribute('data-fk', 'code-input');
    codeInput.setAttribute('aria-label', t('control.codePlaceholder', '6 位配对码，或粘贴二维码链接'));
    const btnConnect = makeButton(doc, {
        label: t('control.connect', '连接'),
        icon: 'link',
        fk: 'connect-btn',
        onClick: () => handleConnectClick(),
    });
    codeRow.append(codeInput, btnConnect);
    connectBox.appendChild(selectedLabel);
    connectBox.appendChild(codeRow);

    const qrRow = h(doc, 'div', 'fk-row');
    const btnPickQr = makeButton(doc, {
        label: t('control.pickQr', '选择二维码图片'),
        icon: 'qr',
        fk: 'pick-qr',
        ghost: true,
        small: true,
        title: t('control.qrHint', ''),
        onClick: () => app.pickQrImage(),
    });
    const btnPasteQr = makeButton(doc, {
        label: t('control.pasteQr', '粘贴图片'),
        icon: 'paste',
        fk: 'paste-qr',
        ghost: true,
        small: true,
        onClick: () => app.pasteQrImage(),
    });
    qrRow.append(btnPickQr, btnPasteQr);
    connectBox.appendChild(qrRow);
    connCard.body.appendChild(connectBox);

    const openSelected = () => {
        const status = app.control()?.status;
        const peers = Array.isArray(status?.peers) ? status.peers : [];
        return peers.find(peer => peer.id === status?.selectedPeerId) || null;
    };
    const handleConnectClick = async () => {
        localActionError = null;
        const status = app.control()?.status;
        const raw = String(codeInput.value || '').trim();
        const peers = Array.isArray(status?.peers) ? status.peers : [];
        const selected = openSelected() || (peers.length === 1 ? peers[0] : null);
        try {
            if (raw) {
                if (/^\d{6}$/.test(raw)) {
                    if (!selected) {
                        app.reportError?.('no-peer', t('control.selectFirst', '请先在列表里选中一台设备'));
                        return;
                    }
                    app.setControlError?.('no-peer', '');
                    const result = await app.connect({ peerId: selected.id, code: raw });
                    if (result?.ok) codeInput.value = '';
                    return;
                }
                if (/^(https?:|folialite:)/i.test(raw) || raw.includes('#') || /(?:^|[?&])h=/.test(raw) || /(?:^|[?&])c=/.test(raw)) {
                    const result = await app.connectLink(raw);
                    if (result?.ok) codeInput.value = '';
                    return;
                }
                app.reportError?.('code-format', t('control.codeFormat', '输入 6 位配对码、二维码链接，或选择二维码图片'));
                return;
            }
            if (!selected) {
                app.reportError?.('no-peer', t('control.selectFirst', '请先在列表里选中一台设备'));
                return;
            }
            const result = await app.connect({ peerId: selected.id });
            if (result?.ok) codeInput.value = '';
        } catch (error) {
            app.reportError?.('connect-failed', String(error?.message || error));
        }
    };
    codeInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            handleConnectClick();
        }
    });

    /* ================================================================== 卡片：接受内容 */
    const acceptCard = createCard(doc, { title: t('control.acceptTitle', '接受被控端内容') });
    const acceptToggles = {
        acceptLyrics: createToggle(doc, {
            checked: true,
            label: t('control.acceptLyrics', '接受歌词'),
            fk: 'accept-lyrics',
            onChange: (next) => applySetting({ acceptLyrics: next }),
        }),
        acceptTheme: createToggle(doc, {
            checked: true,
            label: t('control.acceptTheme', '接受主题'),
            fk: 'accept-theme',
            onChange: (next) => applySetting({ acceptTheme: next }),
        }),
        acceptStyle: createToggle(doc, {
            checked: false,
            label: t('control.acceptStyle', '同步两端样式'),
            fk: 'accept-style',
            onChange: (next) => applySetting({ acceptStyle: next }),
        }),
    };
    acceptToggles.acceptLyrics.row.title = t('control.acceptLyricsHint', '');
    acceptToggles.acceptTheme.row.title = t('control.acceptThemeHint', '');
    acceptToggles.acceptStyle.row.title = t('control.acceptStyleHint', '开：两端样式保持一致，本机修改会回写被控端；关：本机样式独立');
    acceptCard.body.append(acceptToggles.acceptLyrics.row, acceptToggles.acceptTheme.row, acceptToggles.acceptStyle.row);

    /* ---------------------------------------------------------- 舞台歌词状态（不自绘歌词） */
    const stageRow = h(doc, 'div', 'fk-stage');
    stageRow.setAttribute('data-fk', 'stage-status');
    stageRow.style.display = 'none';
    const stageDot = h(doc, 'span', 'fk-dot');
    const stageMain = h(doc, 'div', 'fk-stage-main');
    const stageText = h(doc, 'span', 'fk-stage-text');
    stageText.setAttribute('data-fk', 'lyrics-status');
    const stageMeta = h(doc, 'span', 'fk-stage-meta');
    stageMeta.setAttribute('data-fk', 'stage-meta');
    stageMain.append(stageText, stageMeta);
    const btnRetryMatch = makeButton(doc, {
        label: t('remote.rematch', '重新匹配'),
        icon: 'refresh',
        fk: 'retry-match',
        ghost: true,
        small: true,
        onClick: () => app.localMatchNow(),
    });
    btnRetryMatch.style.display = 'none';
    stageRow.append(stageDot, stageMain, btnRetryMatch);

    /* ================================================================== 卡片：权限状态（只读 chip） */
    const permCard = createCard(doc, { title: t('control.hostPermTitle', '被控端权限状态') });
    const permCount = h(doc, 'span', 'fk-card-meta', '');
    permCount.setAttribute('data-fk', 'remote-perm-count');
    permCard.head.appendChild(permCount);
    const permChipsBox = h(doc, 'div', 'fk-chips');
    permChipsBox.setAttribute('role', 'group');
    permChipsBox.setAttribute('aria-label', t('control.hostPermTitle', '被控端权限状态'));
    permChipsBox.setAttribute('data-fk', 'remote-perm-chips');
    const permChips = new Map();
    for (const item of PERM_ROWS) {
        const chip = h(doc, 'span', 'fk-chip is-readonly is-off');
        chip.setAttribute('data-fk', 'remote-perm-' + item.key);
        chip.append(icon(doc, 'check', 11), h(doc, 'span', '', t(item.chipKey, item.fallback)));
        permChips.set(item.key, chip);
        permChipsBox.appendChild(chip);
    }
    permCard.body.appendChild(permChipsBox);
    permCard.body.appendChild(h(doc, 'div', 'fk-hint', t('control.hostPermHint', '关闭的权限不能操作，仍可查看；服务端同样拒绝。')));

    /* ================================================================== 卡片：被控端样式 */
    const styleCard = createCard(doc, { title: t('control.hostStyleTitle', '被控端样式') });
    const styleGrid = h(doc, 'div', 'fk-style-grid');
    const styleField = (labelText, select) => {
        const row = h(doc, 'div', 'fk-style-row');
        row.append(h(doc, 'span', 'fk-style-label', labelText), select.root);
        return row;
    };
    const modeSelect = createDropdown(doc, { fk: 'host-style-mode', options: [], value: '', onChange: (value) => handleHostStyle('setStyle', 'mode', value) });
    modeSelect.trigger.setAttribute('aria-label', t('style.mode', '歌词模式'));
    const bgSelect = createDropdown(doc, { fk: 'host-style-background', options: [], value: '', onChange: (value) => handleHostStyle('setBackground', 'background', value) });
    bgSelect.trigger.setAttribute('aria-label', t('style.background', '背景'));
    const intensitySelect = createDropdown(doc, {
        fk: 'host-style-intensity',
        options: INTENSITY_OPTIONS.map(option => ({ value: option.value, label: t('style.intensity.' + option.value, option.fallback) })),
        value: 'normal',
        onChange: (value) => handleHostStyle('setIntensity', 'intensity', value),
    });
    intensitySelect.trigger.setAttribute('aria-label', t('style.intensity', '动画强度'));
    styleGrid.append(
        styleField(t('style.mode', '歌词模式'), modeSelect),
        styleField(t('style.background', '背景'), bgSelect),
        styleField(t('style.intensity', '动画强度'), intensitySelect),
    );
    const styleHint = h(doc, 'div', 'fk-hint');
    styleHint.style.display = 'none';
    const styleButtons = h(doc, 'div', 'fk-row');
    const btnApplyLocalStyle = makeButton(doc, {
        label: t('control.applyLocalStyle', '应用本机样式到被控端'),
        fk: 'apply-local-style',
        small: true,
        onClick: () => app.applyLocalStyleToHost(),
    });
    const btnResetHostStyle = makeButton(doc, {
        label: t('control.resetHostStyle', '恢复被控端默认样式'),
        icon: 'refresh',
        fk: 'reset-host-style',
        small: true,
        ghost: true,
        onClick: () => app.resetHostStyle(),
    });
    styleButtons.append(btnApplyLocalStyle, btnResetHostStyle);
    styleCard.body.append(styleGrid, styleHint, styleButtons);

    const handleHostStyle = async (cmd, kind, value) => {
        if (!value) return;
        pendingStyle[kind] = { value, until: Date.now() + 1600 };
        const result = await app.hostStyle(cmd, value);
        if (result && result.ok === false) pendingStyle[kind] = null;
    };

    /* ================================================================== 卡片：主题与回写 */
    const themeCard = createCard(doc, { title: t('control.hostThemeTitle', '被控端主题与回写') });
    const themeRow = h(doc, 'div', 'fk-theme-row');
    const themeName = h(doc, 'span', 'fk-theme-name', t('control.themeNone', '被控端没有主题'));
    themeName.setAttribute('data-fk', 'remote-theme-name');
    const swatches = h(doc, 'span', 'fk-swatches');
    themeRow.append(themeName, swatches);
    const themeHint = h(doc, 'div', 'fk-hint');
    themeHint.style.display = 'none';
    const themeButtons = h(doc, 'div', 'fk-row');
    const btnPushTheme = makeButton(doc, {
        label: t('control.pushTheme', '用本机主题覆盖被控端'),
        fk: 'push-theme-btn',
        small: true,
        onClick: () => app.pushLocalTheme(),
    });
    btnPushTheme.style.display = 'none';
    const btnPushLyrics = makeButton(doc, {
        label: t('control.pushLyrics', '把本机歌词同步到被控端'),
        icon: 'link',
        fk: 'push-lyrics-btn',
        small: true,
        onClick: () => app.pushLocalLyrics(),
    });
    btnPushLyrics.style.display = 'none';
    themeButtons.append(btnPushTheme, btnPushLyrics);
    const lyricsHint = h(doc, 'div', 'fk-hint');
    lyricsHint.style.display = 'none';
    themeCard.body.append(themeRow, themeHint, themeButtons, lyricsHint);

    /* ================================================================== 卡片：被控端音量 */
    const volumeCard = createCard(doc, { title: t('control.hostVolumeTitle', '被控端音量') });
    const volumeRow = h(doc, 'div', 'fk-volume-row');
    const btnMute = makeButton(doc, {
        icon: 'mute',
        iconOnly: true,
        ghost: true,
        fk: 'remote-mute',
        ariaLabel: t('control.mute', '静音'),
        title: t('control.mute', '静音'),
    });
    const volumeRange = h(doc, 'input', '');
    volumeRange.type = 'range';
    volumeRange.min = '0';
    volumeRange.max = '100';
    volumeRange.step = '1';
    volumeRange.value = '0';
    volumeRange.setAttribute('data-fk', 'remote-volume');
    volumeRange.setAttribute('aria-label', t('control.volume', '被控端音量'));
    volumeRange.addEventListener('input', () => {
        volumeEditing = true;
        volumeValue.textContent = String(Math.round(Number(volumeRange.value) || 0));
    });
    volumeRange.addEventListener('change', () => {
        volumeEditing = false;
        const value = Math.min(100, Math.max(0, Number(volumeRange.value) || 0)) / 100;
        app.controlCmd('volume', value);
    });
    const volumeValue = h(doc, 'span', 'fk-volume-value', '0');
    volumeRow.append(btnMute, volumeRange, volumeValue);
    volumeCard.body.appendChild(volumeRow);

    /* ================================================================== 播放器区（仅右下角页签） */
    let cover = null;
    let trackTitle = null;
    let trackArtist = null;
    let progressTrack = null;
    let progressFill = null;
    let timeNow = null;
    let timeTotal = null;
    let btnPrev = null;
    let btnToggle = null;
    let btnNext = null;
    let btnLoop = null;
    let btnLike = null;
    let btnShuffle = null;
    let queueCount = null;
    let queueList = null;
    let remoteCard = null;
    let queueCard = null;

    if (isPlayer) {
        remoteCard = createCard(doc, { title: t('remote.title', '被控端正在播放') });
        const trackRow = h(doc, 'div', 'fk-track');
        cover = h(doc, 'img', 'fk-cover');
        cover.alt = '';
        cover.referrerPolicy = 'no-referrer';
        const trackWords = h(doc, 'div', 'fk-track-words');
        trackTitle = h(doc, 'div', 'fk-track-title', t('remote.noTrack', '被控端没有在播放'));
        trackTitle.setAttribute('data-fk', 'remote-title');
        trackArtist = h(doc, 'div', 'fk-track-meta');
        trackArtist.setAttribute('data-fk', 'remote-artist');
        trackWords.append(trackTitle, trackArtist);
        trackRow.append(cover, trackWords);
        remoteCard.body.append(trackRow, stageRow);

        const progressWrap = h(doc, 'div', '');
        progressTrack = h(doc, 'div', 'fk-progress');
        progressTrack.setAttribute('data-fk', 'remote-progress');
        progressTrack.setAttribute('role', 'slider');
        progressTrack.setAttribute('aria-label', t('remote.progress', '被控端进度'));
        progressFill = h(doc, 'div', 'fk-progress-fill');
        progressTrack.appendChild(progressFill);
        progressTrack.addEventListener('click', (event) => {
            const state = currentState();
            if (!state || !can('allowTransport') || !cap('seek')) return;
            const duration = Number(state.duration) || 0;
            if (!(duration > 0)) return;
            const rect = progressTrack.getBoundingClientRect ? progressTrack.getBoundingClientRect() : null;
            if (!rect || !(rect.width > 0)) return;
            const ratio = Math.min(1, Math.max(0, (Number(event.clientX) - rect.left) / rect.width));
            app.controlCmd('seek', ratio * duration);
        });
        const timeRow = h(doc, 'div', 'fk-time');
        timeNow = h(doc, 'span', '', '00:00');
        timeTotal = h(doc, 'span', '', '00:00');
        timeRow.append(timeNow, timeTotal);
        progressWrap.append(progressTrack, timeRow);
        remoteCard.body.appendChild(progressWrap);

        const transport = h(doc, 'div', 'fk-transport');
        btnPrev = makeButton(doc, {
            icon: 'prev', iconOnly: true, ghost: true, fk: 'remote-prev',
            ariaLabel: t('remote.prev', '上一首'), title: t('remote.prev', '上一首'),
        });
        btnToggle = makeButton(doc, {
            icon: 'play', iconOnly: true, primary: true, className: 'fk-play', fk: 'remote-toggle',
            ariaLabel: t('remote.play', '播放'), title: t('remote.play', '播放'),
        });
        btnNext = makeButton(doc, {
            icon: 'next', iconOnly: true, ghost: true, fk: 'remote-next',
            ariaLabel: t('remote.next', '下一首'), title: t('remote.next', '下一首'),
        });
        const ctlGroup = h(doc, 'div', 'fk-ctl-group');
        btnLoop = makeButton(doc, {
            icon: 'repeat', iconOnly: true, ghost: true, fk: 'remote-loop',
            ariaLabel: t('remote.loop', '循环'), title: t('remote.loop', '循环'),
        });
        btnLike = makeButton(doc, {
            icon: 'heart', iconOnly: true, ghost: true, fk: 'remote-like',
            ariaLabel: t('remote.like', '喜欢'), title: t('remote.like', '喜欢'),
        });
        btnShuffle = makeButton(doc, {
            icon: 'shuffle', iconOnly: true, ghost: true, fk: 'remote-shuffle',
            ariaLabel: t('remote.shuffle', '打乱'), title: t('remote.shuffle', '打乱'),
        });
        ctlGroup.append(btnLoop, btnLike, btnShuffle);
        transport.append(btnPrev, btnToggle, btnNext, ctlGroup);
        remoteCard.body.appendChild(transport);

        queueCard = createCard(doc, { title: t('remote.queueTitle', '被控端队列') });
        queueCount = h(doc, 'span', 'fk-queue-count');
        queueCount.setAttribute('data-fk', 'queue-count');
        queueCard.head.appendChild(queueCount);
        queueList = h(doc, 'div', 'fk-queue-list');
        queueList.setAttribute('data-fk', 'queue-list');
        queueCard.body.appendChild(queueList);
    } else {
        // 设置区也给出紧凑的舞台状态与重新匹配入口。
        acceptCard.body.appendChild(stageRow);
    }

    /* ================================================================== 布局 */
    if (isPlayer) {
        wrap.append(head, errorBox, remoteCard.root, queueCard.root, acceptCard.root, styleCard.root, themeCard.root, volumeCard.root, connCard.root, permCard.root);
    } else {
        const layout = h(doc, 'div', 'fk-layout');
        const mainCol = h(doc, 'div', 'fk-col');
        const sideCol = h(doc, 'div', 'fk-col');
        mainCol.append(connCard.root, permCard.root);
        sideCol.append(acceptCard.root, styleCard.root, themeCard.root, volumeCard.root);
        layout.append(mainCol, sideCol);
        wrap.append(head, errorBox, layout);
    }

    /* ================================================================== 状态读取辅助 */
    const currentCtl = () => app.control() || { status: null, data: null };
    const currentState = () => {
        const ctl = currentCtl();
        return ctl.status && ctl.status.connected ? ctl.status.state : null;
    };
    const currentStatus = () => app.control()?.status || null;
    const can = (permKey) => {
        const status = currentStatus();
        if (!status || !status.connected) return false;
        const perms = lastPerms || status.state?.permissions;
        return perms ? perms[permKey] !== false : true;
    };
    const cap = (capKey) => {
        const status = currentStatus();
        const state = status && status.connected ? status.state : null;
        if (!status || !status.connected || !state) return false;
        const caps = state.capabilities;
        return caps ? caps[capKey] !== false : true;
    };
    const selectedPeerOf = (status) => {
        const peers = Array.isArray(status?.peers) ? status.peers : [];
        return peers.find(peer => peer.id === status?.selectedPeerId) || null;
    };
    const positionNow = (status) => {
        const state = status?.state;
        if (!state) return 0;
        const base = Number(state.position) || 0;
        const at = Number(status.stateAt) || 0;
        let position = base;
        if (state.playing && at > 0) position += Math.max(0, (Date.now() - at) / 1000);
        const duration = Number(state.duration) || 0;
        if (duration > 0) position = Math.min(duration, position);
        return Math.max(0, position);
    };

    /* ================================================================== 传输控制（单击即发 + 乐观回显） */
    // pointerdown 立即发命令，避免「首次点击只让面板聚焦 / 图标重绘」被吞；click 仅作键盘与程序点击兜底。
    const bindInstantPress = (button, handler) => {
        if (!button) return;
        let lastPointerAt = 0;
        const run = (event) => {
            if (button.disabled) return;
            try {
                handler(event);
            } catch {
                /* ignore */
            }
        };
        button.addEventListener('pointerdown', (event) => {
            if (Number(event.button || 0) > 0) return;
            lastPointerAt = Date.now();
            if (event.cancelable) event.preventDefault();
            run(event);
        });
        button.addEventListener('click', (event) => {
            if (Date.now() - lastPointerAt < 800) {
                event.preventDefault();
                return;
            }
            run(event);
        });
    };

    const pulse = (button) => {
        if (!button) return;
        button.classList.add('is-pressed');
        const timer = setTimeout(() => {
            transportTimers.delete(timer);
            button.classList.remove('is-pressed');
        }, 180);
        transportTimers.add(timer);
    };

    const clearPendingTransport = (key) => {
        if (key) pendingTransport[key] = null;
        if (pendingTransport.playing === null && pendingTransport.liked === null && pendingTransport.loop === null && pendingTransport.muted === null) pendingTransport.until = 0;
    };

    const armTransportTimeout = (key, expected, label) => {
        const timer = setTimeout(() => {
            transportTimers.delete(timer);
            if (disposed || pendingTransport[key] !== expected) return;
            clearPendingTransport(key);
            paintNow?.();
            app.toast(t('common.actionFailed', '{{action}}失败：{{error}}', { action: label, error: t('control.connectionError', '连接异常') }), 'error');
        }, 4800);
        transportTimers.add(timer);
    };

    const setTransportPending = (key, value, label) => {
        pendingTransport[key] = value;
        pendingTransport.until = Date.now() + 5200;
        armTransportTimeout(key, value, label);
        paintNow?.();
    };

    const sendTransport = async (cmd, value, key, expected, label) => {
        let result;
        try {
            result = await app.controlCmd(cmd, value);
        } catch (error) {
            result = { ok: false, error: 'network', message: String(error?.message || error) };
        }
        if (result && result.ok !== false) return result;
        if (key && pendingTransport[key] === expected) clearPendingTransport(key);
        if (!app.controlError?.()) {
            localActionError = {
                code: 'control-failed',
                fallback: t('common.actionFailed', '{{action}}失败：{{error}}', {
                    action: label || t('remote.title', '被控端正在播放'),
                    error: result?.message || t('control.connectionError', '连接异常'),
                }),
            };
        }
        paintNow?.();
        return result;
    };

    const togglePlayback = () => {
        const state = currentState();
        if (!state || btnToggle?.disabled) return;
        const effective = pendingTransport.playing !== null ? pendingTransport.playing : Boolean(state.playing);
        const next = !effective;
        const label = next ? t('remote.play', '播放') : t('remote.pause', '暂停');
        setTransportPending('playing', next, label);
        void sendTransport('toggle', undefined, 'playing', next, label);
    };

    const toggleLike = () => {
        const state = currentState();
        if (!state || btnLike?.disabled) return;
        const effective = pendingTransport.liked !== null ? pendingTransport.liked : Boolean(state.liked);
        const next = !effective;
        const label = t('remote.like', '喜欢');
        setTransportPending('liked', next, label);
        void sendTransport('like', undefined, 'liked', next, label);
    };

    const cycleLoop = () => {
        const state = currentState();
        if (!state || btnLoop?.disabled) return;
        const effective = pendingTransport.loop !== null
            ? pendingTransport.loop
            : (LOOP_ORDER.includes(state.loop) ? state.loop : 'off');
        const next = LOOP_ORDER[(LOOP_ORDER.indexOf(effective) + 1) % LOOP_ORDER.length];
        const label = t('remote.loop', '循环');
        setTransportPending('loop', next, label);
        void sendTransport('loop', next, 'loop', next, label);
    };

    const toggleMute = () => {
        const state = currentState();
        if (!state || btnMute?.disabled) return;
        const effective = pendingTransport.muted !== null ? pendingTransport.muted : Boolean(state.muted);
        const next = !effective;
        const label = next ? t('control.mute', '静音') : t('control.unmute', '取消静音');
        setTransportPending('muted', next, label);
        void sendTransport('mute', next, 'muted', next, label);
    };

    const stepTrack = (direction) => {
        const button = direction === 'prev' ? btnPrev : btnNext;
        if (!button || button.disabled) return;
        pulse(button);
        const label = direction === 'prev' ? t('remote.prev', '上一首') : t('remote.next', '下一首');
        void sendTransport(direction, undefined, null, null, label);
    };

    const shuffleQueue = () => {
        if (!btnShuffle || btnShuffle.disabled) return;
        pulse(btnShuffle);
        void sendTransport('shuffle', undefined, null, null, t('remote.shuffle', '打乱'));
    };

    bindInstantPress(btnMute, toggleMute);
    if (isPlayer) {
        bindInstantPress(btnPrev, () => stepTrack('prev'));
        bindInstantPress(btnToggle, togglePlayback);
        bindInstantPress(btnNext, () => stepTrack('next'));
        bindInstantPress(btnLoop, cycleLoop);
        bindInstantPress(btnLike, toggleLike);
        bindInstantPress(btnShuffle, shuffleQueue);
    }

    /* ================================================================== 列表更新 */
    const paintPeers = () => {
        const status = currentStatus();
        const peers = Array.isArray(status?.peers) ? status.peers : [];
        const selectedId = status?.selectedPeerId || '';
        const filtered = peers.filter((peer) => {
            if (!peerFilter) return true;
            const haystack = [peer.name, peer.platform, peer.host, peer.id].join(' ').toLowerCase();
            return haystack.includes(peerFilter);
        });
        const sig = JSON.stringify([filtered.map(peer => [peer.id, peer.name, peer.platform, peer.host, peer.port, peer.paired, peer.pairWindowOpen, peer.allowPair]), selectedId, peerFilter, Boolean(status?.scanning)]);
        if (sig === peersSig) return;
        peersSig = sig;
        peerList.textContent = '';
        if (filtered.length === 0) {
            const scanning = Boolean(status?.scanning);
            peerList.appendChild(h(doc, 'div', 'fk-empty', scanning
                ? t('control.scanning', '正在搜索局域网设备…')
                : (peers.length > 0 && peerFilter ? t('control.noMatch', '没有匹配的设备名') : t('control.noDevices', '没有发现设备，确认同一 Wi-Fi'))));
            return;
        }
        filtered.forEach((peer) => {
            const row = h(doc, 'button', 'fk-list-row' + (peer.id === selectedId ? ' is-selected' : ''));
            row.type = 'button';
            row.setAttribute('data-fk', 'peer-row');
            row.setAttribute('data-peer-id', peer.id);
            const left = h(doc, 'span', 'fk-list-main');
            left.append(
                h(doc, 'span', 'fk-list-title', peer.name || peer.host || peer.id),
                h(doc, 'span', 'fk-list-sub', [platformLabel(peer.platform), peer.host + ':' + peer.port].filter(Boolean).join(' · ')),
            );
            const right = h(doc, 'span', 'fk-list-side');
            if (peer.paired) right.appendChild(h(doc, 'span', 'is-ok', t('control.pairedTag', '已配对，点击直连')));
            else if (peer.allowPair === false) right.appendChild(h(doc, 'span', '', t('control.pairingClosedTag', '配对已关闭')));
            else if (peer.pairWindowOpen === false) right.appendChild(h(doc, 'span', 'is-warn', t('control.pairWindowClosedTag', '需打开被控端面板')));
            else right.appendChild(h(doc, 'span', '', t('control.pairTag', '点击选择')));
            row.append(left, right);
            row.addEventListener('click', async () => {
                app.clearControlError?.();
                if (peer.id !== (currentStatus()?.selectedPeerId || '')) await app.selectPeer(peer.id);
                if (peer.paired) await app.connect({ peerId: peer.id });
                else {
                    try {
                        codeInput.focus?.();
                    } catch {
                        /* ignore */
                    }
                }
            });
            peerList.appendChild(row);
        });
    };

    const paintQueue = (status) => {
        if (!isPlayer) return;
        const ctl = app.control() || {};
        const data = ctl.data || {};
        const queue = status?.connected ? data.queue : null;
        const state = status?.connected ? status.state : null;
        const items = Array.isArray(queue?.items) ? queue.items : [];
        queueCount.textContent = state ? t('remote.queueCount', '{{n}} 首', { n: items.length || Number(state.queue?.length) || 0 }) : '';
        const currentIndex = Number(queue?.index ?? state?.queue?.index ?? -1);
        const sig = JSON.stringify([queue?.rev, currentIndex, items.length, items.slice(0, 400).map(item => [item.index, item.title, item.artist]), can('allowQueue'), cap('queuePlayIndex')]);
        if (sig === queueSig) return;
        queueSig = sig;
        queueList.textContent = '';
        if (!state || items.length === 0) {
            queueList.appendChild(h(doc, 'div', 'fk-empty', state ? t('remote.queueEmpty', '被控端队列是空的') : t('remote.queueNotConnected', '连接被控端后显示被控端队列')));
            return;
        }
        const playable = Boolean(can('allowQueue') && cap('queuePlayIndex'));
        items.forEach((item) => {
            const isCurrent = Number(item.index) === currentIndex;
            const row = h(doc, 'button', 'fk-queue-row' + (isCurrent ? ' is-current' : '') + (playable ? '' : ' is-disabled'));
            row.type = 'button';
            row.setAttribute('data-fk', 'queue-row');
            row.setAttribute('data-index', String(item.index));
            row.append(
                h(doc, 'span', 'fk-queue-index', String(Number(item.index) + 1)),
                h(doc, 'span', 'fk-queue-title', (item.title || '—') + (item.artist ? ' — ' + item.artist : '')),
            );
            if (isCurrent) row.appendChild(h(doc, 'span', 'fk-queue-tag', t('remote.playingTag', '播放中')));
            row.addEventListener('click', () => {
                if (playable) app.controlCmd('playIndex', Number(item.index));
            });
            queueList.appendChild(row);
        });
    };

    /* ---------------------------------------------------------- 舞台歌词状态 */
    const paintStage = (status, values) => {
        const connected = Boolean(status?.connected);
        const display = app.lyricsDisplay?.() || {};
        const acceptLyrics = values.acceptLyrics !== false;
        if (!connected) {
            stageRow.style.display = 'none';
            return;
        }
        stageRow.style.display = 'flex';
        stageRow.classList.remove('is-warn', 'is-error');
        let primary = '';
        let meta = '';
        let tone = '';
        let stateName = 'sent';
        const stage = status?.stage || null;
        const sourceText = (source) => {
            if (source === 'local') return t('stage.sourceLocal', '本机匹配');
            if (source === 'host') return t('stage.sourceHost', '被控端');
            return t('stage.sourceNone', '无歌词');
        };
        if (stage) {
            if (stage.available === false) {
                primary = t('stage.unavailable', '舞台未开启');
                tone = 'warn';
                stateName = 'unavailable';
            } else if (stage.active) {
                const lineCount = Number(stage.lyricLines) || 0;
                if (lineCount > 0) {
                    primary = t('stage.sent', '歌词已送到舞台');
                    meta = [sourceText(stage.lyricsSource), t('stage.lines', '{{n}} 行', { n: lineCount })].filter(Boolean).join(' · ');
                    stateName = 'sent';
                } else {
                    primary = t('stage.sentNoLyrics', '曲目已送到舞台（暂无歌词）');
                    tone = 'warn';
                    stateName = 'sent-no-lyrics';
                }
            } else if (stage.lastError) {
                primary = t('stage.error', '舞台投送失败');
                tone = 'error';
                stateName = 'error';
            } else {
                primary = t('stage.unavailable', '舞台未开启');
                tone = 'warn';
                stateName = 'unavailable';
            }
        } else if (display.mode === 'remote') {
            primary = t('remote.lyricsFromHost', '被控端歌词');
            stateName = 'fallback';
        } else if (display.mode === 'match') {
            primary = t('remote.lyricsFromLocal', '本机匹配');
            stateName = 'fallback';
        } else if (display.mode === 'loading') {
            primary = t('remote.lyricsLoading', '正在本机联网匹配歌词…');
            tone = 'warn';
            stateName = 'loading';
        } else if (display.mode === 'waiting') {
            primary = t('remote.lyricsWaiting', '被控端暂无歌词，{{s}} 秒后本机匹配…', { s: display.waitSeconds ?? 6 });
            tone = 'warn';
            stateName = 'waiting';
        } else {
            primary = t('remote.lyricsNotFound', '没有找到歌词');
            tone = 'warn';
            stateName = 'none';
        }
        stageRow.classList.toggle('is-warn', tone === 'warn');
        stageRow.classList.toggle('is-error', tone === 'error');
        stageRow.setAttribute('data-state', stateName);
        stageDot.className = 'fk-dot ' + (tone === 'error' ? 'is-off' : tone === 'warn' ? 'is-warn' : 'is-ok');
        if (stageText.textContent !== primary) stageText.textContent = primary;
        if (stageMeta.textContent !== meta) stageMeta.textContent = meta;
        stageMeta.style.display = meta ? '' : 'none';
        const waitLike = display.mode === 'waiting' || display.mode === 'none';
        const retryVisible = connected && (acceptLyrics === false || waitLike || (stage && stage.lastError && !stage.active));
        btnRetryMatch.style.display = retryVisible ? '' : 'none';
        setDisabled(btnRetryMatch, display.mode === 'loading');
        stageSig = stateName;
    };

    /* ================================================================== 绘制 */
    const paint = () => {
        if (disposed) return;
        syncColorScheme(root);
        const ctl = app.control() || { status: null, data: null };
        const status = ctl.status || null;
        lastStatus = status;
        lastState = status && status.connected ? status.state : null;
        lastCaps = lastState?.capabilities || null;
        lastPerms = lastState?.permissions || null;
        // 乐观传输值：收到新 state 对齐；断开或超过等待窗口则回滚。
        const pendingNow = Date.now();
        if (!lastState || (pendingTransport.until && pendingNow > pendingTransport.until)) {
            pendingTransport.playing = null;
            pendingTransport.liked = null;
            pendingTransport.loop = null;
            pendingTransport.muted = null;
            pendingTransport.until = 0;
        } else {
            if (pendingTransport.playing !== null && Boolean(lastState.playing) === pendingTransport.playing) pendingTransport.playing = null;
            if (pendingTransport.liked !== null && Boolean(lastState.liked) === pendingTransport.liked) pendingTransport.liked = null;
            if (pendingTransport.loop !== null && String(lastState.loop || 'off') === pendingTransport.loop) pendingTransport.loop = null;
            if (pendingTransport.muted !== null && Boolean(lastState.muted) === pendingTransport.muted) pendingTransport.muted = null;
            if (pendingTransport.playing === null && pendingTransport.liked === null && pendingTransport.loop === null && pendingTransport.muted === null) pendingTransport.until = 0;
        }
        const values = app.getSettings() || {};
        const connected = Boolean(status?.connected);
        const role = app.role();

        // 头部
        roleSeg.setValue(role === 'control' ? 'control' : 'host');
        const deviceName = cleanName(values.deviceName || app.runtime?.identity?.name || status?.deviceName || app.hostStatus?.()?.deviceName || '');
        if (doc.activeElement !== nameInput && deviceName && nameInput.value !== deviceName) nameInput.value = deviceName;

        // 状态行
        const host = status?.host;
        const scanning = Boolean(status?.scanning);
        let statusLine = t('control.disconnected', '未连接');
        let detailLine = '';
        if (connected && host) {
            statusLine = t('control.connected', '已连接：{{name}}', { name: host.name || host.host });
            detailLine = (host.host || '') + ':' + (host.port || '') + (host.platform ? ' · ' + platformLabel(host.platform) : '');
        } else if (scanning) {
            statusLine = t('control.scanning', '正在搜索局域网设备…');
            detailLine = status?.scanKind === 'http' ? t('control.scanHttp', 'HTTP 扫描兜底') : t('control.scanUdp', 'UDP 广播探测');
        } else if (status?.connecting) {
            statusLine = t('control.connecting', '正在连接…');
        } else if (status?.needsPair) {
            statusLine = t('control.needsPair', '需要配对');
            detailLine = host ? (host.name || host.host) + ' · ' + host.host + ':' + host.port : '';
        } else if (status?.error) {
            statusLine = t('control.connectionError', '连接异常');
            detailLine = app.errorText?.(status.error, '') || '';
        } else {
            statusLine = t('control.disconnected', '未连接');
            detailLine = status?.scannedAt ? t('control.lastScan', '上次搜索：{{n}} 台设备', { n: (status.peers || []).length }) : '';
        }
        if (statusText.textContent !== statusLine) statusText.textContent = statusLine;
        if (statusDetail.textContent !== detailLine) statusDetail.textContent = detailLine;
        statusDot.className = 'fk-dot ' + (connected ? 'is-ok' : (scanning || status?.connecting ? 'is-warn' : 'is-off'));

        // 错误提示
        const ctlError = localActionError || app.controlError?.() || null;
        let errorMessage = '';
        let errorTone = 'error';
        if (ctlError) {
            errorMessage = app.errorText?.(ctlError.code, ctlError.fallback || '') || ctlError.fallback || ctlError.code || '';
        } else if (status?.error && status.error !== 'needs-pair') {
            errorMessage = app.errorText?.(status.error, '') || status.error;
        } else if (status?.needsPair) {
            errorMessage = t('control.needsPairHint', '输入配对码，或选择二维码图片');
            errorTone = 'info';
        }
        errorBox.className = 'fk-error' + (errorTone === 'info' ? ' is-info' : '');
        if (errorMessage) {
            errorBox.style.display = 'block';
            if (errorBox.textContent !== errorMessage) errorBox.textContent = errorMessage;
        } else {
            errorBox.style.display = 'none';
        }

        // 搜索/断开按钮
        setDisabled(btnScan, scanning || Boolean(status?.connecting));
        setButtonLabel(btnScan, scanning ? t('control.scanningShort', '搜索中…') : t('control.scan', '搜索设备'));
        btnDisconnect.style.display = status?.host ? '' : 'none';

        // 选中设备说明
        const selected = selectedPeerOf(status);
        if (connected && host) {
            selectedLabel.textContent = t('control.currentHost', '当前连接：{{name}}（{{host}}:{{port}}）', { name: host.name || host.host, host: host.host, port: host.port });
        } else if (selected) {
            selectedLabel.textContent = t('control.selectedPeer', '已选中：{{name}}（{{host}}:{{port}}）{{paired}}', {
                name: selected.name || selected.host,
                host: selected.host,
                port: selected.port,
                paired: selected.paired ? t('control.selectedPaired', ' · 已配对，可直接连接') : '',
            });
        } else {
            selectedLabel.textContent = '';
        }
        selectedLabel.style.display = selectedLabel.textContent ? '' : 'none';
        peersSig = '';
        paintPeers();

        // 接受开关回显
        const setToggle = (toggle, value) => {
            if (toggle.isChecked() !== Boolean(value)) toggle.setChecked(Boolean(value));
        };
        setToggle(acceptToggles.acceptLyrics, values.acceptLyrics !== false);
        setToggle(acceptToggles.acceptTheme, values.acceptTheme !== false);
        setToggle(acceptToggles.acceptStyle, values.acceptStyle === true);

        // 被控端权限状态（只读 chip：允许=强调色+勾，关闭=灰）
        const perms = lastPerms;
        let allowedPerms = 0;
        for (const item of PERM_ROWS) {
            const chip = permChips.get(item.key);
            if (!chip) continue;
            const allowed = Boolean(perms && perms[item.key] !== false);
            if (allowed) allowedPerms += 1;
            if (!perms) {
                chip.className = 'fk-chip is-readonly is-off';
                chip.removeAttribute('data-allowed');
                chip.title = t('control.permUnknown', '—（连接后显示）');
            } else {
                chip.className = 'fk-chip is-readonly ' + (allowed ? 'is-on' : 'is-off');
                chip.setAttribute('data-allowed', allowed ? 'true' : 'false');
                chip.title = allowed ? t('control.permAllowed', '允许') : t('control.permDenied', '已关闭');
            }
        }
        permCount.textContent = perms ? allowedPerms + '/' + PERM_ROWS.length : '—';

        // 被控端样式
        const styles = connected ? lastState?.styles : null;
        const allowStyle = Boolean(perms && perms.allowStyle !== false);
        const styleWrite = Boolean(lastCaps && lastCaps.styleWrite !== false);
        const canStyle = connected && allowStyle && styleWrite;
        const modeOptions = Array.isArray(styles?.modes) ? styles.modes.map(item => ({ value: item.id, label: item.label || item.id })) : [];
        const bgOptions = Array.isArray(styles?.backgrounds) ? styles.backgrounds.map(item => ({ value: item.id, label: item.label || item.id })) : [];
        modeSelect.setOptions(modeOptions);
        bgSelect.setOptions(bgOptions);
        const syncPending = (kind) => {
            const pending = pendingStyle[kind];
            if (!pending) return;
            if (Date.now() > pending.until) {
                pendingStyle[kind] = null;
                return;
            }
            const current = styles ? styles[kind] : '';
            if (current === pending.value) pendingStyle[kind] = null;
        };
        syncPending('mode');
        syncPending('background');
        syncPending('intensity');
        if (styles) {
            if (!pendingStyle.mode) modeSelect.setValue(styles.mode || '');
            if (!pendingStyle.background) bgSelect.setValue(styles.background || '');
            if (!pendingStyle.intensity) intensitySelect.setValue(styles.intensity || 'normal');
        } else {
            if (!pendingStyle.mode) modeSelect.setValue('');
            if (!pendingStyle.background) bgSelect.setValue('');
            if (!pendingStyle.intensity) intensitySelect.setValue('normal');
        }
        modeSelect.setDisabled(!canStyle || modeOptions.length === 0);
        bgSelect.setDisabled(!canStyle || bgOptions.length === 0);
        intensitySelect.setDisabled(!canStyle);
        setDisabled(btnApplyLocalStyle, !canStyle);
        setDisabled(btnResetHostStyle, !canStyle);
        let styleHintText = '';
        if (!connected) styleHintText = t('control.hostStyleNotConnected', '连接后可修改被控端样式');
        else if (!allowStyle) styleHintText = t('control.hostStyleDenied', '被控端未开放样式修改，当前只读');
        else if (!styleWrite) styleHintText = t('control.hostStyleUnsupported', '被控端不支持样式写入。');
        if (styleHint.textContent !== styleHintText) styleHint.textContent = styleHintText;
        styleHint.style.display = styleHintText ? '' : 'none';

        // 被控端主题
        const theme = connected ? lastState?.theme : null;
        themeName.textContent = theme && (theme.name || theme.accentColor)
            ? (theme.name || t('control.themeUnnamed', '未命名主题'))
            : (connected ? t('control.themeNone', '被控端没有主题') : t('control.themeNotConnected', '连接后显示被控端主题'));
        const swatchSig = theme ? JSON.stringify([theme.accentColor, theme.primaryColor, theme.secondaryColor, theme.backgroundColor, theme.isDaylight]) : '';
        if (swatches.getAttribute('data-sig') !== swatchSig) {
            swatches.setAttribute('data-sig', swatchSig);
            swatches.textContent = '';
            if (theme) {
                [theme.accentColor, theme.primaryColor, theme.secondaryColor, theme.backgroundColor].forEach((color) => {
                    if (!color) return;
                    const dotNode = h(doc, 'span', 'fk-swatch');
                    dotNode.style.background = color;
                    swatches.appendChild(dotNode);
                });
            }
        }
        const allowTheme = Boolean(perms && perms.allowTheme !== false);
        const themeWrite = Boolean(lastCaps && lastCaps.themeWrite !== false);
        const canTheme = connected && allowTheme && themeWrite;
        const acceptTheme = values.acceptTheme !== false;
        let themeHintText = '';
        if (!connected) themeHintText = t('control.themeHintNotConnected', '连接后显示被控端主题');
        else if (acceptTheme && !themeWrite) themeHintText = t('control.themeHintUnsupported', '被控端不支持主题写入。');
        else if (acceptTheme) themeHintText = t('control.themeHintAcceptOn', '跟随被控端主题');
        else if (!allowTheme) themeHintText = t('control.themeHintDenied', '被控端未开放主题写入。');
        else if (!themeWrite) themeHintText = t('control.themeHintUnsupported', '被控端不支持主题写入。');
        else themeHintText = t('control.themeHintAcceptOff', '使用本机主题，可回写到被控端');
        if (themeHint.textContent !== themeHintText) themeHint.textContent = themeHintText;
        themeHint.style.display = themeHintText ? '' : 'none';
        const showPushTheme = connected && !acceptTheme && allowTheme && themeWrite;
        btnPushTheme.style.display = showPushTheme ? '' : 'none';
        setDisabled(btnPushTheme, !canTheme || !showPushTheme);

        // 歌词回写
        const allowLyrics = Boolean(perms && perms.allowLyrics !== false);
        const lyricsWrite = Boolean(lastCaps && lastCaps.lyricsWrite !== false);
        const acceptLyrics = values.acceptLyrics !== false;
        const pushDoc = connected && !acceptLyrics ? app.localLyricsForWriteback?.() : null;
        const showPushLyrics = connected && !acceptLyrics && allowLyrics && lyricsWrite;
        btnPushLyrics.style.display = showPushLyrics ? '' : 'none';
        setDisabled(btnPushLyrics, !showPushLyrics || !pushDoc);
        let lyricsHintText = '';
        if (showPushLyrics && !allowLyrics) lyricsHintText = t('control.lyricsHintDenied', '被控端未开放歌词写入');
        else if (showPushLyrics && !lyricsWrite) lyricsHintText = t('control.lyricsHintUnsupported', '被控端不支持歌词写入');
        else if (showPushLyrics && !pushDoc) lyricsHintText = t('control.lyricsHintNoLocal', '本机暂无可用歌词');
        if (lyricsHint.textContent !== lyricsHintText) lyricsHint.textContent = lyricsHintText;
        lyricsHint.style.display = lyricsHintText ? '' : 'none';

        // 音量
        const volume = connected ? lastState?.volume : 0;
        const muted = pendingTransport.muted !== null ? pendingTransport.muted : (connected ? Boolean(lastState?.muted) : false);
        const canVolume = connected && can('allowVolume') && cap('volume');
        setDisabled(btnMute, !canVolume);
        setDisabled(volumeRange, !canVolume);
        setButtonIcon(doc, btnMute, muted ? 'volume' : 'mute', { size: 14 });
        const muteLabel = muted ? t('control.unmute', '取消静音') : t('control.mute', '静音');
        btnMute.setAttribute('aria-label', muteLabel);
        btnMute.setAttribute('title', muteLabel);
        if (!volumeEditing && doc.activeElement !== volumeRange) {
            const pct = Math.round(Math.min(1, Math.max(0, Number(volume) || 0)) * 100);
            if (Number(volumeRange.value) !== pct) volumeRange.value = String(pct);
            if (volumeValue.textContent !== String(pct)) volumeValue.textContent = String(pct);
        }

        // 播放器区
        if (isPlayer) {
            const state = connected ? lastState : null;
            const track = state?.track || null;
            if (trackTitle.textContent !== (track ? (track.title || t('remote.untitled', '未知曲目')) : t('remote.noTrack', '被控端没有在播放'))) {
                trackTitle.textContent = track ? (track.title || t('remote.untitled', '未知曲目')) : t('remote.noTrack', '被控端没有在播放');
            }
            const metaParts = [];
            if (track?.artist) metaParts.push(track.artist);
            if (track?.album) metaParts.push(track.album);
            if (track?.source) metaParts.push(track.source);
            trackArtist.textContent = track ? metaParts.join(' · ') : (connected ? '' : t('remote.notConnected', '连接被控端后显示远程播放信息'));
            const coverUrl = track?.cover && /^https?:\/\//i.test(track.cover) ? track.cover : '';
            if (coverUrl) {
                if (cover.getAttribute('data-src') !== coverUrl) {
                    cover.setAttribute('data-src', coverUrl);
                    cover.src = coverUrl;
                }
                cover.style.display = 'block';
            } else {
                cover.style.display = 'none';
                cover.removeAttribute('data-src');
            }
            const duration = Number(state?.duration) || 0;
            const position = state ? positionNow(status) : 0;
            const pct = duration > 0 ? Math.min(100, Math.max(0, (position / duration) * 100)) : 0;
            progressFill.style.width = pct.toFixed(2) + '%';
            timeNow.textContent = fmtTime(position);
            timeTotal.textContent = fmtTime(duration);
            const canSeek = connected && can('allowTransport') && cap('seek') && duration > 0;
            setDisabled(progressTrack, !canSeek);
            progressTrack.style.cursor = canSeek ? 'pointer' : 'default';

            const playing = pendingTransport.playing !== null ? pendingTransport.playing : Boolean(state?.playing);
            const canTransport = connected && can('allowTransport') && cap('transport');
            setDisabled(btnPrev, !canTransport);
            setDisabled(btnToggle, !canTransport);
            setDisabled(btnNext, !canTransport);
            const playLabel = playing ? t('remote.pause', '暂停') : t('remote.play', '播放');
            setButtonIcon(doc, btnToggle, playing ? 'pause' : 'play', { filled: true, size: 15 });
            btnToggle.setAttribute('aria-label', playLabel);
            btnToggle.setAttribute('title', playLabel);
            btnPrev.setAttribute('aria-label', t('remote.prev', '上一首'));
            btnPrev.setAttribute('title', t('remote.prev', '上一首'));
            btnNext.setAttribute('aria-label', t('remote.next', '下一首'));
            btnNext.setAttribute('title', t('remote.next', '下一首'));
            const canLoop = connected && can('allowTransport') && cap('loop');
            setDisabled(btnLoop, !canLoop);
            const loopMode = pendingTransport.loop !== null
                ? pendingTransport.loop
                : (LOOP_ORDER.includes(state?.loop) ? state.loop : 'off');
            const loopLabel = t('remote.loop', '循环') + '：' + t('loop.' + loopMode, loopMode);
            btnLoop.setAttribute('aria-label', loopLabel);
            btnLoop.setAttribute('title', loopLabel);
            const canLike = connected && can('allowTransport') && cap('like') && Boolean(state?.canLike);
            setDisabled(btnLike, !canLike);
            const liked = pendingTransport.liked !== null ? pendingTransport.liked : Boolean(state?.liked);
            setButtonIcon(doc, btnLike, liked ? 'heart-filled' : 'heart', { filled: liked, size: 15 });
            const likeLabel = liked ? t('remote.liked', '已喜欢') : t('remote.like', '喜欢');
            btnLike.setAttribute('aria-label', likeLabel);
            btnLike.setAttribute('title', likeLabel);
            const canQueue = connected && can('allowQueue');
            setDisabled(btnShuffle, !(canQueue && cap('queueShuffle')));

            paintStage(status, values);
            paintQueue(status);
        } else {
            paintStage(status, values);
        }
    };

    /* ================================================================== 交互 */
    paintNow = paint;
    const offUpdate = app.onUpdate ? app.onUpdate(() => {
        localActionError = null;
        paint();
    }) : null;
    const stopTimer = every(ctx, 450, () => {
        if (disposed) return;
        if (localActionError) localActionError = null;
        paint();
    });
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
        transportTimers.forEach(timer => clearTimeout(timer));
        transportTimers.clear();
        [modeSelect, bgSelect, intensitySelect].forEach(dropdown => {
            try {
                dropdown.dispose?.();
            } catch {
                /* ignore */
            }
        });
        wrap.remove();
    };
}
