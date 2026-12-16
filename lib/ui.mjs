// lib/ui.mjs
// 桌面面板的视觉与基础控件：作用域样式（支持 Shadow DOM 与普通 DOM）、线性图标、按钮、开关、分段、下拉、权限行。
// 设计基线：8px 栅格、中性表面 + 单一主色、克制圆角、等宽数字；不依赖框架，jsdom 可测试。
// 所有交互元素保留 data-fk，供面板测试定位。

const STYLE_ATTR = 'data-fk-style';

const CSS = `
.fk-ui {
  --fk-bg: var(--folium-bg, #0d0e11);
  --fk-text: var(--folium-primary, #ececf0);
  --fk-muted: color-mix(in srgb, var(--fk-text) 60%, transparent);
  --fk-faint: color-mix(in srgb, var(--fk-text) 42%, transparent);
  --fk-line: color-mix(in srgb, var(--fk-text) 10%, transparent);
  --fk-line-strong: color-mix(in srgb, var(--fk-text) 17%, transparent);
  --fk-surface: color-mix(in srgb, var(--fk-text) 4%, transparent);
  --fk-surface-2: color-mix(in srgb, var(--fk-text) 7%, transparent);
  --fk-accent: var(--folium-accent, #7c6cff);
  --fk-accent-soft: color-mix(in srgb, var(--fk-accent) 13%, transparent);
  --fk-accent-line: color-mix(in srgb, var(--fk-accent) 42%, transparent);
  --fk-on-accent: var(--fk-bg, #0d0e11);
  --fk-ok: #73b795;
  --fk-warn: #d3a45c;
  --fk-danger: #e08a8a;
  --fk-menu-bg: color-mix(in srgb, var(--fk-text) 7%, var(--fk-bg, #13141a));
  --fk-scroll: color-mix(in srgb, var(--fk-text) 24%, transparent);
  --fk-scroll-hover: color-mix(in srgb, var(--fk-text) 40%, transparent);
  --fk-mono: "JetBrains Mono", "Geist Mono", "Roboto Mono", ui-monospace, SFMono-Regular, Consolas, monospace;
  --fk-font: var(--folium-font, "Plus Jakarta Sans", "Inter", "Geist", "MiSans", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  container-type: inline-size;
  container-name: fk;
  min-width: 0;
  color: var(--fk-text);
  font-family: var(--fk-font);
  font-size: 12.5px;
  line-height: 1.45;
  text-align: left;
  color-scheme: dark;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
.fk-ui ::-webkit-scrollbar { width: 6px; height: 6px; }
.fk-ui ::-webkit-scrollbar-track { background: transparent; }
.fk-ui ::-webkit-scrollbar-thumb { background: var(--fk-scroll); border-radius: 999px; }
.fk-ui ::-webkit-scrollbar-thumb:hover { background: var(--fk-scroll-hover); }
.fk-ui ::-webkit-scrollbar-corner { background: transparent; }
.fk-ui *, .fk-ui *::before, .fk-ui *::after { box-sizing: border-box; }
.fk-ui button, .fk-ui input, .fk-ui select { font: inherit; color: inherit; margin: 0; }
.fk-ui button { -webkit-tap-highlight-color: transparent; }
.fk-ui :focus-visible { outline: 2px solid var(--fk-accent); outline-offset: 2px; }
.fk-ui .fk-view { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.fk-ui .fk-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; min-width: 0; padding-bottom: 12px; border-bottom: 1px solid var(--fk-line); }
.fk-ui .fk-head-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
.fk-ui .fk-status { display: flex; align-items: center; gap: 8px; min-width: 0; }
.fk-ui .fk-status-words { display: flex; flex-direction: column; gap: 0; min-width: 0; }
.fk-ui .fk-status-text { font-size: 12px; font-weight: 600; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.fk-ui .fk-status-detail { font-size: 10.5px; color: var(--fk-muted); line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.fk-ui .fk-name-field { display: flex; align-items: center; gap: 8px; margin-left: auto; min-width: 0; }
.fk-ui .fk-name-label { font-size: 10.5px; color: var(--fk-muted); white-space: nowrap; }
.fk-ui .fk-name-field .fk-input { width: 148px; max-width: 100%; }
.fk-ui .fk-dot { width: 6px; height: 6px; border-radius: 999px; flex: 0 0 auto; background: var(--fk-faint); }
.fk-ui .fk-dot.is-ok { background: var(--fk-ok); }
.fk-ui .fk-dot.is-warn { background: var(--fk-warn); }
.fk-ui .fk-dot.is-busy { background: var(--fk-accent); }
.fk-ui .fk-dot.is-off { background: var(--fk-faint); }

.fk-ui .fk-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 14px 16px; border-radius: 12px; background: var(--fk-surface); border: 1px solid var(--fk-line); }
.fk-ui .fk-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; min-width: 0; }
.fk-ui .fk-card-titles { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fk-ui .fk-card-kicker { font-size: 10px; font-weight: 700; letter-spacing: .09em; color: var(--fk-faint); text-transform: uppercase; }
.fk-ui .fk-card-title { font-size: 13px; font-weight: 600; line-height: 1.35; letter-spacing: -.01em; color: var(--fk-text); }
.fk-ui .fk-card-meta { font-size: 10.5px; color: var(--fk-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.fk-ui .fk-card-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.fk-ui .fk-card-body { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.fk-ui .fk-kicker { font-size: 10px; font-weight: 700; letter-spacing: .09em; color: var(--fk-faint); text-transform: uppercase; }
.fk-ui .fk-hint { font-size: 11px; line-height: 1.5; color: var(--fk-muted); }
.fk-ui .fk-hint.is-warn { color: var(--fk-warn); }
.fk-ui .fk-hint.is-error { color: var(--fk-danger); }
.fk-ui .fk-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; min-width: 0; }
.fk-ui .fk-col { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.fk-ui .fk-stack { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.fk-ui .fk-row { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.fk-ui .fk-row.is-nowrap { flex-wrap: nowrap; }
.fk-ui .fk-spread { justify-content: space-between; }
.fk-ui .fk-grow { flex: 1 1 auto; min-width: 0; }
.fk-ui .fk-empty { font-size: 11px; line-height: 1.5; color: var(--fk-muted); padding: 4px 0; }
.fk-ui .fk-error { display: none; font-size: 11px; line-height: 1.5; border-radius: 8px; padding: 8px 10px; background: color-mix(in srgb, var(--fk-danger) 8%, transparent); border: 1px solid color-mix(in srgb, var(--fk-danger) 24%, transparent); color: color-mix(in srgb, var(--fk-danger) 88%, var(--fk-text)); }
.fk-ui .fk-error.is-info { background: var(--fk-surface-2); border-color: var(--fk-line); color: var(--fk-muted); }
.fk-ui .fk-error.is-ok { background: color-mix(in srgb, var(--fk-ok) 8%, transparent); border-color: color-mix(in srgb, var(--fk-ok) 24%, transparent); color: color-mix(in srgb, var(--fk-ok) 86%, var(--fk-text)); }

.fk-ui .fk-btn > * { pointer-events: none; }
.fk-ui .fk-btn.is-pressed { background: var(--fk-surface-2); border-color: var(--fk-line-strong); }
.fk-ui .fk-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--fk-line); background: transparent; color: var(--fk-text); font-size: 11.5px; font-weight: 500; line-height: 1; white-space: nowrap; cursor: pointer; transition: background .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease; }
.fk-ui .fk-btn:hover { background: var(--fk-surface-2); border-color: var(--fk-line-strong); }
.fk-ui .fk-btn:active { background: var(--fk-surface); }
.fk-ui .fk-btn[disabled] { opacity: .4; cursor: not-allowed; }
.fk-ui .fk-btn.fk-primary { background: var(--fk-accent); border-color: var(--fk-accent); color: var(--fk-on-accent); font-weight: 600; }
.fk-ui .fk-btn.fk-primary:hover { background: color-mix(in srgb, var(--fk-accent) 88%, var(--fk-text)); border-color: var(--fk-accent); }
.fk-ui .fk-btn.fk-ghost { border-color: transparent; background: transparent; }
.fk-ui .fk-btn.fk-ghost:hover { background: var(--fk-surface-2); border-color: transparent; }
.fk-ui .fk-btn.fk-danger { border-color: transparent; background: transparent; color: var(--fk-danger); }
.fk-ui .fk-btn.fk-danger:hover { background: color-mix(in srgb, var(--fk-danger) 10%, transparent); border-color: transparent; }
.fk-ui .fk-btn.fk-sm { height: 24px; padding: 0 8px; font-size: 10.5px; gap: 4px; border-radius: 6px; }
.fk-ui .fk-btn.fk-icon { width: 28px; padding: 0; }
.fk-ui .fk-btn.fk-icon.fk-sm { width: 24px; }
.fk-ui .fk-btn.fk-icon.fk-xl { width: 34px; height: 34px; border-radius: 999px; }
.fk-ui .fk-btn.fk-play { width: 34px; height: 34px; padding: 0; border-radius: 999px; border: 0; background: var(--fk-accent); color: var(--fk-on-accent); }
.fk-ui .fk-btn.fk-play:hover { background: color-mix(in srgb, var(--fk-accent) 88%, var(--fk-text)); }
.fk-ui .fk-ico { flex: 0 0 auto; display: block; }

.fk-ui .fk-input, .fk-ui .fk-select { height: 28px; min-width: 0; padding: 0 8px; border-radius: 7px; border: 1px solid var(--fk-line); background: color-mix(in srgb, var(--fk-text) 3%, transparent); font-size: 11.5px; outline: none; transition: border-color .12s ease, background .12s ease; }
.fk-ui .fk-select { background-color: color-mix(in srgb, var(--fk-text) 5%, var(--fk-bg, #13141a)); }
.fk-ui .fk-select option { background-color: var(--fk-bg, #13141a); color: var(--fk-text); }
.fk-ui .fk-select option:checked { background-color: var(--fk-accent-soft); color: var(--fk-text); }
.fk-ui .fk-select option:disabled { color: var(--fk-faint); }
.fk-ui .fk-input::placeholder { color: var(--fk-faint); }
.fk-ui .fk-input:hover, .fk-ui .fk-select:hover { border-color: var(--fk-line-strong); }
.fk-ui .fk-input:focus, .fk-ui .fk-select:focus { border-color: var(--fk-accent-line); background: color-mix(in srgb, var(--fk-text) 5%, transparent); outline: none; }
.fk-ui .fk-input:disabled, .fk-ui .fk-select:disabled { opacity: .42; cursor: not-allowed; }
.fk-ui .fk-select { padding-right: 4px; }
.fk-ui .fk-field-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 8px; min-width: 0; }
.fk-ui .fk-field-label { font-size: 10.5px; color: var(--fk-muted); white-space: nowrap; }

.fk-ui .fk-dropdown { position: relative; min-width: 0; }
.fk-ui .fk-dropdown-trigger { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; text-align: left; cursor: pointer; }
.fk-ui .fk-dropdown-trigger[aria-expanded="true"] { border-color: var(--fk-accent-line); background-color: color-mix(in srgb, var(--fk-text) 7%, var(--fk-bg, #13141a)); }
.fk-ui .fk-dropdown-trigger .fk-ico { flex: 0 0 auto; color: var(--fk-muted); transition: transform .12s ease; }
.fk-ui .fk-dropdown-trigger[aria-expanded="true"] .fk-ico { transform: rotate(180deg); }
.fk-ui .fk-dropdown-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-menu { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 40; display: flex; flex-direction: column; gap: 1px; max-height: 224px; overflow: auto; overscroll-behavior: contain; padding: 4px; border-radius: 9px; border: 1px solid var(--fk-line-strong); background: var(--fk-menu-bg, #1a1b21); box-shadow: 0 14px 36px rgba(0, 0, 0, .38), 0 2px 8px rgba(0, 0, 0, .24); }
.fk-ui .fk-menu.is-up { top: auto; bottom: calc(100% + 4px); }
.fk-ui .fk-menu[hidden] { display: none; }
.fk-ui .fk-menu-option { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-width: 0; padding: 6px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--fk-text); font-size: 11.5px; line-height: 1.35; text-align: left; cursor: pointer; white-space: nowrap; }
.fk-ui .fk-menu-option:hover, .fk-ui .fk-menu-option:focus-visible { background: var(--fk-surface-2); outline: none; }
.fk-ui .fk-menu-option[aria-selected="true"] { background: var(--fk-accent-soft); color: var(--fk-text); font-weight: 600; }
.fk-ui .fk-menu-option .fk-ico { color: var(--fk-accent); flex: 0 0 auto; opacity: 0; }
.fk-ui .fk-menu-option[aria-selected="true"] .fk-ico { opacity: 1; }
.fk-ui .fk-menu-empty { padding: 6px 8px; color: var(--fk-muted); font-size: 11px; }

.fk-ui .fk-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; padding: 4px 0; }
.fk-ui .fk-switch-words { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.fk-ui .fk-switch-label { font-size: 11.5px; line-height: 1.4; color: var(--fk-text); }
.fk-ui .fk-switch-hint { font-size: 10.5px; line-height: 1.4; color: var(--fk-muted); }
.fk-ui .fk-switch { position: relative; flex: 0 0 auto; width: 34px; height: 20px; padding: 0; border-radius: 999px; border: 1px solid var(--fk-line-strong); background: var(--fk-surface-2); cursor: pointer; transition: background .14s ease, border-color .14s ease; }
.fk-ui .fk-switch-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--fk-text); opacity: .78; transition: transform .14s ease, background .14s ease, opacity .14s ease; pointer-events: none; }
.fk-ui .fk-switch[aria-checked="true"] { background: var(--fk-accent); border-color: var(--fk-accent); }
.fk-ui .fk-switch[aria-checked="true"] .fk-switch-knob { transform: translateX(14px); background: var(--fk-on-accent); opacity: .95; }
.fk-ui .fk-switch[disabled] { opacity: .4; cursor: not-allowed; }

.fk-ui .fk-seg { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px; background: var(--fk-surface); border: 1px solid var(--fk-line); }
.fk-ui .fk-seg-btn { height: 24px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--fk-muted); font-size: 11px; font-weight: 600; line-height: 1; cursor: pointer; transition: background .12s ease, color .12s ease; }
.fk-ui .fk-seg-btn:hover { color: var(--fk-text); }
.fk-ui .fk-seg-btn[aria-selected="true"] { background: var(--fk-accent); color: var(--fk-on-accent); }
.fk-ui .fk-seg-btn[disabled] { opacity: .4; cursor: not-allowed; }

.fk-ui .fk-pair { display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; min-width: 0; }
.fk-ui .fk-qr { width: 148px; height: 148px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center; padding: 10px; border-radius: 12px; background: #fff; overflow: hidden; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .06); }
.fk-ui .fk-qr svg { width: 100%; height: 100%; display: block; }
.fk-ui .fk-qr-empty { color: #6b6b70; font-size: 10.5px; line-height: 1.5; text-align: center; padding: 8px; }
.fk-ui .fk-pair-side { display: flex; flex-direction: column; gap: 8px; flex: 1 1 150px; min-width: 0; }
.fk-ui .fk-pair-code-label { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-height: 15px; font-size: 10.5px; color: var(--fk-muted); }
.fk-ui .fk-pair-expire { font-size: 10px; color: var(--fk-faint); font-variant-numeric: tabular-nums; white-space: nowrap; }
.fk-ui .fk-pair-code { font-family: var(--fk-mono); font-size: 26px; font-weight: 600; line-height: 1.1; letter-spacing: .18em; color: var(--fk-text); font-variant-numeric: tabular-nums; }
.fk-ui .fk-pair-meta { font-size: 10.5px; color: var(--fk-muted); line-height: 1.45; font-variant-numeric: tabular-nums; }
.fk-ui .fk-pair-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }

.fk-ui .fk-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fk-ui .fk-list.is-scroll { max-height: 176px; overflow: auto; overscroll-behavior: contain; padding-right: 2px; }
.fk-ui .fk-list-row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 6px 8px; border: 0; border-radius: 7px; background: transparent; color: inherit; text-align: left; font-size: 11.5px; cursor: pointer; transition: background .12s ease; }
.fk-ui .fk-list-row:hover { background: var(--fk-surface-2); }
.fk-ui .fk-list-row.is-selected { background: var(--fk-accent-soft); box-shadow: inset 2px 0 0 var(--fk-accent); }
.fk-ui .fk-list-row.is-static { cursor: default; }
.fk-ui .fk-list-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1 1 auto; }
.fk-ui .fk-list-title { font-size: 11.5px; font-weight: 600; line-height: 1.35; color: var(--fk-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-list-sub { font-size: 10px; line-height: 1.35; color: var(--fk-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.fk-ui .fk-list-side { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; flex: 0 0 auto; font-size: 10px; line-height: 1.35; color: var(--fk-muted); text-align: right; white-space: nowrap; }
.fk-ui .fk-list-side .is-ok { color: var(--fk-ok); }
.fk-ui .fk-list-side .is-warn { color: var(--fk-warn); }
.fk-ui .fk-client-row { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 5px 0; }
.fk-ui .fk-client-words { display: flex; flex-direction: column; gap: 0; min-width: 0; flex: 1 1 auto; }
.fk-ui .fk-client-name { font-size: 11.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-client-meta { font-size: 10px; color: var(--fk-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.fk-ui .fk-chips { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.fk-ui .fk-chip { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; padding: 0 10px; border: 0; border-radius: 7px; background: var(--fk-surface-2); color: var(--fk-muted); font-size: 11.5px; font-weight: 500; line-height: 1; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease, opacity .12s ease; }
.fk-ui button.fk-chip:hover { background: color-mix(in srgb, var(--fk-text) 12%, transparent); color: var(--fk-text); }
.fk-ui button.fk-chip[aria-checked="true"], .fk-ui .fk-chip.is-on { background: var(--fk-accent); color: var(--fk-on-accent); font-weight: 600; }
.fk-ui button.fk-chip[aria-checked="true"]:hover { background: color-mix(in srgb, var(--fk-accent) 88%, var(--fk-text)); color: var(--fk-on-accent); }
.fk-ui .fk-chip[aria-busy="true"] { opacity: .65; }
.fk-ui .fk-chip.is-readonly { cursor: default; }
.fk-ui span.fk-chip:hover { background: var(--fk-surface-2); color: var(--fk-muted); }
.fk-ui span.fk-chip.is-on:hover { background: var(--fk-accent); color: var(--fk-on-accent); }
.fk-ui .fk-chip.is-off .fk-ico { display: none; }
.fk-ui .fk-chip .fk-ico { flex: 0 0 auto; }
.fk-ui .fk-perm-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px 20px; min-width: 0; }
.fk-ui .fk-perm-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding: 4px 0; font-size: 11.5px; }
.fk-ui .fk-perm-name { color: var(--fk-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-perm-state { display: inline-flex; align-items: center; gap: 5px; font-size: 10.5px; color: var(--fk-muted); white-space: nowrap; flex: 0 0 auto; }
.fk-ui .fk-perm-state::before { content: ""; width: 5px; height: 5px; border-radius: 999px; background: var(--fk-faint); }
.fk-ui .fk-perm-state.is-ok { color: var(--fk-ok); }
.fk-ui .fk-perm-state.is-ok::before { background: var(--fk-ok); }
.fk-ui .fk-perm-state.is-off { color: var(--fk-danger); }
.fk-ui .fk-perm-state.is-off::before { background: var(--fk-danger); }

.fk-ui .fk-style-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px 12px; min-width: 0; }
.fk-ui .fk-style-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 8px; min-width: 0; }
.fk-ui .fk-style-label { font-size: 10.5px; color: var(--fk-muted); white-space: nowrap; }
.fk-ui .fk-theme-row { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.fk-ui .fk-theme-name { font-size: 11.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-swatches { display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
.fk-ui .fk-swatch { width: 10px; height: 10px; border-radius: 3px; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fk-text) 22%, transparent); flex: 0 0 auto; }
.fk-ui .fk-volume-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.fk-ui .fk-volume-row input[type="range"] { flex: 1 1 auto; min-width: 60px; accent-color: var(--fk-accent); }
.fk-ui .fk-volume-value { font-size: 10.5px; color: var(--fk-muted); width: 30px; text-align: right; font-variant-numeric: tabular-nums; flex: 0 0 auto; }

.fk-ui .fk-track { display: flex; align-items: center; gap: 10px; min-width: 0; }
.fk-ui .fk-cover { display: none; width: 46px; height: 46px; flex: 0 0 auto; border-radius: 8px; object-fit: cover; background: var(--fk-surface-2); }
.fk-ui .fk-track-words { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.fk-ui .fk-track-title { font-size: 14px; font-weight: 600; line-height: 1.35; letter-spacing: -.01em; color: var(--fk-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-track-meta { font-size: 10.5px; line-height: 1.4; color: var(--fk-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-progress { position: relative; height: 4px; margin: 8px 0 4px; border-radius: 999px; background: var(--fk-line); overflow: hidden; cursor: pointer; }
.fk-ui .fk-progress-fill { position: absolute; inset: 0 auto 0 0; width: 0; border-radius: 999px; background: var(--fk-accent); transition: width .2s linear; }
.fk-ui .fk-time { display: flex; align-items: center; justify-content: space-between; font-size: 10px; line-height: 1.3; color: var(--fk-muted); font-variant-numeric: tabular-nums; }
.fk-ui .fk-transport { display: flex; align-items: center; gap: 4px; margin-top: 2px; min-width: 0; }
.fk-ui .fk-ctl-group { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; }
.fk-ui .fk-stage { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 7px 9px; border-radius: 8px; background: var(--fk-surface); border: 1px solid var(--fk-line); font-size: 11px; line-height: 1.4; }
.fk-ui .fk-stage.is-warn { border-color: color-mix(in srgb, var(--fk-warn) 26%, transparent); color: var(--fk-warn); }
.fk-ui .fk-stage.is-error { border-color: color-mix(in srgb, var(--fk-danger) 28%, transparent); color: var(--fk-danger); }
.fk-ui .fk-stage-main { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 7px; min-width: 0; flex: 1 1 auto; }
.fk-ui .fk-stage-text { font-size: 11px; font-weight: 600; color: inherit; }
.fk-ui .fk-stage-meta { font-size: 10px; color: var(--fk-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.fk-ui .fk-stage.is-warn .fk-stage-text, .fk-ui .fk-stage.is-error .fk-stage-text { color: inherit; }
.fk-ui .fk-stage .fk-btn { flex: 0 0 auto; margin-left: auto; }
.fk-ui .fk-queue-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.fk-ui .fk-queue-count { font-size: 10px; color: var(--fk-muted); font-variant-numeric: tabular-nums; }
.fk-ui .fk-queue-list { display: flex; flex-direction: column; gap: 1px; max-height: 180px; overflow: auto; overscroll-behavior: contain; padding-right: 2px; }
.fk-ui .fk-queue-row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 5px 7px; border: 0; border-radius: 7px; background: transparent; color: inherit; text-align: left; font-size: 11px; line-height: 1.35; cursor: pointer; transition: background .12s ease; }
.fk-ui .fk-queue-row:hover { background: var(--fk-surface-2); }
.fk-ui .fk-queue-row.is-current { background: var(--fk-accent-soft); color: var(--fk-text); }
.fk-ui .fk-queue-row.is-disabled { cursor: default; opacity: .72; }
.fk-ui .fk-queue-index { width: 18px; flex: 0 0 auto; text-align: right; color: var(--fk-faint); font-size: 10px; font-variant-numeric: tabular-nums; }
.fk-ui .fk-queue-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fk-ui .fk-queue-tag { flex: 0 0 auto; font-size: 9.5px; color: var(--fk-accent); font-weight: 600; }
.fk-ui .fk-tag { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 5px; background: var(--fk-surface-2); color: var(--fk-muted); font-size: 9.5px; font-weight: 600; line-height: 1.35; white-space: nowrap; }
.fk-ui .fk-tag.is-ok { color: var(--fk-ok); }
.fk-ui .fk-tag.is-warn { color: var(--fk-warn); }
.fk-ui .fk-tag.is-accent { color: var(--fk-accent); }

@container fk (max-width: 520px) {
  .fk-ui .fk-name-field { margin-left: 0; flex: 1 1 100%; }
  .fk-ui .fk-name-field .fk-input { width: auto; flex: 1 1 auto; }
  .fk-ui .fk-card { padding: 12px 14px; }
  .fk-ui .fk-qr { width: 124px; height: 124px; padding: 8px; }
  .fk-ui .fk-pair { gap: 12px; }
  .fk-ui .fk-pair-code { font-size: 24px; }
  .fk-ui .fk-btn { height: 30px; }
  .fk-ui .fk-btn.fk-sm { height: 26px; }
  .fk-ui .fk-input, .fk-ui .fk-select { height: 30px; }
}
@container fk (min-width: 300px) {
  .fk-ui .fk-perm-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
}
@container fk (min-width: 600px) {
  .fk-ui .fk-layout { grid-template-columns: minmax(0, 1.05fr) minmax(0, .95fr); gap: 12px; }
  .fk-ui .fk-style-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .fk-ui .fk-style-grid .fk-style-row:last-child { grid-column: 1 / -1; }
}
@media (prefers-reduced-motion: reduce) {
  .fk-ui *, .fk-ui *::before, .fk-ui *::after { transition: none !important; animation: none !important; }
}
`;

