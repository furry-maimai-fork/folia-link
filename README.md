# Folia 多端同步（folia-link）

局域网内的多端同步模组：电脑和手机都能当被控端（同步源，提供播放、歌词、主题、样式和二维码）或控制端（搜索或选择二维码图片配对、按权限控制、接收或回写歌词/主题/样式），1 个被控端可同时连接多个控制端。控制端把远程曲目和歌词投送到本机 Folia 舞台，进入舞台即可看到远程歌词；远程内容不替换本机播放。

![运行截图](preview.jpg)

## 流程图

仓库模式（源码仓库 + tag）与模组市场使用同一份完整同步流程：

![Folia 多端同步流程图](docs/flow.jpg)

- 模组 id / 目录：`folia-link`（沿用）
- 显示名：**Folia 多端同步**（en: Folia Multi-Sync）
- 版本：0.3.0
- 角色：被控端 host / 控制端 control（默认 host；在设置或面板顶部切换，切换会停掉旧角色服务）

**安全边界**：被控端 HTTP 绑 `0.0.0.0`，但请求入口只接受私有网段与回环地址（10/8、172.16/12、192.168/16、169.254/16、127/8、fc00::/7、fe80::/10），公网来源直接 403；UDP 发现也只回私网/回环来源。`/api/pair` 只在被控端面板打开时开放（15 分钟窗口）；6 位码 5 分钟有效、一码一设备、成功即换码，连续猜错 5 次换码并暂停 1 分钟；token 30 天、最多 10 台、可按设备撤销。二维码不放 token。模组没有网页界面。

## 权限（mod.json）

`playback.read`、`playback.control`、`filesystem.data`、`visualizer.mode`、`visualizer.background`、`visualizer.tuning`、`visualizer.animationIntensity`、`theme.write`、`net.fetch`。

- `theme.write`：主题同步与回写（`folium.theme.apply` / `release`）。宿主低于 1.10 时自动降级，主题保持本机。
- `net.fetch`：只在控制端「不接受歌词」且需要本机联网匹配时使用。优先 `folium.omni`；omni 不可用或没有结果时请求 LRCLIB，只发送歌名和歌手，不发送 token、设备名、设备 id 或语言。8 秒超时、10 分钟缓存、并发去重；失败返回空，不阻塞面板。

## 被控端（host）

- 设置 → 模组 → Folia 多端同步，或播放器右下角「Folia 多端同步」页签：二维码、6 位配对码、服务状态、在线设备、7 项权限勾选块。面板打开期间配对窗口保持开启（约每 2 秒续期）；卸载、切角色、停用即关闭。
- 二维码：`https://dl.folia-ce.cn/#v=2&h=<ip>&p=<port>&c=<6位码>&n=<name>&d=<deviceId>&r=host`。参数在 `#` 片段；旧式 `?h=&p=&c=` 链接和 `folialite://pair?` 仍兼容。端口默认 45871，被占用时在 45871..45880 顺延。
- UDP 发现应答：绑定 45870，回 `{"folia":"sync","v":2,"op":"host","proto":2,"id","name","platform","port","pairWindowOpen","allowPair"}`，只回私网/回环来源，不带配对码和 token。UDP 端口被占用时只告警，HTTP 服务不受影响。
- 权限组（默认全开）：`allowTransport`（play/pause/toggle/next/prev/seek/seekLyric/loop/like）、`allowVolume`（volume/mute）、`allowQueue`（playIndex/shuffle）、`allowLyrics`（setLyrics/clearLyrics）、`allowTheme`（setTheme）、`allowStyle`（setStyle/setBackground/setIntensity/setTuning/resetStyle/applyStyle）、`allowPair`。旧 `allowControl` 会迁移：`allowControl=false` 时六个写权限组全关；`/api/ping.allowControl = allowTransport && allowVolume && allowQueue`。
- 能力（capabilities）：`transport, seek, volume, loop, like, queuePlayIndex, queueShuffle, styleWrite, themeWrite, lyricsWrite`。权限拒绝返回 403 `{error:"permission", permission, cmd}`；未知命令或能力不支持返回 409 `{error:"unsupported", capability?, cmd}`。
- 命令执行（渲染端轮询命令队列）：
  - `setTheme`：`folium.theme.apply({light, dark})`，flat theme 的同一套配色填两侧；`isDaylight` 只回显。写入受限流（1 次/秒、20 次/分钟）；`rate-limited` 重试、`custom-preferred` 延后重试、`stopped` 放弃。被控端用户选主题或别的模组接管时结束覆盖，不抢回；`state.theme` 是屏幕上实际主题，`themeRev` 随内容变化。面板显示覆盖提示，可恢复本机主题。
  - `setLyrics`：`lyrics.transform` 钩子覆盖当前曲歌词 + `folium.lyrics.refresh()`。本机优先：切歌、手动换歌词/匹配（`lyrics.loaded` 且本机确有歌词）会清掉覆盖并恢复本机歌词；本机没有歌词（空加载）时保留覆盖。`clearLyrics` 清覆盖并 refresh。切角色、停用也清覆盖。
  - `applyStyle` 与旧命令 `setStyle/setBackground/setIntensity/setTuning({mode,patch})/resetStyle`：合并进写入器，按类限流（约 1 次/秒、20 次/分钟；无变化不写不计），写前读当前值，写后以宿主返回为准；未知模式、背景、参数或类型不符直接忽略，不整块失败；参数先切模式再写；旧式 `setTuning` 可写非当前模式；`resetStyle` 回默认参数和 normal 强度。
  - 播放、队列、音量、循环、喜欢沿用旧命令；队列最多 1000 首；SSE 保留可选。
