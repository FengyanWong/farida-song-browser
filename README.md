# 法里达 · 歌切收藏

轻量的哔哩哔哩歌切收藏工具。中文深色界面，显示封面、标题、UP 主和上传时间；点击标题即可在页面内播放，也可打开原视频。

**[下载 Windows / macOS 通用 ZIP v0.0.6](https://github.com/FengyanWong/farida-song-browser/releases/download/v0.0.6/FaridaSongBrowser-0.0.6.zip)** · [全部下载与更新说明](https://github.com/FengyanWong/farida-song-browser/releases/latest)

## 开始使用

1. 安装 Python 3.11 或更新版本（推荐 3.12），将整个 ZIP 解压到可写的文件夹。若从 Windows v0.0.5 升级，先在旧版账号菜单中选择「退出应用」。
2. Windows 双击 `Start Farida.cmd`，macOS 双击 `Start Farida.command`。首次启动会联网安装依赖，然后在默认浏览器中打开。运行期间保持终端窗口打开。
3. 首次用哔哩哔哩手机 App 扫码登录。之后有效登录会自动使用，每次启动更新一次来源。
4. 搜索歌名并播放，或勾选歌曲建立自己的歌单。退出时点击右上角账号菜单 → **退出应用**。

关闭最后一个应用标签页后约 5 秒自动退出。刷新页面、切换标签页不会退出；再次双击启动脚本即可重新打开。

## 功能与来源

- **两个页面**：片段收藏、采集来源。支持搜索、筛选、收藏和 CSV 导出。
- **连续播放与歌单**：播放当前筛选下的所有歌曲，或创建、编辑本地歌单。使用已登录账号在线播放，音视频不保存为本地文件。
- **随附目录**：1,075 个视频、1,286 条片段（其中 1,037 条已收录），以及 1,077 个不同 BV 链接。[目录详情](data/README.md)
- **默认来源**：离落、CLANNADOR、阿见、稻草仁尔，以及同时带有「法里达」「直播切片」标签的视频。
- **歌单同步**：每次更新读取 [小法的歌单](https://fareeda.songlist.cc/)，感谢 **CLANNADOR** 整理。
- **Frida 小伙伴**：默认附带，支持 v1 / v2 精灵图，可隐藏或关闭动画。

Windows 继续使用 `%LOCALAPPDATA%\FaridaSongBrowser` 中的目录和收藏。macOS 默认使用 `~/.local/share/farida-song-browser`。升级保留已有数据；发行包不含个人登录信息、歌单、星标或备注。

## 更多

[使用说明](使用说明.txt) · [开发与打包](docs/development.md) · [第三方署名](THIRD_PARTY_NOTICES.md)

开源许可：[GNU GPL 3.0 only](LICENSE)。
