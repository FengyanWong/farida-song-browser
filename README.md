# 法里达 · 歌切收藏

轻量的哔哩哔哩歌切收藏工具。中文深色界面，显示封面、标题、UP 主和上传时间；点击标题即可在页面内播放，也可打开原视频。

**[下载 Windows / macOS 通用 ZIP v0.0.7](https://github.com/FengyanWong/farida-song-browser/releases/download/v0.0.7/FaridaSongBrowser-0.0.7.zip)** · [全部下载与更新说明](https://github.com/FengyanWong/farida-song-browser/releases/latest)

## 开始使用

1. 安装 Python 3.11 或更新版本（推荐 3.12），将整个 ZIP 解压到可写的文件夹。
2. Windows 双击 `Start Farida.cmd`，macOS 双击 `Start Farida.command`。首次启动会联网安装依赖，然后在默认浏览器中打开。运行期间保持终端窗口打开。
3. 首次用哔哩哔哩手机 App 扫码登录。之后有效登录会自动使用，每次启动更新一次来源。
4. 搜索歌名并播放，或勾选歌曲建立自己的歌单。退出时点击右上角账号菜单 → **退出应用**。

关闭最后一个应用标签页后约 5 秒自动退出。刷新页面、切换标签页不会退出；再次双击启动脚本即可重新打开。

## 源码版 v0.0.26

- **找歌**　按歌名、UP 主、BV 号或分 P 链接搜索。可按上传日期筛选、合并同歌版本，也可跨页勾选歌曲。
- **播放**　支持自建歌单、随机、循环和继续上次播放。歌单可拖动排序，也可复制或粘贴 B 站链接。
- **采集与备份**　在「采集来源」编辑来源或继续中断的任务。在右上角账号菜单查看应用版本、备份和恢复本机数据。
- **Frida**　默认小伙伴支持更换 v1 / v2 精灵图，可隐藏或关闭动画。

## 目录与来源

随附目录有 **1,037 个已收录片段**，共 1,286 条候选片段、1,077 个不同 BV 链接。[目录详情](data/README.md)

默认采集离落、CLANNADOR、阿见、稻草仁尔的投稿，以及同时带有「法里达」「直播切片」标签的视频。启用整理歌单时，更新会先读取 **CLANNADOR** 的公开索引，再按顺序查 B 站视频。来源卡片的「查看待补全链接」可打开索引中尚无本机视频资料的条目。[小法的歌单](https://fareeda.songlist.cc/)

GitHub 提供程序和随附的公开目录。之后采集的链接、歌单和收藏保存在本机。Windows 的数据目录是 `%LOCALAPPDATA%\FaridaSongBrowser`，macOS 默认使用 `~/.local/share/farida-song-browser`。从 Windows v0.0.6 升级时，先在旧版账号菜单中选择「退出应用」，将 v0.0.7 ZIP 完整解压到新文件夹，再双击里面的 `Start Farida.cmd`。原有的收藏、备注和歌单会自动载入。如需备份，可在退出应用后复制数据目录。

## 更多

[使用说明](使用说明.txt) · [开发与打包](docs/development.md) · [第三方署名](THIRD_PARTY_NOTICES.md)

开源许可：[GNU GPL 3.0 only](LICENSE)。