- 本机样式、主题、歌词变化都会推 state（事件即时触发，否则 750ms 轮询）；服务端按内容比较递增 `styleRev` / `themeRev`。

## 控制端（control）

- 发现：先发 UDP 45870 探测（`255.255.255.255`、各 /24 广播、`127.0.0.1`），1.3 秒内无结果再按每个私网网卡 /24 × 45871..45880 做 HTTP 扫描兜底（认 `/api/ping` 的 `app:"folia-link"`）。按设备 id 去重，显示名称、平台、地址；列表可按设备名过滤；已配对设备点击直连。
- 配对：选中设备后输入 6 位码；或「选择二维码图片」/「粘贴图片」（jsQR 解码，`vendor/jsQR.js` 动态加载，测试可注入 `globalThis.jsQR`）；或 Ctrl+V 粘贴二维码图片/链接；或粘贴链接/6 位码到输入框。扫到二维码会自动切到控制端（停本机被控端服务）并连接；自己的码忽略；非私网地址拒绝。已存 token 时直接连接（配对窗口关闭也可）；token 按被控端持久化在 `api.storage` 的 `controlTokens`；被控端 401（token 失效/被撤销）时清本地 token 并提示重新配对。
- 轮询：`state` 约 650ms；`queue` 只在 rev 变化时整份拉；`lyrics` 只在接受歌词且 rev/曲目 key 变化时拉；拉到后回执 `/api/ack`。不接受歌词时不拉并清缓存。
- 同步开关（默认接受歌词、接受主题；两端样式同步关）：
  - 主题：接受时用 `folium.theme.apply` 跟随被控端主题（flat → light/dark 同配色），内容相同不重复写；本机选主题会被拉回并提示；关闭接受、断开、切角色、停用 → `release`；被控端换主题自动跟随；关闭接受时本机主题自由，可用按钮显式 `setTheme` 回写。
  - 两端样式：开启同步时先保存本机快照（`localStorage` 的 `folia-link:styleSnapshot:v1`，无 localStorage 时存内存），再应用被控端样式；本机没有的模式/背景跳过并提示，保留本机；参数按本机该模式的可调键校验。本机用户改样式（`origin.kind==='user'`）：`allowStyle` 且能力允许时 250ms 防抖后回传差异 `applyStyle`，等被控端 `styleRev` 变化后跟随（超时约 2.9 秒回弹）；未允许、能力不支持、本机模式被控端没有、回传被 403/409 拒绝时回弹并提示；远端变化跟随。关闭同步、断开、切角色恢复快照；停用时尽力直接恢复（被限流则保留快照，下次启动恢复）。自己写入的事件（`origin.kind==='mod'`）忽略，防止回环。
  - 歌词：接受时用被控端歌词（key 对齐当前曲）；被控端没有当前曲歌词时等约 6 秒，仍没有则本机联网匹配；被控端补到后切回。不接受时立即本机匹配：优先 `folium.omni.searchSongs/getLyrics`，按标题/歌手相似度选歌；失败或无结果用 LRCLIB 兜底。匹配结果不自动回写。
  - 显式回写：`allowLyrics && !acceptLyrics` 时显示「把本机歌词同步到被控端」；`allowTheme && !acceptTheme` 时显示「用本机主题覆盖被控端」。回写后由被控端按覆盖语义处理。
