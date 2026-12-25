# 拾墨 1.2

给个人使用的本地写作台。使用方式见 [使用说明](使用说明.txt)，版本变更见 [更新日志](CHANGELOG.md)。预览图来自独立测试库，正式书库初始为空。

## 立即开始

在 [Releases](https://github.com/Jius99/InkDesk/releases) 下载 Windows 便携包或 Android APK。Windows 完整解压后双击「拾墨.exe」。从旧版升级前，请从托盘退出旧程序。安卓可以保留原数据覆盖安装。

1.2 版在原有离线灵感、章节、人物、设定、时间线与全库搜索基础上，新增五大创作工坊模块，全部支持桌面与安卓端同步及本机 MCP 读写：
- **卷章场景树**：支持「分卷 → 章节 → 场景」三级折叠大纲、分卷纲要、场景 POV/地点/冲突/状态标记、自动汇总字数与拼书导出。
- **无限故事画布**：兼容开放格式 [JSON Canvas 1.0](https://jsoncanvas.org/)，支持自由平移缩放、文本卡、分组框、书库记录引用卡、因果连线以及标准 `.canvas` 导入导出。
- **人物关系图**：交互式 SVG 人物网络画布，支持拖拽定位、阵营分组着色、单向/双向/无向实虚线关系、点击高亮邻接网络、自动排布与 SVG 导出。
- **伏笔追踪**：记录伏笔状态（未回收 / 推进中 / 已回收 / 已废弃）、重要度、埋设与回收章节跳转、推进线索时间轴及看板提醒。
- **跨书共享世界观**：创建独立共享世界观供多部作品绑定，一键跨书共享设定、人物、关系图、时间线、伏笔与画布。

### 本机 MCP

Windows 端共提供 **88 个工具**，也可用 `--read-only` 仅开放 **34 个查询工具**。打开「同步与备份 → Agent 接口」复制本机配置，详见 [MCP 接入和工具列表](MCP.md)。应用没有内置模型、AI 生成按钮或模型密钥。Agent 的网络请求取决于你使用的外部客户端。

## GitHub 选型记录

| 项目 | 可以借鉴的部分 | 本次取舍 |
| --- | --- | --- |
| [Hammer](https://github.com/Darkrock-Studios/hammer-editor) · MIT | 安卓、Windows 等多平台使用本地文件，可选自建同步服务 | 采用离线记录和联网合并的思路。本机托盘程序直接提供同步服务，不要求你单独部署服务器。 |
| [Author](https://github.com/YuanShiJiLoong/author/blob/main/README.zh.md) · AGPL-3.0 | 中文长篇创作、章节和资料分区、桌面临时局域网传输 | 首版重点放在手机灵感收集和两端来回整理，无需云账号。 |
| [Tinta](https://github.com/whitealyan/tinta) · MIT | 浏览器内组织场景、世界观和时间线，支持离线与备份 | 两端共用编辑界面。已保存的书稿分别落到手机应用文件和电脑用户数据目录。 |
| [JSON Canvas](https://github.com/obsidianmd/jsoncanvas) · MIT | 开放的无限画布数据结构（`nodes` / `edges` / 分组与配色预设） | 直接采用 JSON Canvas 1.0 数据规范实现「无限故事画布」，支持标准 `.canvas` 文件导入导出并与 Obsidian 等生态互通。 |
| [NovelGraph](https://github.com/GargantuaZ/NovelGraph) · MIT | 小说人物关系无边界画布、阵营着色、多向实虚线与邻接高亮 | 保留拾墨「零前端构建 + 离线 WebView APK」约束，以纯原生 JS + SVG 独立实现人物关系图。 |
| [MoShen 墨参](https://github.com/M1r0er/moshen) · MIT | 个人本地优先写作台，把伏笔追踪、关系星图与资料整理交给 Agent 而不代笔 | 保持不内置 AI 模型与密钥的原则，将伏笔追踪、关系图、世界观、画布和场景树全部开放为本机 MCP 工具。 |
| [Kindling](https://github.com/smith-and-web/kindling) · MIT & [51mazi](https://github.com/xiaoshengxianjun/51mazi) · MIT | 卷-章-场景树状大纲、关系图谱与多书共享设定集交互 | 保持现有 `version: 1` 统一记录与离线冲突合并模型，平滑扩展 6 类工坊记录与可选 `meta` 字段。 |

功能设计参考以上项目的公开说明。写作、同步与启动器代码独立实现。界面图标来自 Lucide，许可见 [THIRD-PARTY.txt](web/THIRD-PARTY.txt)。便携版附带 Node.js 及其授权文件。

## 开发和打包

- `web/` 为两端共用的 HTML、CSS、JavaScript，不需要前端构建或外部 CDN。
- `server.js`、`merge.js`、`certificate.ps1` 为 Windows 本地服务。使用 Node.js 24 x64，Windows PowerShell 5.1 和 .NET Framework 4.8。在本目录运行 `node server.js` 后访问 http://127.0.0.1:43761/ 。打包运行时由托盘程序负责启动和关闭服务。
- `launcher/build.ps1` 用系统 C# 编译器重建 Windows 启动器。
- `android/build.ps1` 用 JDK 17、Android SDK 35 和 build-tools 35.0.1 构建并验证 APK。支持指定 `-JdkHome` 及 `-SdkRoot`。
- **保管好 android/.private 下的签名文件和密码**。更新 APK 时需要沿用这套密钥和应用 ID 并递增版本号。请勿公开签名目录。构建缓存、签名文件、实际书库和设备配对信息都不包含在分发包中。
- 运行 `pwsh -File ./package.ps1` 将已构建的程序及运行时汇总到仓库上一级的 outputs 目录，并创建便携 ZIP。

## 同步约定

电脑默认只运行本机写作服务。手动开启局域网后，手机经 HTTPS 访问 43762。电脑生成私有证书，手机首次申请时不发书稿。配对码由证书指纹和一次申请的随机令牌共同生成，用户在两端确认后才开始同步。手机验证配对证书，电脑检查令牌。仅支持一对一，设备间传输全书库。备份和设备本地文件均为明文。

记录使用独立 ID、当前版本 rev 和最后共同版本 base。同步时提交有变化的记录，服务端返回有变动的整库。两个设备有并发修改时生成可恢复的冲突副本。回收站采用软删除。书库的 JSON 体积上限为 48 MB，实际可用容量也受手机内存和剩余存储空间影响。

## 验证

从本目录运行 `node --test "tests/*.test.js"`。界面测试需要 Playwright 和 Chrome，端口测试仅绑定本机回环地址，使用临时书库。手机界面测试模拟 Android 桥接接口，不能替代实际手机上的 Wi-Fi、系统分享面板和后台调度验证。
