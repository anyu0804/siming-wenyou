<p align="center">
  <img src="packages/desktop/build/icon.svg" alt="司命（Siming）书卷落笔风图标" width="120" height="120">
</p>
<h1 align="center">司命·文游（Siming Wenyou）</h1>
<p align="center">
  面向国策推演、历史架空与跑团主持 / 参谋的独立桌面 Agent 工作台。<br>
  将多群抓取建档、内置离线 Pixi 动态沙盘、宋体自然段原生国策书案与三层记忆融为一体。
</p>
<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/anyu0804/siming-wenyou?style=flat-square" alt="License"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/releases"><img src="https://img.shields.io/github/v/release/anyu0804/siming-wenyou?style=flat-square" alt="Release"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/ci.yml?label=CI&style=flat-square" alt="CI"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/wenyou-release.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/wenyou-release.yml?label=Release%20Build&style=flat-square" alt="Release Build"></a>
  <img src="https://img.shields.io/badge/version-v0.3.5-C83E37?style=flat-square" alt="Version v0.3.5">
  <img src="https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=nodedotjs&style=flat-square" alt="Node >=22.19">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square" alt="Windows | macOS | Linux">
</p>
<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

---

## 为什么做「司命（Siming）」？

长周期国策推演与架空历史文游常常陷入两难：纯手工维护 Word/表格与静态涂色图，几十回合后极易因查旧账过劳与时间线穿帮崩局；直接用裸大模型聊天，又容易遗忘前轮裁定、凭空造兵或与真实群聊史料脱节。