- 远程控制：播放/暂停/上一首/下一首/循环/喜欢/打乱、进度条点击 seek、音量/静音、队列点击 `playIndex`。按被控端权限与能力禁用控件；服务端仍校验并返回 403/409/401/网络错误。权限被撤时对应控件即时禁用，仍可查看。
- 面板：
  - 设置页：角色、设备名、设备搜索/选择/6 位码/二维码图片/粘贴/连接/断开、同步开关、被控端权限状态、被控端样式、主题回写、歌词回写、被控端音量、舞台状态。
  - 右下角播放器页签：远程曲目/封面/进度/播放控制/队列、样式/主题/回写、舞台投送状态。**不渲染自写歌词框**；歌词由 Folia 舞台显示。保留「重新匹配」按钮（`app.localMatchNow()`），匹配结果同时影响舞台歌词。
  - 接受歌词/接受主题/同步两端样式为小 Toggle；被控端 7 项权限与控制端只读权限为紧凑勾选块；原生设置表单保留字段。

## Stage 歌词投送

控制端连接被控端后，主进程把远程曲目和歌词推到本机 Folia 的 Stage API。电脑进入舞台（Stage）时直接显示远程歌词；面板只显示紧凑状态（歌词已送到舞台 / 曲目已送到舞台（暂无歌词）/ 舞台未开启）。

### 连接文件定位（按顺序，去重）

1. `FOLIA_STAGE_CONNECTION_FILE`：显式指定时只认它（测试/调试隔离，避免误推真实舞台）。
2. `--user-data-dir`（`process.argv`，支持 `=` 与分写形式）下的 `stage/connection.json`。
3. `require('electron').app.getPath('userData')` 下的 `stage/connection.json`（无 Electron 的 Node 环境自动跳过）。
4. `%APPDATA%/Folia/stage/connection.json`、`%APPDATA%/folia/stage/connection.json`。
5. `$XDG_RUNTIME_DIR/folia/stage.json`、`~/.config/Folia/stage/connection.json`、`~/.config/folia/stage/connection.json`、`~/Library/Application Support/Folia/stage/connection.json`。

连接文件需含 `token`，`baseUrl` 或 `port`；`baseUrl` 只接受回环地址（127.0.0.1/localhost/::1）与 http(s)。当前测试 profile：`D:/folia/.tmp-sync-e2e-profile/stage/connection.json`（Folia 以 `--user-data-dir=D:/folia/.tmp-sync-e2e-profile` 启动）。可用只读 `GET /stage/status` 验证连接（测试对真实 profile 只做这一步，不写入）。

### 行为

- 换歌、换歌词、换封面、换歌词来源（被控端 ↔ 本机匹配 ↔ 无歌词）→ `POST /stage/lyrics`（新会话）：
  `{title, artist, album, durationMs, positionMs, paused, coverUrl, lyricSource:{type:'local', lrcContent, tLrcContent?, formatHint}}`。封面只传 http(s) URL；无歌词且无标题时用兜底标题。