// 播放器页签的滚动容器在 ShadowRoot 之外（Folia PanelShell 的 .st-scroll）；用 :has 只给包含本模组的面板加细滚动条。
const OUTER_CSS = `
.st-scroll:has([data-folium-owner="folia-link"])::-webkit-scrollbar { width: 6px; height: 6px; }
.st-scroll:has([data-folium-owner="folia-link"])::-webkit-scrollbar-track { background: transparent; }
.st-scroll:has([data-folium-owner="folia-link"])::-webkit-scrollbar-thumb { background: color-mix(in srgb, currentColor 26%, transparent); border-radius: 999px; }
.st-scroll:has([data-folium-owner="folia-link"])::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, currentColor 42%, transparent); }
.st-scroll:has([data-folium-owner="folia-link"])::-webkit-scrollbar-corner { background: transparent; }
`;

const ensureOuterStyles = (doc) => {
    if (!doc || !doc.head || typeof doc.createElement !== 'function') return;
    if (doc.head.querySelector('style[' + STYLE_ATTR + '="outer"]')) return;
    const style = doc.createElement('style');
    style.setAttribute(STYLE_ATTR, 'outer');
    style.textContent = OUTER_CSS;
    doc.head.appendChild(style);
};

export const ensurePanelStyles = (root) => {
    if (!root) return;
    const doc = root.ownerDocument || root;
    ensureOuterStyles(doc);
    const rootNode = typeof root.getRootNode === 'function' ? root.getRootNode() : null;
    const target = rootNode && rootNode.nodeType === 11 ? rootNode : ((doc && doc.head) || root);
    if (target.querySelector && target.querySelector('style[' + STYLE_ATTR + ']')) return;
    const style = doc.createElement('style');
    style.setAttribute(STYLE_ATTR, '');
    style.textContent = CSS;
    target.appendChild(style);
};