**司命（Siming）** 在 [`Jaxton07/percho`](https://github.com/Jaxton07/percho)（MIT 开源底座）与 [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（Pi SDK）之上深度重构，以本地文件 Vault 为确定性真相源，将多群史料、国策起草与动态沙盘汇入同一工作台：

- **抓群直建档案与设定/编年史只读速览**：Agent 拉取群聊与国策记录后可直接读写维护 `01-设定与国力实册/`、`04-编年史与条约/` 与 `manifest.json`，关键史实附带可点击 `[sourceId]` 溯源；右侧工作台提供「设定与编年史」只读速览页签，对话同时随时核查档案正文。
- **内置离线 Pixi 动态推演沙盘与 FMG `.map` 解析**：通过 `wenyou-sandbox://` 特权协议（亦兼容本机与局域网 `http(s)` 宿主源）零外网直载 Pixi.js 8 沙盘，按工作区哈希物理隔离 IndexedDB 彻底杜绝多世界串档；兼容 FMG v1.108 / 1.139 / 1.154 `.map`（含多行 `<svg>` 与高程行）及静态图片六角格建区，支持政权/省份涂刷联动城池归属、ORBAT 编队树、兵力防双算统计、团级战役展开与独立野战窗口、以及双期态势图单图/双屏/卷帘对比。
- **手写自然段宋体原生 `.docx` 国策书案**：随包写作规范引导 Agent 输出平实自然段国策书案；通过零外部依赖原生 OpenXML 生成器直接输出居中标题、标准宋体自然段与原生编号的 `.docx` 文档（默认文档作者留空，支持按需传入 `author`），右侧国策书案面板提供宋体纸面只读预览与 `.docx` 另存为。
- **Windows NTQQ 零拷贝只读 VFS + 全平台离线群聊导入**：
  - **Windows（新版 NTQQ 9.9+）**：内置零第三方依赖的页级只读 SQLCipher VFS（Win32 CNG `bcrypt.dll` 硬件加速）与一键密钥提取，**绝不锁死、绝不修改** QQ 加密源库；支持自动发现迁往 D/E 盘等非 C 盘的 QQ 聊天目录及手选任意层级文件夹自动下钻定位，完整兼容双号段 `rowid` 损坏降级、本机发言（`40030=0`）读取与最高 20,000 条/群长程传话溯源；
  - **老版 PC QQ / TIM（`Msg3.0.db`）与 macOS / Linux**：无需提取密钥，直接将 QQ「消息管理器」导出的 `.txt` / `.json` 聊天记录放入世界目录 `00-群聊收集/` 即可离线解析入库（自动识别 GBK / UTF-8 / UTF-16 编码零乱码，0 Token 入库；macOS / Linux 高级用户亦可导入 `key_map.json` 启用原生 CommonCrypto / OpenSSL 只读 VFS）；
  - 全平台共享 **L0 原始证据库 + 增量双游标防重报 → L1 三段式局势简报与跨群滚动台账（未定案草案标注 `[未定案草案]`）→ L2 设定实册与编年史**三层记忆架构，支持原文上下文一键溯源。
- **BYOK / OAuth 订阅 / MCP 多通道引擎**：继承 Pi SDK 与 Percho 底座的实用能力——支持 Anthropic、OpenAI、Gemini、DeepSeek 等 API Key（BYOK）、自定义中转站 Base URL、应用内 OAuth 订阅登录、MCP 工具扩展、用户自定义 `.md` 子代理与上下文蒸发；独立用户数据沿用 `~/.wenyou-pro/agent/` 目录确保升级零数据丢失。

---

## 下载与安装

GitHub [Releases](https://github.com/anyu0804/siming-wenyou/releases) 自动预编译并发布 **Windows (x64)** 与 **macOS (Apple Silicon / Intel)** 安装包及校验清单（维护者：**安钰**，每次发布均附带 `SHA256SUMS` 校验清单）；**Linux (x64 `.AppImage`)** 支持通过仓库内置打包配置按需从源码构建与验包。

| 平台 | 分发产物命名 | 发布方式 | 说明 |
| --- | --- | --- | --- |
| Windows (x64 安装版) | `Siming-Setup-<version>-x64.exe` | GitHub Releases 自动预编译 | NSIS 向导安装器，自动创建桌面「司命」快捷方式，内置嵌入式 Python 与 NTQQ 只读 VFS |
| Windows (x64 绿色便携版) | `Siming-Portable-<version>-x64.zip` | GitHub Releases 自动预编译 | 请先完整解压到普通文件夹，再双击 `Siming.exe` 运行 |
| macOS (Apple Silicon M1–M4) | `Siming-<version>-mac-arm64.dmg` | GitHub Releases 自动预编译 | 同时提供 `.zip` 归档；推荐离线导入群聊 |
| macOS (Intel) | `Siming-<version>-mac-x64.dmg` | GitHub Releases 自动预编译 | 同时提供 `.zip` 归档；推荐离线导入群聊 |
| Linux (x64) | `Siming-<version>-linux-x86_64.AppImage` | 仓库按需源码构建验证 | GitHub Releases 默认不附带；可在 Linux 宿主机执行 `node scripts/wenyou-release/build-installer.mjs --platform linux` 与 `verify-package.mjs --platform linux` 构建并验包（Ubuntu 22.04+/24.04+ 需 `libfuse2`） |

> **首次启动放行指引（离线优先）**
>
> - **macOS（ad-hoc 临时签名，未走 Apple 公证）**：将 `Siming.app` 拖入「应用程序」后，首次打开若被 Gatekeeper 拦截，请在 **系统设置 → 隐私与安全性 → 安全性** 点击**「仍要打开」**，或在终端执行：
>   ```bash
>   xattr -cr "/Applications/Siming.app"
>   ```
> - **Windows**：若出现 SmartScreen 提示，点击**「更多信息」→「仍要运行」**即可；绿色便携包请务必先完整解压再双击 `Siming.exe`，切勿在压缩软件内直接双击。
> - **Linux（按需自建 AppImage）**：首次运行前执行 `chmod +x Siming-<version>-linux-x86_64.AppImage`。
> - 独立分发包默认离线优先，Windows / macOS 升级可直接前往 [Releases](https://github.com/anyu0804/siming-wenyou/releases) 下载新版并核对 `SHA256SUMS`。

### 小白防踩坑与运行环境须知（免装 Python / 免装 Git）

- **免装 Python / 免装 Git**：Windows 安装版与绿色便携版开箱即用，日常游玩、本机 QQ 只读抓群、生成宋体国策 `.docx` 与使用离线动态沙盘，**均无需安装 Python，也无需安装 Git**（默认轻量省流模式亦不联网拉取外部命令行搜索组件，无代理网络环境同样流畅运行）。仅使用左下角**「Git 分支切换」**或源码二次开发时才需安装 Git。
- **绿色便携包先解压再运行**：下载 `Siming-Portable-<version>-x64.zip` 后请先完整解压到普通磁盘目录（如 `D:\司命\`），再双击 `Siming.exe`。
- **老版 PC QQ / TIM 与非 C 盘 QQ 目录**：「一键提取密钥」仅适用于新版 NT 架构电脑版 QQ（9.9+），已支持自动探测迁移到 D/E 盘的数据目录及手选任意层级文件夹下钻定位；若使用老版架构 QQ / TIM（本地库为 `Msg3.0.db` / `Msg2.0.db`），直接在 QQ「消息管理器」右键群聊导出 `.txt` 放入世界目录 `00-群聊收集/` 即可（支持 GBK / UTF-8 / UTF-16 自动识别，0 Token 入库）。
- **杀软误报 / 管理员权限 / 缺运行库**：若杀软误隔离 `qq_dump_db.exe` 请在隔离区恢复并加白；若 QQ 以「管理员身份」运行，提取密钥时右键 `Siming.exe` 选「以管理员身份运行」提取一次即可；极少数精简版 Windows 若报缺 `msvcp140.dll`，安装微软官方 Visual C++ 2015-2022 Redistributable (x64) 即可。

---

## 开发与架构

前置环境：**Node.js >= 22.19**。国内如遇 Electron 二进制下载缓慢，可先设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

```bash
npm install
npm run dev
```

仓库采用 monorepo 结构，包含四大核心工程包：`packages/shared`（IPC 与文游领域契约）、`packages/backend`（唯一导入 Pi SDK 的后端与文游服务）、`packages/desktop`（Electron + React 19 + Tailwind 4 + Zustand 桌面工作台）以及 `packages/pixi-sandbox`（内置离线 Pixi.js 8 动态战略沙盘）。

提交前推荐运行核心本地门禁：

```bash
npm run check:paths   # 防开盒与本机绝对路径脱敏硬门禁
npm run repo:guard    # 云端防锁死工作流与规则静态校验
npm run typecheck     # 全工作区 TypeScript 严格类型检查
npm run test          # 发布门禁与全工作区单元测试
```

### 核心文档索引

- **[DIRECTORY_INDEX.md](DIRECTORY_INDEX.md)** —— 全仓目录总览、四大包源码级索引、发布工具链与 Vault 标准目录结构
- **[docs/INDEX.md](docs/INDEX.md)** —— 研发专题导航、文游工作台代码入口与底座子系统指南
- **[ACCEPTANCE.md](ACCEPTANCE.md)** —— 特权协议安全、沙盘防串档、地图契约与跨平台排障验收标准
- **[CONTRIBUTING.md](CONTRIBUTING.md)** —— 参与贡献规范、PR 检查清单与发版指南
- **[SECURITY.md](SECURITY.md)** —— 安全漏洞私密披露、凭据与 Vault 隐私隔离策略

---

## 致谢与声明

- 本项目（**司命 / Siming**，维护与整理：**安钰**）基于上游开源项目 **[`Jaxton07/percho`](https://github.com/Jaxton07/percho)**（MIT License）深度定制演进，完整保留其原始 [LICENSE](LICENSE) 版权声明并致以诚挚感谢。
- 核心 Agent 执行引擎由 **[`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)**（Pi SDK）驱动；本项目为独立社区衍生工程，并非 Pi 团队（earendil-works）官方出品。
- 内置战略沙盘基于 Pixi.js 8 构建，并兼容 Azgaar Fantasy Map Generator（`.map`）格式规范。

## License

[MIT](LICENSE)