- 同一会话：`POST /stage/lyrics/clock` 传 `{positionMs, paused, durationMs, sessionUpdatedAt}`。暂停/恢复/拖动（漂移 >1.5 秒）立即发；播放中约每 3.2 秒纠偏；暂停时只发变化。舞台返回 409（会话被替换/清空）时下一拍重新 POST。
- 歌词格式：remote wire 歌词 → 普通 LRC（`[mm:ss.cc]`）或 enhanced LRC（有逐字时间时用 `[mm:ss.cc]<mm:ss.cc>词...`，`formatHint:'enhanced-lrc'`）；翻译生成 `tLrcContent`。单词跨整行不算逐字，仍用普通 LRC。
- 歌词来源：接受歌词时被控端歌词优先、本机匹配兜底；不接受歌词时只用本机匹配。歌词 key 必须与当前远程曲目 key 对齐。
- `acceptLyrics=false`（或接受但被控端无当前曲歌词）时，渲染端通过 RPC `stageLyrics` 把本机匹配歌词交给主进程推舞台；切角色/断开/无当前曲歌词时渲染端发 `null`。
- 接受歌词且被控端 state 说当前曲有词、但 `/api/lyrics` 还没取到时，最多等约 1.2 秒再推，避免同一首歌先推无词再推有词（舞台重载两次）。
- 断连、无曲目、切到被控端角色、停用模组 → `DELETE /stage/state`。停用模组时会在 dispose 里补一次清空。
- 失败安静降级：不抛异常；同一错误 60 秒内只记一次日志；按 `retryMs` 重试；连接文件缺失只提示一次；连接文件变化（Stage 重启/换 token）自动重连并重推；401 强制重读连接文件。
- 状态字段（`controlStatus.stage` 或 RPC `stageStatus`）：
  `{enabled, available, active, lyricLines, lyricsSource:'host'|'local'|'none', trackKey, sessionUpdatedAt, lastOkAt, lastClockAt, lastError, lastErrorAt, connectionFile}`。

## 乐观设置

- 所有设置（角色、设备名、权限组、allowPair、同步开关、端口）先在本地保存并立即回显；`section.settings.set` 同步生效，随后经 `prefs` RPC 交给主进程确认。
- 主进程 `prefs` 串行落地（快速连续修改按顺序生效），立即返回新值并带 `prefsRev`；`status` / `controlStatus` 会等当前 prefs 落完再返回，不返回旧值。
- 渲染端确认期间：用本地新值合并 status（角色、设备名、权限、allowPair、同步开关），并忽略迟到的旧 `prefsRev` 状态与旧角色，避免弹回旧值。
- 保存失败或 6 秒超时：用主进程确认值回滚本地设置并提示「设置未生效，已恢复」；确认成功不覆盖本地值。
- 只由宿主面板回写的 `pairCode` / `pairUrl` 展示字段不触发保存与同步。

## 协议（HTTP v2，兼容 v1 字段）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ping` | 公开。`{ok, app:"folia-link", product:"folia-sync", proto:2, id, name, platform, version, needsPair, allowPair, allowControl, pairWindowOpen, pairBlockedUntil, now}`；带有效 token 时 `needsPair=false`；不带码/token |
| POST | `/api/pair` | `{code, client:{id,name,platform}}`（旧 `{code}` 也收）→ `{ok, token, host:{id,name}, permissions, proto, now}`；换码；同 client.id 替换旧 token；上限 10 |
| GET | `/api/state` | 需 `x-folia-token`。字段见下 |
| GET | `/api/queue` | `{rev, index, kind, items:[{index,title,artist,key?}]}` |
| GET | `/api/lyrics` | `{rev, key, title, artist, source, lines:[{s,e,t,tr,ro,w:[{t,s,e}]}]}` |
| GET | `/api/events` | 可选 SSE |
| POST | `/api/cmd` | `{cmd, value}` → `{ok, seq}`；403/409 见上 |
| POST | `/api/ack` | `{kind:"lyrics"|"queue", rev}` → `{ok}` |
| GET | `/api/handoff` | 未实现，501 |

`GET /api/state`（v2；保留旧字段 `track/playing/state/position/duration/volume/muted/loop/liked/canLike/lyric/theme/styles`）：