// 原生控件（range、select 回退、滚动条）跟随 Folia 当前主题底色，而非操作系统配色。
export const syncColorScheme = (root) => {
    if (!root || !root.ownerDocument) return;
    const view = root.ownerDocument.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return;
    try {
        const raw = String(view.getComputedStyle(root).getPropertyValue('--folium-bg') || '').trim();
        if (!raw) return;
        let r = null;
        let g = null;
        let b = null;
        const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw);
        if (hex) {
            const value = hex[1].length === 3 ? hex[1].split('').map(ch => ch + ch).join('') : hex[1];
            r = parseInt(value.slice(0, 2), 16);
            g = parseInt(value.slice(2, 4), 16);
            b = parseInt(value.slice(4, 6), 16);
        } else {
            const rgb = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)/i.exec(raw);
            if (rgb) {
                r = Number(rgb[1]);
                g = Number(rgb[2]);
                b = Number(rgb[3]);
            }
        }
        if (![r, g, b].every(Number.isFinite)) return;
        const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        const next = luminance < 0.5 ? 'dark' : 'light';
        if (root.style.colorScheme !== next) root.style.colorScheme = next;
    } catch {
        /* ignore */
    }
};

export const el = (doc, tag, css, text) => {
    const node = doc.createElement(tag);
    if (css) node.style.cssText = css;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
};

