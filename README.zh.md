<p align="center">
  <img src="packages/desktop/build/icon.svg" alt="司命（Siming）" width="120" height="120">
</p>
<h1 align="center">司命·文游（Siming Wenyou）</h1>
<p align="center">
  给国策推演和架空文游做的桌面工作台。<br>
  全量溯源文游记录，支持群聊导入、沙盘推演和国策起草。
</p>
<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/anyu0804/siming-wenyou?style=flat-square" alt="License"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/releases"><img src="https://img.shields.io/github/v/release/anyu0804/siming-wenyou?style=flat-square" alt="Release"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/ci.yml?label=CI&style=flat-square" alt="CI"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/wenyou-release.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/wenyou-release.yml?label=Release%20Build&style=flat-square" alt="Release Build"></a>
  <img src="https://img.shields.io/badge/version-v0.5.10-C83E37?style=flat-square" alt="Version v0.5.10">
  <img src="https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=nodedotjs&style=flat-square" alt="Node >=22.19">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square" alt="Windows | macOS | Linux">
</p>
<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

---

## 为什么做司命

推演最难的不是写设定，是记账。

一局打上几十回合，哪条国策生了效，哪份战报才是定案，往往得翻半天群聊才能对上。一股脑把群聊丢给大模型，它也会把草案当定案、把不同回合的事混在一起。

司命把每局推演的记录存成本地文件。设定实册、沙盘态势和国策文书共用同一个世界目录。看到关键史实，点出处就能回到群聊原文。

官网：<https://anyu0804.cv/>

## 0.5.9 · 安全收紧、性能提速与手机伴侣页修复

- **聊天文件链接与网页抓取更安全。** 在对话里点击本地文件链接时，只允许打开当前工作目录内的文档或文件夹，自动拦截远程网络共享路径与 Windows 数据流绕过，脚本和可执行文件改为在文件管理器中定位而不直接运行。内置网页抓取改在建立连接时校验解析后的地址，防止 DNS 重绑定，同时保留代理环境兼容。
- **日常交互更顺手。** 拖动侧栏、输入搜索和启动校验不再反复触发整库状态序列化与重复读盘；本地会话目录 SQLite 改用 WAL 模式与分批事务提交；开启局域网跨设备互联后，流式消息不再每条事件全量扫描已加载会话。
- **手机伴侣页不再丢草稿。** 局域网手机端收到流式回复时改为原地更新正文，不再打断输入焦点或清空尚未发出的草稿；弱网发送期间防重复提交，解除横屏限制，并提升浅色模式下主按钮对比度。

## 0.5.8 · 直接读取 Word、Excel、PDF 和 PowerPoint

在本机会话中，点击输入框旁的「添加文档」可一次选择多份材料。也可以拖入文件，或把文件路径发给司命。选择文件只会将引用加入草稿。发送后，司命按原有文件权限在本机提取文字，并将读取结果提供给当前模型。

- Word（DOCX）保留段落、换行、表格和脚注。图片显示为占位符，有说明时附上原说明。
- Excel（XLSX）标出工作表、行号和单元格地址。PDF 与 PowerPoint（PPTX）按页标注出处。
- 长文可以分段续读，文游档案精读也能打开这四种文档。扫描件需先做 OCR。旧版 DOC、XLS、PPT 文件请先另存为对应的新格式。

## 0.5.7 · 全量溯源文游记录

在「设置 → 模型 → 本机订阅」中，可分别启用已登录的 Codex CLI 和 Antigravity CLI。两者各自默认使用 256K 上下文（256,000 tokens）。输入新的 K 值后保存，也可以恢复默认。实际容量受模型和账号限制。

订阅模式支持文字和司命工具。使用时，司命会将本轮所需的对话和工具结果交给对应的官方 CLI。登录由 CLI 管理。Gemini 接口仅做过离线验证。

## 0.5.5 · 拖入群聊记录，开局前先看消息

- 新建世界时可一次拖入多个 TXT、JSON 或 JSONL 文件，确认导入前先预览解析出的消息。QQ 直读不可用时也能从文件开局。
- 简报分别显示未报消息和本次新增消息。查看出处时可复制来源编号，阅读引用消息及上下文。
- 国策文书菜单支持切换文书、定位当前文件和导出 Word。

## 0.5.4 · 司命换新图标，国策改用思源宋体

安装包、桌面应用和手机观察页都换上了黑底白色圆弧图标。

国策书案预览和新生成的 Word 文档统一使用思源宋体（Source Han Serif SC）。请在阅读设备上安装该字体。原有国策文件保留原排版。

## 0.5.2 · 工作台排版与地图显示

窄窗口下，长模型名会自动缩短，发送按钮保留原来的大小。局势书的连续脚注随句尾换行，信箱和原文抽屉不再透出底下的内容。地图默认显示全图，设定档案目录也能直接看到摘要、纪年和回合。

打开世界，局势书、国策书案、地图沙盘和设定实册占据主视口，司命在右侧参谋栏。想长聊时，点工作台右上角的「对话为主」，下次沿用上次的布局。