```
{
  proto: 2, rev, now, stale,
  host: {id,name,platform,version},
  permissions: {allowTransport,allowVolume,allowQueue,allowLyrics,allowTheme,allowStyle,allowPair},
  capabilities: {transport,seek,volume,loop,like,queuePlayIndex,queueShuffle,styleWrite,themeWrite,lyricsWrite},
  track: {key,title,artist,album,cover,source}|null,
  playing, state, position, duration, volume, muted, loop, liked, canLike,
  theme: {name,accentColor,primaryColor,secondaryColor,backgroundColor,isDaylight,wordColors[]}|null, themeRev,
  styles: {mode, modes:[{id,label,kind,tunable?,tuningCount?}], background, backgrounds:[...], intensity, tuningValues:{}}, styleRev,
  queue: {rev,length,index,kind},
  lyrics: {rev,lines,key,title,artist,source},
  clients: {online}
}
```

- `styleRev` / `themeRev` 按内容比较（对象键排序后比较），只在内容变化时 +1。
- 旧端缺 `permissions`：`allowControl=false` → 写权限全 false，否则全 true；旧端缺 `capabilities` 时控制端按 `themeWrite/lyricsWrite=false` 保守处理。
- 发现：UDP 探测 `{"folia":"sync","v":2,"op":"probe","clientId":"..."}`（发 45870）；被控端单播回 host 包。控制端再用 `/api/ping` 核实。
- 相对 v1 的差异：pair 响应新增 `host/permissions/proto`；pair body 可带 `client`；token 记录客户端信息；403/409 结构化；新增 `setTheme/setLyrics/clearLyrics/applyStyle`；state 新增 v2 字段；二维码扩为 `#v=2&...`（旧链接仍可解析）；新增 UDP 发现。

**测试/联调环境变量**（生产不设）：`FOLIA_LINK_DISCOVERY_PORT`、`FOLIA_LINK_SCAN_HOSTS`（指定后跳过 UDP）、`FOLIA_LINK_SCAN_PORTS`、`FOLIA_LINK_AUTOSCAN=0`、`FOLIA_LINK_STAGE_DISABLE=1`（不启动 Stage 投送）、`FOLIA_LINK_STAGE_TICK_MS`、`FOLIA_LINK_STAGE_CLOCK_MS`、`FOLIA_LINK_STAGE_RETRY_MS`、`FOLIA_LINK_STAGE_REQUEST_TIMEOUT_MS`；`globalThis.__FOLIA_LINK_LYRICS_WAIT_MS__` 可缩短等待歌词窗口（仅测试）。

## 安装与使用

开发版：把整个目录放到 `folia-major/mods/folia-link/`，启动桌面版；第一次在模组面板确认。安装版：`设置 → 模组 → 从 zip 安装`（需打开社区模组开关）。交付同步到 `%APPDATA%/Folia/mods/folia-link` 与 `%APPDATA%/folia/mods/folia-link` 由集成步骤负责。

1. 两台设备连同一 Wi-Fi。被控端：设置 → 模组 → Folia 多端同步，角色为「被控端」，保持面板打开（配对窗口才开），显示二维码/6 位码。
2. 控制端：角色切到「控制端」→「搜索设备」→ 点选设备 → 输入 6 位码；或「选择二维码图片」/Ctrl+V 粘贴二维码图片（自动切到控制端并连接）；或粘贴二维码链接。
3. 连上后在设置里选择同步内容（默认接受歌词、接受主题；两端样式同步关）；打开 Folia 舞台即可看到远程歌词和曲目。右下角页签看远程曲目/队列、控制播放、显式回写。
4. 被控端面板可按设备撤销、清空配对、换码、重启服务；权限被撤时控制端控件即时禁用。
5. 模组总开关用 Folia 自己的模组面板；禁用模组会停服务/客户端、清空 Stage，并尽量恢复本机主题/样式/歌词。

Windows 首次监听端口会弹防火墙提示，选「允许专用网络」。连不上先确认：同一网段、45870（UDP）/45871（或顺延端口，TCP）未被占用、防火墙放行；UDP 被拦时控制端会走 /24 HTTP 扫描兜底。

## 许可证与第三方

本项目代码以 AGPL-3.0 发布（见 `LICENSE`）。第三方库：