export const h = (doc, tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
};

export const setDisabled = (node, disabled) => {
    if (!node) return;
    const flag = Boolean(disabled);
    if (node.tagName === 'BUTTON' || node.tagName === 'SELECT' || node.tagName === 'INPUT') {
        if (node.disabled !== flag) node.disabled = flag;
        node.setAttribute('aria-disabled', flag ? 'true' : 'false');
    }
    node.style.opacity = flag ? '0.42' : '';
    node.style.cursor = flag ? 'not-allowed' : '';
};

export const fmtTime = (value) => {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
};

export const platformLabel = (platform) => {
    const value = String(platform || '').toLowerCase();
    if (value === 'win32' || value === 'windows') return 'Windows';
    if (value === 'darwin' || value === 'macos' || value === 'mac') return 'macOS';
    if (value === 'linux') return 'Linux';
    if (value === 'android') return 'Android';
    if (value === 'ios') return 'iOS';
    return platform ? String(platform) : '';
};

// 兼容旧导出（面板已改用 class；保留避免其他调用方断裂）。
export const ACCENT = 'var(--folium-accent, #7c6cff)';
export const TEXT = 'var(--folium-primary, #ececf0)';
export const BORDER = 'color-mix(in srgb, ' + TEXT + ' 10%, transparent)';
export const SOFT_BG = 'color-mix(in srgb, ' + TEXT + ' 4%, transparent)';

