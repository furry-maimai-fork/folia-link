# Folia Link（Folia 联动）

把 Folia 桌面版正在放的东西推给手机 App：手机上就是平时那套界面，歌词、进度条、队列页全都照旧，
只不过数据是从电脑来的——相当于电脑变成一个「被监听的播放器」。只走局域网，不出公网。

**安全边界**：服务绑在 `0.0.0.0` 上（多网卡/热点切换都能用），但请求入口只接受私有网段和回环地址
（10/8、172.16/12、192.168/16、169.254/16、127/8、fc00::/7、fe80::/10），公网 IP 直接 403；
`/api/pair` 只在电脑上的设置面板打开时开放（15 分钟窗口），连续猜错 5 次会立刻换码并暂停配对 1 分钟。

**没有网页界面。** 这个模组只提供 JSON 接口，显示和操作全在 Folia Lite 里。

## 现在能做什么

- 曲目与进度：标题、歌手、播放态、位置（手机本地外推，不等推送）
- 歌词：电脑把屏幕上那份（含逐字时间、翻译）整份发给手机，手机收到后回执；丢包自动重推，手机 6 秒没收到会自己兜底
- 进度条：在原版播放页/墙面上拖动，松手把 `seek` 发给电脑
- 控制：播放/暂停、上一首、下一首、打乱、静音、音量
- 队列：完整队列（最多 1000 首），在 App 的「队列」页里，点一条直接让电脑播那首
- 电脑样式：所有歌词样式、背景（含模组提供的）连同当前选择一起推给手机；手机「设置」页最上面的歌词样式/背景行就是电脑的，和电脑播放页同一套控件
- 配对：6 位码 + 一条 https 二维码链接（App 扫了直连，浏览器扫了进下载页）；一个码只能配一台手机、配对成功立刻换码；token 30 天。配对窗口只在电脑设置面板打开时开放
- 权限：可以单开关掉「允许手机控制」（只剩看），或关掉「允许新配对」

## 装

开发版（源码树）：把整个目录放到 `folia-major/mods/folia-link/`，启动桌面版；
第一次会在模组面板要求确认一次（绑定文件内容摘要，之后改文件不再问）。

安装版：`设置 → 模组 → 从 zip 安装`，需要先打开「社区模组」开关。

## 用

**手机要先装 Folia Lite（安卓）**：<https://dl.folia-ce.cn>。

电脑上的二维码只编一条链接，两种归宿：

```
https://dl.folia-ce.cn/#h=<局域网IP>&p=<端口>&c=<6 位配对码>&n=<电脑名>
```

参数放在 `#` 片段里，浏览器打开下载页时不会把局域网 IP、配对码和电脑名发给网站服务器。
旧的 `?h=…` 链接手机端也还认。

- **手机上装了 App**：App Link 直接打开 App，用参数里的地址和配对码自动连上，不用手输。
- **没装 App**（或者 App Link 还没验证）：浏览器打开这条链接，看到的就是下载页。

1. 桌面版 `设置 → 模组 → Folia 联动（局域网）`，面板上有二维码和 6 位配对码
2. 手机扫这张码；没装就先在打开的下载页装好，再扫一次——**扫描时电脑上的面板要开着**，配对窗口跟着面板开关
3. 连上后设置里显示「已连接」，回到播放页就是原版界面：歌词、进度、队列都跟着电脑走

没走 App Link 时（下面「验证」一节的文件没放）Android 会弹「用什么打开」，选 Folia Lite 即可。

**模组的总开关用 Folia 自己的模组面板**：禁用模组就不会启动服务；面板里只剩两个权限开关
（允许手机控制、允许新的手机配对）和端口。

Windows 第一次监听端口会弹防火墙提示，选「允许专用网络」。如果连不上，先确认：
电脑的 `45871` 没被占用、手机和电脑在同一网段、防火墙放行了。

## 结构

```
mod.json           模组声明（permissions: playback.read / playback.control / filesystem.data / visualizer.mode / visualizer.background）
index.cjs          主进程入口：起服务、转发快照与队列、排队命令
client.mjs         渲染进程入口：读播放状态做快照、读完整队列、执行命令、画设置面板
lib/server.cjs     局域网 HTTP 服务（配对 / 状态 / 队列 / SSE / 命令 / 配对链接）
lib/netInfo.cjs    挑局域网 IPv4（多网卡时优先家里的网段）
lib/qrSvg.cjs      二维码（vendor/qrcode.js，MIT）
vendor/qrcode.js   Kazuhiko Arase 的纯 JS 编码器，单文件，无依赖
test/              无头测试：服务端、主进程入口、设置面板
```

## 协议（App ↔ 电脑）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ping` | 要不要配对、有没有开控制权 |
| POST | `/api/pair` | `{code}` → `{token}`；配对成功即换码 |
| GET | `/api/state` | 当前快照（曲目/进度/播放态 + 队列版本号 + 电脑样式列表），需要 `x-folia-token` |
| GET | `/api/queue` | 完整队列 `{rev, index, kind, items[{index,title,artist}]}` |
| GET | `/api/events` | 快照的 SSE 流（可选，App 现在用轮询） |
| POST | `/api/cmd` | `{cmd, value}`，进队列等客户端取走 |
| GET | `/api/handoff` | 流转播放（未实现，先回 501） |

命令：`play` `pause` `toggle` `next` `prev` `seek` `seekLyric` `mute` `volume` `playIndex` `shuffle` `like` `loop` `setStyle` `setBackground`。

状态由渲染进程每 750ms 通过 `rpc.call('state', snapshot)` 推给主进程；队列只在
`version`/`currentIndex`/条数变化时整份推一次（`rpc.call('queue', …)`），App 打开队列页才取。
App 下发的命令由渲染进程每 300ms 用 `rpc.call('commands', since)` 取走执行。
这样主进程不需要有办法主动调渲染进程，老宿主也能跑。

## 测试

```bash
node test/server.test.cjs     # 服务端：配对/401/状态/完整队列/SSE/命令 + 下载二维码回读
node test/main-harness.cjs    # 假 api 跑 index.cjs：rpc、队列、设置、开关、端口搬迁、dispose
node test/panel.test.cjs      # jsdom 挂设置面板：三步引导、下载二维码、6 位码、开关
```

`test/jsQR.js` 只给测试用，不随模组加载。