- `vendor/qrcode.js`：QR Code Generator for JavaScript，Kazuhiko Arase，MIT，见 `vendor/qrcode.LICENSE`。
- `vendor/jsQR.js`：jsQR 1.4.0，Apache-2.0，见 `vendor/jsQR.LICENSE`；只用于从相册/剪贴板图片解码配对二维码。

## 仓库与反馈

- 源码仓库：https://github.com/furry-maimai-fork/folia-link
- 问题反馈：https://github.com/furry-maimai-fork/folia-link/issues
- 运行截图：`preview.jpg`；流程图：`docs/flow.jpg`
- 发布：tag `v0.3.0`；`folia-link-0.3.0.zip` 见 GitHub Releases；模组市场更新见 folium-compound 的「模组更新」issue。

## 已知限制

1. 主题只同步一套配色：`folium.theme.apply` 需要 light/dark 两侧，flat theme 同时填两侧；不区分日间/夜间两套主题。`isDaylight` 仅回显。
2. PC 面板不逐项渲染参数滑条（state 的样式目录不带范围）；参数经两端样式同步、应用本机样式、`applyStyle`、旧式 `setTuning` 同步。
3. 歌词等待固定约 6 秒（无设置项；测试钩子可缩短）；等待被控端歌词的 Stage 预等待约 1.2 秒。
4. 公共歌词源只有 LRCLIB：优先同步歌词；纯文本需有时长（被控端曲目时长或候选时长）才均分兜底；不含翻译、逐字。omni 依赖宿主已登录的在线音源。
5. 舞台投送依赖 Folia Stage API：本机 Folia 需在运行并写有 Stage 连接文件。封面只传 http(s) URL；本地文件/自定义协议封面不传。Stage 歌词格式为 LRC / enhanced LRC + 翻译 LRC，不投逐字样式参数。
6. 被控端切到无歌词曲目时不会主动清服务端上一份歌词（旧协议）；控制端按 key 不符判为无当前曲歌词，等 6 秒后本机匹配。Stage 端接受歌词且 state 表示有词时会预等歌词；若 state 没有歌词信息，先推曲目、歌词到达后再重推。
7. 样式限流：每类写入 1 次/秒、20 次/分钟；窗口内被合并的中间值不落地（最新值生效）；多控制端同时改样式以被控端最后接受的为准。
8. 本机样式快照存在 `localStorage`（`folia-link:styleSnapshot:v1`）；模组被强制结束且直接恢复被限流时保留快照，下次启动恢复。没有 visualizer API 时两端样式同步退化为不生效。
9. 主题覆盖权：控制端接受主题时本机选主题会被拉回并提示；被控端用户选主题会结束覆盖且控制端跟随真实主题。`custom-preferred` 每 2.5 秒重试、`rate-limited` 每 1.2 秒重试。
10. 二维码只写 IPv4 私网/回环地址；不支持 IPv6 链路本地发现；只支持局域网直连，无公网中继/多跳。
11. 远程曲目和队列显示在面板；歌词正文由 Folia 舞台显示。不替换本机播放、不替换本机歌词。
12. `/api/handoff` 流转播放仍为 501；不提供网页界面、历史/搜索远程曲库、后台自动重连（断线后点设备或扫码可直连）。
13. 真机实测覆盖了被控端/控制端互控、权限与样式同步、悬浮窗/妙控窗、自绘确认框和简体喵文；电脑舞台歌词用真实 Folia Stage API 验证了逐行 LRC + 翻译与时钟，逐字 enhanced LRC 的观感仍取决于来源歌词与 Folia 解析，无自动化真机测试。
14. 匿名旧 token 按设备撤销需要配对时带 `client.id`（新控制端都会带）；旧匿名 token 只能清空全部或等 30 天过期。
15. Android 端（Folia-Lite 2.3.0+）样式参数由原生 `StyleSync` 统一管理，悬浮窗/妙控窗/主界面任一页面改动都会同步；旧版 Lite 仍走旧 Web 宿主代理，悬浮窗改样式不会回写。

## 结构