/* ------------------------------------------------------------------ 图标 */
// 等宽线性图标（Lucide 风格路径，24 网格，1.7 描边；播放/暂停/上一首/下一首/红心为填充）。
const ICONS = {
    play: { fill: true, paths: ['M7 4.8v14.4L19.5 12 7 4.8z'] },
    pause: { fill: true, paths: ['M7 4h3.4v16H7zM13.6 4H17v16h-3.4z'] },
    prev: { fill: true, paths: ['M6 5h2v14H6zM20 5v14l-10.2-7L20 5z'] },
    next: { fill: true, paths: ['M16 5h2v14h-2zM4 5l10.2 7L4 19V5z'] },
    heart: { paths: ['M20.8 4.6a5.5 5.5 0 00-7.8 0L12 5.6l-1-1a5.5 5.5 0 00-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 000-7.8z'] },
    'heart-filled': { fill: true, paths: ['M20.8 4.6a5.5 5.5 0 00-7.8 0L12 5.6l-1-1a5.5 5.5 0 00-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 000-7.8z'] },
    repeat: { paths: ['M17 2l4 4-4 4', 'M3 11V9a4 4 0 014-4h14', 'M7 22l-4-4 4-4', 'M21 13v2a4 4 0 01-4 4H3'] },
    shuffle: { paths: ['M16 3h5v5', 'M4 20L21 3', 'M21 16v5h-5', 'M15 15l6 6', 'M4 4l5 5'] },
    volume: { paths: ['M11 5L6 9H2v6h4l5 4V5z', 'M15.5 8.5a5 5 0 010 7', 'M18.5 5.5a9 9 0 010 13'] },
    mute: { paths: ['M11 5L6 9H2v6h4l5 4V5z', 'M22 9l-6 6', 'M16 9l6 6'] },
    refresh: { paths: ['M21 12a9 9 0 11-2.6-6.4', 'M21 3v6h-6'] },
    search: { paths: ['M11 19a8 8 0 100-16 8 8 0 000 16z', 'M21 21l-4.3-4.3'] },
    qr: { paths: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h3v3h-3z', 'M20 14v7h-7'] },
    image: { paths: ['M4 4h16v16H4z', 'M4 15l5-5 4 4 3-3 5 5', 'M8.5 9.5a1.2 1.2 0 100-2.4 1.2 1.2 0 000 2.4z'] },
    paste: { paths: ['M9 4h6v3H9z', 'M8 4H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V6a2 2 0 00-2-2h-2', 'M9 12h6', 'M9 16h4'] },
    link: { paths: ['M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.5 1.5', 'M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.5-1.5'] },
    x: { paths: ['M18 6L6 18', 'M6 6l12 12'] },
    check: { paths: ['M20 6L9 17l-5-5'] },
    copy: { paths: ['M9 9h10v12H9z', 'M5 15V3h10'] },
    monitor: { paths: ['M3 4h18v12H3z', 'M8 20h8', 'M12 16v4'] },
    phone: { paths: ['M8 2h8v20H8z', 'M11 18h2'] },
    wifi: { paths: ['M2 8.5a15 15 0 0120 0', 'M5.5 12a10 10 0 0113 0', 'M9 15.5a5 5 0 016 0', 'M12 19h.01'] },
    server: { paths: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h.01', 'M8 17h.01'] },
    power: { paths: ['M12 2v10', 'M18.4 6.6a9 9 0 11-12.8 0'] },
    external: { paths: ['M14 3h7v7', 'M10 14L21 3', 'M21 14v5a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h5'] },
    'chevron-down': { paths: ['M6 9l6 6 6-6'] },
    unlink: { paths: ['M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.5 1.5', 'M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.5-1.5', 'M5 3l14 18'] },
};

export const icon = (doc, name, size = 14, { filled = false } = {}) => {
    const def = ICONS[name] || ICONS.link;
    const useFill = filled || def.fill === true;
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'fk-ico');
    svg.setAttribute('data-icon', name);
    svg.setAttribute('data-filled', useFill ? '1' : '0');
    svg.setAttribute('data-size', String(size));
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', useFill ? 'currentColor' : 'none');
    svg.setAttribute('stroke', useFill ? 'none' : 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    def.paths.forEach((d) => {
        const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    });
    return svg;
};

export const setButtonIcon = (doc, button, name, { filled = false, size = 14 } = {}) => {
    if (!button) return;
    const def = ICONS[name] || ICONS.link;
    const useFill = filled || def.fill === true;
    const old = button.querySelector ? button.querySelector('.fk-ico') : null;
    // 图标没变就不动 DOM：每次 paint 重建 svg 会让指针下的节点被换掉，首次点击容易被吞。
    if (old
        && old.getAttribute('data-icon') === name
        && old.getAttribute('data-filled') === (useFill ? '1' : '0')
        && old.getAttribute('data-size') === String(size)) return;
    const next = icon(doc, name, size, { filled });
    if (old && old.replaceWith) old.replaceWith(next);
    else button.insertBefore(next, button.firstChild);
};

export const setButtonLabel = (button, label) => {
    if (!button) return;
    const span = button.querySelector ? button.querySelector('.fk-btn-label') : null;
    if (span) span.textContent = String(label ?? '');
    else button.textContent = String(label ?? '');
};

/* ------------------------------------------------------------------ 控件 */
export const sectionTitle = (doc, text) => h(doc, 'div', 'fk-kicker', text);

export const hintText = (doc, text, css = '') => {
    const node = h(doc, 'div', 'fk-hint', text);
    if (css) node.style.cssText = css;
    return node;
};

export const makeButton = (doc, {
    label = '',
    icon: iconName = '',
    iconFilled = false,
    onClick = null,
    fk = '',
    primary = false,
    tone = 'default',
    ghost = false,
    small = false,
    iconOnly = false,
    title = '',
    ariaLabel = '',
    css = '',
    className = '',
} = {}) => {
    const classes = ['fk-btn'];
    if (primary) classes.push('fk-primary');
    if (ghost) classes.push('fk-ghost');
    if (tone === 'danger') classes.push('fk-danger');
    if (small) classes.push('fk-sm');
    if (iconOnly) classes.push('fk-icon');
    if (className) classes.push(className);
    const node = h(doc, 'button', classes.join(' '));
    node.type = 'button';
    if (iconName) node.appendChild(icon(doc, iconName, small ? 13 : 14, { filled: iconFilled }));
    if (label && !iconOnly) node.appendChild(h(doc, 'span', 'fk-btn-label', label));
    if (iconOnly) {
        const name = ariaLabel || title || label || iconName || 'button';
        node.setAttribute('aria-label', name);
        node.setAttribute('title', title || ariaLabel || label || '');
    } else if (title) {
        node.setAttribute('title', title);
    }
    if (fk) node.setAttribute('data-fk', fk);
    if (css) node.style.cssText = css;
    if (onClick) node.addEventListener('click', onClick);
    return node;
};

export const createToggle = (doc, { checked = false, label = '', hint = '', fk = '', onChange = null, disabled = false } = {}) => {
    const row = h(doc, 'div', 'fk-switch-row');
    const words = h(doc, 'div', 'fk-switch-words');
    const labelEl = h(doc, 'span', 'fk-switch-label', label);
    words.appendChild(labelEl);
    let hintEl = null;
    if (hint) {
        hintEl = h(doc, 'span', 'fk-switch-hint', hint);
        words.appendChild(hintEl);
    }
    const input = h(doc, 'button', 'fk-switch');
    input.type = 'button';
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-checked', checked ? 'true' : 'false');
    if (label) input.setAttribute('aria-label', label);
    if (fk) input.setAttribute('data-fk', fk);
    const knob = h(doc, 'span', 'fk-switch-knob');
    input.appendChild(knob);
    let current = Boolean(checked);
    let isDisabled = Boolean(disabled);
    const paint = () => {
        input.setAttribute('aria-checked', current ? 'true' : 'false');
        input.disabled = isDisabled;
        if (isDisabled) input.setAttribute('aria-disabled', 'true');
        else input.removeAttribute('aria-disabled');
    };
    input.addEventListener('click', () => {
        if (isDisabled) return;
        current = !current;
        paint();
        try {
            onChange?.(current);
        } catch {
            /* 回调异常不影响开关视觉；后续 paint 会用设置值校正 */
        }
    });
    paint();
    row.append(words, input);
    return {
        row,
        switch: input,
        labelEl,
        hintEl,
        setChecked: (value) => {
            current = Boolean(value);
            paint();
        },
        setDisabled: (value) => {
            isDisabled = Boolean(value);
            paint();
        },
        isChecked: () => current,
    };
};

export const createSegmented = (doc, { options = [], value = '', fkPrefix = 'role', onChange = null } = {}) => {
    const root = h(doc, 'div', 'fk-seg');
    root.setAttribute('role', 'tablist');
    const buttons = new Map();
    let current = String(value || '');
    let disabled = false;
    const paint = () => {
        buttons.forEach((button, optionValue) => {
            const active = optionValue === current;
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.disabled = disabled;
            if (disabled) button.setAttribute('aria-disabled', 'true');
            else button.removeAttribute('aria-disabled');
        });
    };
    options.forEach((option) => {
        const button = h(doc, 'button', 'fk-seg-btn', option.label);
        button.type = 'button';
        button.setAttribute('role', 'tab');
        if (fkPrefix) button.setAttribute('data-fk', fkPrefix + '-' + option.value);
        button.setAttribute('data-role', option.value);
        button.addEventListener('click', () => {
            if (disabled || current === option.value) return;
            current = option.value;
            paint();
            try {
                onChange?.(option.value);
            } catch {
                /* ignore */
            }
        });
        buttons.set(option.value, button);
        root.appendChild(button);
    });
    paint();
    return {
        root,
        setValue: (next) => {
            current = String(next || '');
            paint();
        },
        setDisabled: (next) => {
            disabled = Boolean(next);
            paint();
        },
        buttons,
    };
};

export const createSelect = (doc, { fk = '', options = [], value = '', onChange = null, disabled = false } = {}) => {
    const select = h(doc, 'select', 'fk-select');
    if (fk) select.setAttribute('data-fk', fk);
    let signature = '';
    let currentValue = String(value || '');
    let isDisabled = Boolean(disabled);
    const applyDisabled = () => {
        select.disabled = isDisabled;
        if (isDisabled) select.setAttribute('aria-disabled', 'true');
        else select.removeAttribute('aria-disabled');
    };
    const setOptions = (list) => {
        const items = Array.isArray(list) ? list : [];
        const nextSignature = JSON.stringify(items.map(item => [String(item.value), String(item.label)]));
        if (nextSignature === signature) return false;
        signature = nextSignature;
        select.textContent = '';
        items.forEach((item) => {
            const option = doc.createElement('option');
            option.value = String(item.value);
            option.textContent = String(item.label);
            select.appendChild(option);
        });
        if (items.some(item => String(item.value) === currentValue)) select.value = currentValue;
        else if (items.length > 0) {
            currentValue = String(items[0].value);
            select.value = currentValue;
        } else {
            currentValue = '';
        }
        return true;
    };
    select.addEventListener('change', () => {
        currentValue = String(select.value || '');
        try {
            onChange?.(currentValue);
        } catch {
            /* ignore */
        }
    });
    setOptions(options);
    select.value = currentValue;
    applyDisabled();
    return {
        root: select,
        setOptions,
        setValue: (next) => {
            currentValue = String(next ?? '');
            if (currentValue === '' || Array.from(select.options || []).some(option => option.value === currentValue)) select.value = currentValue;
        },
        setDisabled: (next) => {
            isDisabled = Boolean(next);
            applyDisabled();
        },
        getValue: () => currentValue,
    };
};

/**
 * 自定义下拉：原生 select 在 Windows 深色主题下弹层是白底，option 颜色不可控；
 * 这里用按钮 + 绝对定位菜单，配色跟随 --fk-*，支持键盘与点外关闭。
 * 返回与 createSelect 类似的 { root, setOptions, setValue, setDisabled, getValue }。
 */
export const createDropdown = (doc, { fk = '', options = [], value = '', onChange = null, disabled = false } = {}) => {
    const root = h(doc, 'div', 'fk-dropdown');
    const trigger = h(doc, 'button', 'fk-select fk-dropdown-trigger');
    trigger.type = 'button';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (fk) trigger.setAttribute('data-fk', fk);
    const valueEl = h(doc, 'span', 'fk-dropdown-value');
    trigger.append(valueEl, icon(doc, 'chevron-down', 12));
    const menu = h(doc, 'div', 'fk-menu');
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;
    if (fk) menu.setAttribute('data-fk', fk + '-menu');
    root.append(trigger, menu);

    let items = [];
    let current = String(value ?? '');
    let isDisabled = Boolean(disabled);
    let isOpen = false;
    let signature = '';
    let activeIndex = -1;
    let docBound = false;

    const optionButtons = () => Array.from(menu.querySelectorAll('.fk-menu-option'));

    const render = () => {
        const selected = items.find(item => item.value === current);
        valueEl.textContent = selected ? selected.label : '';
        if (selected) trigger.setAttribute('data-value', selected.value);
        else trigger.removeAttribute('data-value');
        optionButtons().forEach((button) => {
            button.setAttribute('aria-selected', button.getAttribute('data-value') === current ? 'true' : 'false');
        });
    };

    const onDocDown = (event) => {
        if (!isOpen) return;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        if (path.includes(root)) return;
        if (event.target && root.contains && root.contains(event.target)) return;
        close(false);
    };
    const attachDoc = () => {
        if (docBound) return;
        docBound = true;
        doc.addEventListener('pointerdown', onDocDown, true);
        doc.addEventListener('click', onDocDown, true);
    };
    const detachDoc = () => {
        if (!docBound) return;
        docBound = false;
        doc.removeEventListener('pointerdown', onDocDown, true);
        doc.removeEventListener('click', onDocDown, true);
    };

    const moveActive = (delta, absolute = '') => {
        const buttons = optionButtons();
        if (!buttons.length) return;
        if (absolute === 'first') activeIndex = 0;
        else if (absolute === 'last') activeIndex = buttons.length - 1;
        else activeIndex = ((activeIndex >= 0 ? activeIndex : 0) + delta + buttons.length) % buttons.length;
        buttons[activeIndex]?.focus?.();
    };

    const close = (restoreFocus = false) => {
        if (!isOpen) return;
        isOpen = false;
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        menu.classList.remove('is-up');
        activeIndex = -1;
        detachDoc();
        if (restoreFocus) trigger.focus?.();
    };

    const open = () => {
        if (isDisabled || isOpen || items.length === 0) return;
        isOpen = true;
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        try {
            const rect = trigger.getBoundingClientRect ? trigger.getBoundingClientRect() : null;
            const view = doc.defaultView;
            if (rect && view && Number(view.innerHeight) > 0) {
                const below = Number(view.innerHeight) - rect.bottom;
                const above = rect.top;
                menu.classList.toggle('is-up', below < 210 && above > below);
            }
        } catch {
            /* ignore */
        }
        attachDoc();
        const buttons = optionButtons();
        const selectedIndex = items.findIndex(item => item.value === current);
        activeIndex = selectedIndex >= 0 ? selectedIndex : 0;
        buttons[activeIndex]?.focus?.();
    };

    const selectIndex = (index) => {
        const item = items[index];
        if (!item) return;
        current = item.value;
        render();
        close(true);
        try {
            onChange?.(current, item);
        } catch {
            /* ignore */
        }
    };

    trigger.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (isOpen) close(false);
        else open();
    });
    trigger.addEventListener('keydown', (event) => {
        if (isDisabled) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!isOpen) open();
            else moveActive(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (!isOpen) open();
            else moveActive(1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            close(true);
        }
    });
    menu.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close(true);
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            moveActive(1);
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            moveActive(-1);
        } else if (event.key === 'Home') {
            event.preventDefault();
            moveActive(0, 'first');
        } else if (event.key === 'End') {
            event.preventDefault();
            moveActive(0, 'last');
        } else if (event.key === 'Tab') {
            close(false);
        }
    });

    const setOptions = (list) => {
        const nextItems = Array.isArray(list) ? list.map(item => ({ value: String(item.value), label: String(item.label ?? item.value) })) : [];
        const nextSignature = JSON.stringify(nextItems.map(item => [item.value, item.label]));
        if (nextSignature === signature) {
            render();
            return false;
        }
        signature = nextSignature;
        if (isOpen) close(false);
        items = nextItems;
        menu.textContent = '';
        items.forEach((item, index) => {
            const button = h(doc, 'button', 'fk-menu-option');
            button.type = 'button';
            button.setAttribute('role', 'option');
            button.setAttribute('data-value', item.value);
            if (fk) button.setAttribute('data-fk', fk + '-option');
            button.append(h(doc, 'span', '', item.label), icon(doc, 'check', 12));
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                selectIndex(index);
            });
            menu.appendChild(button);
        });
        if (!items.some(item => item.value === current)) current = items.length ? items[0].value : '';
        render();
        return true;
    };

    const setDisabled = (next) => {
        isDisabled = Boolean(next);
        trigger.disabled = isDisabled;
        if (isDisabled) trigger.setAttribute('aria-disabled', 'true');
        else trigger.removeAttribute('aria-disabled');
        if (isDisabled) close(false);
    };

    setOptions(options);
    setDisabled(disabled);
    render();

    return {
        root,
        trigger,
        menu,
        setOptions,
        setValue: (next) => {
            const wanted = String(next ?? '');
            if (items.some(item => item.value === wanted)) current = wanted;
            else if (items.length) current = items[0].value;
            else current = '';
            render();
        },
        setDisabled,
        getValue: () => current,
        open,
        close,
        dispose: () => {
            close(false);
            detachDoc();
        },
    };
};

