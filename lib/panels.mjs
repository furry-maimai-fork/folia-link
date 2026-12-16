// lib/panels.mjs
// 面板外壳：按当前角色挂载被控端面板或控制端面板；角色切换（设置里切、扫码自动切、主进程状态变化）时重建。
// 设置页与播放器右下角页签共用同一外壳，只是 surface 不同（控制端播放器区只在 surface='player' 显示）。

import { mountHostPanel } from './hostPanel.mjs';
import { mountControlPanel } from './controlPanel.mjs';
import { h, ensurePanelStyles } from './ui.mjs';

export function mountLinkPanel(app, section, container, ctx, { surface = 'settings' } = {}) {
    const doc = container.ownerDocument || document;
    const root = h(doc, 'div', 'fk-ui');
    root.setAttribute('data-fk', 'link-panel');
    root.setAttribute('data-surface', surface);
    container.appendChild(root);
    // Shadow DOM（播放器页签/设置卡片）和普通 DOM 都能拿到同一份作用域样式。
    ensurePanelStyles(root);

    let view = null;
    let builtRole = '';
    let disposed = false;

    const disposeView = () => {
        const wasControl = builtRole === 'control';
        if (view) {
            try {
                view.dispose?.();
            } catch {
                /* ignore */
            }
            view = null;
        }
        if (wasControl) {
            try {
                app.releaseControlPanel?.();
            } catch {
                /* ignore */
            }
        }
    };

    const build = (role) => {
        if (disposed) return;
        disposeView();
        root.textContent = '';
        builtRole = role === 'control' ? 'control' : 'host';
        if (builtRole === 'control') {
            app.acquireControlPanel?.();
            view = mountControlPanel(app, root, ctx, { surface });
        } else {
            view = mountHostPanel(app, root, ctx, { surface });
        }
    };

    const onRole = () => {
        if (disposed) return;
        const role = app.role() === 'control' ? 'control' : 'host';
        if (role !== builtRole) build(role);
    };

    let offRole = null;
    try {
        offRole = app.onRole ? app.onRole(onRole) : null;
    } catch {
        offRole = null;
    }
    build(app.role());
    // 兜底：角色变化正常由 onRole 通知；这里只防止极端情况下漏掉通知。
    const timer = setInterval(onRole, 500);
    timer.unref?.();

    return () => {
        if (disposed) return;
        disposed = true;
        clearInterval(timer);
        try {
            offRole?.();
        } catch {
            /* ignore */
        }
        disposeView();
        root.remove();
    };
}