```
mod.json                模组声明（id/名称/版本/预览/权限/仓库）
preview.jpg             模组市场卡片预览图（真实运行截图）
docs/flow.jpg           同步流程图（README 引用）
index.cjs               主进程入口：角色切换、prefs 串行与迁移、Stage 触发、RPC、dispose
client.mjs              渲染进程入口：被控端推状态/执行命令/歌词覆盖；控制端轮询/主题样式歌词/本机匹配/面板注册/乐观设置/Stage 本机歌词上报
lib/server.cjs          被控端 HTTP v2（配对/权限/能力/state/queue/lyrics/SSE/命令/撤销/版本号）
lib/controlClient.cjs   控制端主进程客户端（发现/扫描/配对/token/轮询/命令/401）
lib/stagePush.cjs       Stage API 投送（连接发现、LRC/enhanced LRC、会话/时钟/清空、重试与日志节流）
lib/discovery.cjs       UDP 45870 应答器与探测/回包编解码
lib/pairLink.cjs        二维码链接生成/解析与私网校验
lib/netInfo.cjs         局域网 IPv4、私网判断、广播地址、/24 扫描主机表
lib/qrSvg.cjs           二维码 SVG（vendor/qrcode.js）
lib/styleSync.mjs       样式写入器（合并/限流/重试/参数校验）+ 远端样式 patch + 快照
lib/themeSync.mjs       flat→DualThemeInput、当前主题读取、主题覆盖控制器
lib/lyricsMatch.mjs     本机歌词匹配（omni 优先、LRCLIB 兜底、LRC/纯文本解析、缓存/超时）
lib/qrImage.mjs         二维码图片解码（jsQR 动态加载 + 像素解码纯函数）
lib/ui.mjs              面板控件（滑动 Toggle、分段选择、下拉、权限行、格式）
lib/hostPanel.mjs       被控端面板
lib/controlPanel.mjs    控制端面板（设置页 + 播放器页签）
lib/panels.mjs          面板外壳（按角色挂载/重建）
locales/*.json          5 语言（zh-CN / zh-TW / en / in / vi），230 键
vendor/qrcode.js        二维码编码器（MIT）
vendor/jsQR.js          jsQR 解码器（运行时动态加载）
test/jsQR.js            测试用 jsQR 副本
test/                   无头测试（见下）
```

## 测试

全部无头（不启 Electron、不联网；只用本地回环 HTTP/UDP 与临时假 Stage）：

```bash
node test/server.test.cjs        # 被控端 HTTP：v1 兼容 + v2 ping/pair/多客户端/按设备撤销/权限 403/能力 409/state 版本/命令/二维码
node test/main-harness.cjs       # index.cjs：rpc、端口搬迁、旧 allowControl 迁移、角色切换、控制端发现/配对/轮询/命令/回写、dispose（Stage 关闭）
node test/control.test.cjs       # 控制端客户端：UDP 发现/HTTP 兜底/配对/token/401 重配/acceptLyrics/命令/权限能力/链接解析/自己的码忽略
node test/panel.test.cjs         # jsdom 面板（由 UI 部分维护）：被控端面板 + 控制端面板 + 角色切换 + 兼容性
node test/sync.test.cjs          # 纯逻辑：样式合并/限流/快照、主题 retry/release、LRC/匹配/兜底/缓存/超时、QR 像素解码、链接
node test/control-sync.test.cjs  # 渲染端编排：接受主题样式歌词、本机匹配、回写、被控端 setLyrics/setTheme/applyStyle/setTuning、乐观设置回滚、Stage 本机歌词上报
node test/stage.test.cjs         # Stage 投送：连接文件定位（显式/--user-data-dir/electron/APPDATA）、LRC/enhanced LRC、会话/时钟/清空/409/500/连接缺失、index 端到端与 prefs 串行新值
```

`test/panel.test.cjs` 依赖 `D:/folia/folia-major/node_modules/jsdom`。测试用环境变量缩短发现、时钟、歌词等待窗口；生产默认值不变。`test/stage.test.cjs` 只对真实测试 profile 做只读 `GET /stage/status`，写入路径全部走临时假 Stage（127.0.0.1 随机端口），不覆盖用户正在看的 Folia 舞台内容。