- **试推一轮**　点「打开示例世界」进入沧澜纪元·河朔风云。本地副本保留后续改动。看档案、查原话、用沙盘都无需配置模型。
- **核对战报**　悬停局势书中的上标脚注查看发言人和原话，点击打开完整上下文。待裁定事项从页签旁的信箱进入。
- **调兵与标绘**　切到动态沙盘，按需展开战区、兵牌、画笔、标绘或战役。有底图但还没建战区时，先看预览，确认后再建图。
- **开新本**　先选开局来源，再设定建档方式。旧世界直接选「打开已有世界」，无需重建。

## 能做什么

### 群聊归档与溯源

导入群聊记录，整理出设定实册与编年史。悬停脚注可看原话，点开还能核对前后几句。同一个群开过多个本，也可以分开建档。

- Windows 新版电脑 QQ（9.9+）可以从本机只读同步，不修改 QQ 原数据。
- 老版 QQ、TIM 或 macOS / Linux 用户，可以导入手头已导出的群聊文件（`.txt` / `.json`），导入本身不花模型额度。

### 离线战略沙盘

断网也能看地图。可以导入 Azgaar 的 `.map` 文件，也可以在现成图片上铺六角格。改政权涂色时，城池归属会跟着更新；两期地图还能拉卷帘对照。

### 国策书案

用自然段起草国策，在书案上看纸面预览，定稿后导出使用思源宋体的 Word 文档（`.docx`）。

### 自选模型与扩展

可以接 DeepSeek、OpenAI、Gemini、Anthropic 等模型，也能填兼容的中转地址或按支持情况登录订阅，还能挂 MCP 工具。档案保存在本机；调用云模型时，本次任务用到的内容会发给你选的服务商。

## 群聊里的话，怎么写进编年史

已经定案的史实和还在讨论的草案分开存，回头查账时一眼能分清。

| 层 | 存什么 | 用来干嘛 |
| --- | --- | --- |
| L0 原始证据 | 群聊原文，记住上次读到哪里 | 下次同步从上次的位置接着读 |
| L1 局势简报 | 近期变化，按回合接着记 | 没拍板的提案标为「未定案草案」 |
| L2 设定与编年 | 已确认的裁定 | 下回合开打或起草国策前先查这份底账 |

---

## 下载与安装

安装包放在 [GitHub Releases](https://github.com/anyu0804/siming-wenyou/releases)，每个版本都附 `SHA256SUMS` 校验文件。Windows 和 macOS 有现成安装包，不用另外装 Python 或 Git；Linux 目前需要从源码打包。

| 系统 | 下载什么 | 说明 |
| --- | --- | --- |
| Windows 64 位 | `Siming-Setup-<版本>-x64.exe` | 安装版，装完桌面有「司命」快捷方式 |
| Windows 64 位 | `Siming-Portable-<版本>-x64.zip` | 便携版，先完整解压再双击 `Siming.exe`，别在压缩包里直接运行 |
| macOS（M 系列芯片） | `Siming-<版本>-mac-arm64.dmg` | |
| macOS（英特尔芯片） | `Siming-<版本>-mac-x64.dmg` | |
| Linux x64 | 自行打包 `.AppImage` | 运行 `node scripts/wenyou-release/build-installer.mjs --platform linux`，Ubuntu 22.04 及以后需先装 `libfuse2` |

## 常见问题

**需要自己装 Python 或 Git 吗？**
不用。抓群、用沙盘和导出国策 Word 都开箱即用。只有要用左下角的 Git 分支切换，或者自己拉源码改代码时，才需要装 Git。

**同步群聊会改动 QQ 原记录吗？**
不会。Windows 新版 QQ 的同步只读取本机已有记录，不往 QQ 数据库写入。如果旧消息只在手机里，先用 QQ 的备份与恢复把记录同步到电脑，再回司命同步。

**QQ 数据不在 C 盘怎么办？**
司命会自动找迁到 D 盘、E 盘的 QQ 目录，也可以手动选文件夹。

**Windows 弹安全警告，或者杀软误报？**
先确认安装包来自本仓库的 Releases 页，再用 `SHA256SUMS` 核对。校验一致但仍被拦，可以把提示截图和版本号发到 [Issues](https://github.com/anyu0804/siming-wenyou/issues)。SmartScreen 弹窗点「更多信息 → 仍要运行」。QQ 如果是以管理员身份运行的，第一次同步时也右键 `Siming.exe` 以管理员身份运行一次。提示缺 `msvcp140.dll` 时，装微软官方 Visual C++ 2015–2022 运行库（x64）。

**macOS 提示「无法验证开发者」或「已损坏」？**
目前还没走 Apple 公证。把 Siming 拖进「应用程序」后，去「系统设置 → 隐私与安全性」点「仍要打开」。习惯用终端的话：

```bash
xattr -cr "/Applications/Siming.app"
```

**软件收费吗？**
司命按 MIT 协议开源，软件本身不收费。调用大模型时，按你接的 API 服务商或订阅平台自己计费。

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