export const createPermRow = (doc, { fk = '', label = '' } = {}) => {
    const row = h(doc, 'div', 'fk-perm-row');
    const name = h(doc, 'span', 'fk-perm-name', label);
    const state = h(doc, 'span', 'fk-perm-state', '—');
    if (fk) state.setAttribute('data-fk', fk);
    row.append(name, state);
    return {
        row,
        set: (allowed, allowedText, deniedText) => {
            state.textContent = allowed ? allowedText : deniedText;
            state.className = 'fk-perm-state ' + (allowed ? 'is-ok' : 'is-off');
            state.setAttribute('data-allowed', allowed ? 'true' : 'false');
        },
        setUnknown: (text) => {
            state.textContent = text;
            state.className = 'fk-perm-state';
            state.removeAttribute('data-allowed');
        },
    };
};

export const createCard = (doc, { title = '', kicker = '', meta = '', actions = [] } = {}) => {
    const root = h(doc, 'section', 'fk-card');
    const head = h(doc, 'div', 'fk-card-head');
    const titles = h(doc, 'div', 'fk-card-titles');
    if (kicker) titles.appendChild(h(doc, 'div', 'fk-card-kicker', kicker));
    const titleEl = h(doc, 'div', 'fk-card-title', title);
    if (title) titles.appendChild(titleEl);
    const metaEl = h(doc, 'span', 'fk-card-meta', meta);
    const actionBox = h(doc, 'div', 'fk-card-actions');
    actions.forEach(action => actionBox.appendChild(action));
    head.append(titles, meta ? metaEl : actionBox);
    if (meta && actions.length) head.appendChild(actionBox);
    const body = h(doc, 'div', 'fk-card-body');
    root.append(head, body);
    return { root, head, body, titles, titleEl, metaEl, actionBox };
};
