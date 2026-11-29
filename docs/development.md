# 开发与打包

应用使用 Python、FastAPI、HTTPX 和 SQLite，前端为原生 HTML / CSS / JavaScript，无需前端构建。

## 从源码运行

建议使用 Python 3.12。启动脚本需要 Python 3.11 或更新版本。在 Windows 打开 `Start Farida.cmd`，在 macOS 打开 `Start Farida.command`，也可手动创建开发环境：

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -X utf8 -m pip install -r requirements-dev.txt
.\.venv\Scripts\python.exe -X utf8 -m pytest -q
.\.venv\Scripts\python.exe -X utf8 run.py
```

Linux / macOS 使用 `python3` 和 `.venv/bin/python`。测试使用离线数据，不需要哔哩哔哩登录。
ZIP 启动后会保留终端窗口。关闭最后一个应用标签页约 5 秒后自动退出，也可从账号菜单或登录界面选择「退出应用」。
每个页面通过同源 WebSocket 保持连接，不使用后台标签页定时心跳。刷新和页面恢复会重新连接，退出时沿用正常采集清理流程。

应用只监听 `127.0.0.1`，默认端口为 8765；端口被占用时自动选择并记住其他端口。
可用 `--port` 指定端口，`--data-dir` 指定独立数据目录，`--no-browser` 不打开浏览器，
`--no-startup-scan` 暂停该次启动的自动采集。后者仍要求验证登录。
普通启动在 60 秒内没有页面连接时会退出；`--no-browser` 允许没有页面的维护操作，但首次打开页面后，最后一个页面关闭仍会自动退出。

配置示例见 [`config.example.env`](../config.example.env)，该文件不会自动加载。
数据目录默认为 Windows 的 `%LOCALAPPDATA%\FaridaSongBrowser`，或其他系统的
`$XDG_DATA_HOME/farida-song-browser`（未设置时为 `~/.local/share/farida-song-browser`）。
启动脚本的终端窗口会显示诊断信息。备份前先退出应用，再复制整个数据目录。

## 播放与本地歌单

`/api/play-queue` 按当前筛选与排序返回完整本地目录，不受界面分页限制。自建歌单及歌曲顺序保存在 SQLite 的
`playlists` / `playlist_items` 表；它们不包含在公开目录导出或发行包中。

播放器使用原生 `<video>`，在实际 `ended` 事件后切换下一段或下一首，不按歌曲时长倒计时。
只有当前歌曲会请求播放信息；取消过时请求，遇到限流暂停队列。暂不支持的格式保留打开原视频入口。
临时连接故障最多自动刷新一次播放地址，并恢复当前分段与位置；手动重试也保留进度。
开启「跳过失效」后只跳过已确认不可用或不支持的歌曲；整队列不可用时停止，避免循环请求。
媒体错误分类通过本地 `/api/playback/status/{key}` 查询，不额外请求哔哩哔哩。
`backend/farida/playback.py` 通过已登录账号获取 MP4 播放信息；Cookie 只发送给 Bilibili API。
浏览器只接收临时本机媒体地址。后端验证 CDN 主机、转发单段 Range 请求，并在内存中流式传输，
不保存视频文件、不向 CDN 发送账号 Cookie。退出或切换账号会撤销本机播放地址。

`scripts/playback_browser_qa.cjs` 使用 Playwright 与 Edge，在独立数据目录中生成短测试视频，模拟播放接口并验证真实结束事件。
第一个参数可指定 Playwright 包路径，第二个参数可指定最终 EXE；不传 EXE 时测试源码启动器。

## 本机设置与备份

`playback_state` 保存队列与偏好，`playback_progress` 记录当前播放位置。读取进度和导出备份时合并两者。
最近播放按歌曲去重，保留最近 100 首，只在浏览器实际开始播放后记录。
迷你播放条复用同一个视频元素，出现与收起均不会重新请求媒体或创建第二路声音。
歌单拖动使用原列表索引，筛选时也保留隐藏歌曲；原有上下移按钮仍可使用。

手动 JSON 备份格式 v2 包含最近播放，兼容恢复不含历史记录的 v1 文件。
恢复前会生成恢复副本；不包含登录凭据。自动每日备份尚未启用。

## 构建通用 ZIP

在仓库根目录中运行 `python scripts/build_portable.py`。生成的 ZIP 和 SHA-256 校验文件位于 `release/`。
压缩包只使用仓库内的应用源码、界面、公开目录和启动文件。首次运行时，启动脚本通过 pip 安装 `requirements-lock.txt` 中的运行时依赖。

在 macOS 上运行 `python scripts/smoke_upgrade.py release/FaridaSongBrowser-0.0.7.zip` 验证解压后的启动脚本和重启。
在 Windows 上用同一脚本和 ZIP，再传入 `--old-zip` 及公开的 v0.0.6 ZIP 路径，即可用隔离目录验证旧版升级。
每个正式版本的源码由同名 Git 标签标识。

## 排查接口问题

单独运行实时诊断会访问哔哩哔哩，结果保存在 `.local/live-diagnostics.json`；遇到访问限制会停止。
离线测试通过不代表接口在当前网络下可用。

```powershell
.\.venv\Scripts\python.exe -X utf8 scripts\diagnose.py --uid 210887872 --bvid BV1br4y1R7BP
```

[v0.0.5 验证记录](release-0.0.5-verification.md) · [v0.0.4 验证记录](release-0.0.4-verification.md) · [v0.0.2 验证记录](release-0.0.2-verification.md)
