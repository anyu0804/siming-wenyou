# 司命（Siming）地图、内置动态沙盘与工作区安全验收标准（ACCEPTANCE.md）

> 整理：安钰｜覆盖范围：`packages/shared`、`packages/pixi-sandbox`、`packages/desktop`、`packages/backend`、`packages/desktop/resources/ntqq-vfs`

## 1. 特权协议、路径边界与国策书案验收
1. **`wenyou-asset://` 路径穿越防护、工作区白名单与 CORS / CSP**（`packages/desktop/src/main/wenyou-protocol.ts` + `index.ts`）：
   - `handleWenyouAssetRequest` 仅放行 `GET` / `HEAD` 且强制 `url.hostname === "vault"`，仅允许已登记工作区或合法文游战役目录（根目录含 `manifest.json` 或 `.wenyou`），拒绝非战役任意目录（`403 forbidden asset workspace`），经 `resolveRealPathInsideWorkspace` 校验真实路径处于工作区内，并拒绝任何以 `private` / `.wenyou` 为根或子段的越权路径；
   - `Access-Control-Allow-Origin` 仅放行 `wenyou-sandbox://app`、`file://`、`app://` 以及本机回环/私有局域网 `http:` / `https:` 源（RFC1918 / `169.254.x` / `*.local`），明确拒绝公网域名；CSP `frame-src` 放行 `'self' wenyou-sandbox: http: https:`。
2. **文游工具链路、国策 `.docx` 与路径护栏**（`packages/backend/src/wenyou/extension.ts` + `service.ts` + `vault-paths.ts`）：
   - Agent 可直接读写维护工作区内的 `01-设定与国力实册/`、`03-国策与文书/`、`04-编年史与条约/` 与 `manifest.json`，不设拦截钩子阻断常规工具调用；
   - `wenyou_write_policy_docx` 直接生成标准宋体自然段 `.md` + `.docx` 书案（文档作者默认留空，按需透传可选 `author` 参数），严格校验清洗 `serialNo` 并通过 `vault-paths.ts` 核验工作区路径边界；
   - `ntqq-sync.ts` 子进程注入 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`，中文用户名或中文解压路径下 `detectPythonExecutable` 零乱码；`wenyou_read.py` 与 `wenyou_vfs_sync.py` 兼容双号段 `rowid`、本人发言 `40030=0`（`40003=0`）并过滤 `40030=0 & 40033=0` 系统灰条。

## 2. 桌面端跨世界隔离、图片入沙盘与双向同步验收
1. **按工作区物理隔离沙盘与防串档**（`AtlasComparePanel.tsx` + `theater-cache.ts` + `bridge.ts`）：
   - 内置沙盘 URL 携带 `?workspace=<cwd>&bridgeToken=<token>`，沙盘侧按 `workspace` 哈希隔离 IndexedDB 库名并在桥接载荷回传 `workspaceKey`；外置 `http(s)` 沙盘仅下发确定性不透明 `workspaceKey`（不外泄本机绝对路径），Agent `open_maps` 仅允许内置源或同源路径（阻止静默劫持外部源）；切换世界时强制重建沙盘实例、重置待导入引用与自动保存队列，杜绝跨世界写穿 `05-沙盘与图集/active-sandbox.json` 或多世界战区混包；
   - 沙盘桥接（`wenyou-map-bridge/v1`）接受 `viewer` 可选的 `sync_context` 消息，对 `http:` / `https:` 仅放行本机回环与私有局域网（RFC1918 / `169.254.x` / `*.local`），拒绝公网域名；高危控制指令强制校验 `?bridgeToken=`，`http(s)` 态握手前禁止向 `'*'` 广播 `autosave_project`；删除末战区不会触发旧快照僵尸复活；载入沙盘列表仅展示 `wenyou-project` 完整工程。
2. **前端世界切换无残留与监听无泄漏**：
   - 切换世界时立即刷新或清空右侧工作台状态（局势简报、国策书案预览、`设定与编年史` 只读速览及沙盘图集）；
   - `SessionTabBar` 横向滚轮回调 `ref` 正确返回卸载函数零监听器泄漏。

## 3. 后端与沙盘跨包地图契约验收
1. **多行 SVG `.map`、编制兵力与城池归属**（`map-state.ts` + `pixi-sandbox`）：
   - 正确解析含多行内嵌 `<svg>` 的标准 FMG `.map` 及真实高程行（记录 18），保留 FMG 战区自定义比例尺 `kmPerPixel` / `mapWidthKm`；
   - `parseUnits` 识别 `personnel.scope === "inclusive"` 与 `parentUnitId` 防止拆分编制兵力双倍累加；政权笔刷涂抹疆域同步更新格内城池归属；高分辨率图片战区 `lookupNearestCell` 动态适配 `hexRadius` 零点击死区。

## 4. 门禁、验证层级与排障日志入口
- **自动化验证命令**：
  1. `npm run test:release`（发布与元数据门禁单测全绿）；
  2. `npm --prefix packages/pixi-sandbox run test` 与 `npm --prefix packages/pixi-sandbox run build:desktop`（沙盘单测与内置静态资源编译通过）；
  3. `npm run typecheck`（`shared`、`backend`、`desktop` node+web 全部 `0 error`）；
  4. `npx vitest run`（`packages/backend` 与 `packages/desktop` 单元与回归测试全绿）。
- **真机人工验证边界与失败排障日志入口（Windows / macOS / Linux 全平台）**：
  - **跨平台核心真机冒烟**：开发态执行 `npm run dev`（或运行对应平台分发包）启动真实桌面窗口，实测切换两个文游世界沙盘涂画互不串档、右侧画布「局势简报 / 国策书案 / 沙盘与图集 / 设定与编年史」联动正常，并按平台验证群聊入库链路；
  - **本机 NTQQ 与离线导入边界**：本机 NTQQ「一键提取密钥」为 **Windows 专属**能力（面向新版 NTQQ 9.9+，支持自动探测非 C 盘目录与手选任意层级文件夹下钻）；**老版 PC QQ / TIM（`Msg3.0.db`）与 macOS / Linux** 推荐将导出的 `.txt` / `.json` 聊天记录放入世界目录 `00-群聊收集/` 离线导入（支持 GBK / UTF-8 / UTF-16 自动识别，0 Token 入库）；若高级用户已备好 `key_map.json` 与本机 `nt_db` 目录，也可手动导入密钥并启用只读直读；
  - **Windows**：
    - 启动入口：`Siming.exe`；
    - 运行日志：`%APPDATA%\Siming\logs\`（开发态 `%APPDATA%\Siming Dev\logs\`）；
    - 权限审计：`~/.wenyou-pro/agent[-dev]/permission-audit.jsonl`（即 `%USERPROFILE%\.wenyou-pro\agent[-dev]\permission-audit.jsonl`）；
    - DevTools Console 快捷键：`Ctrl+Shift+I`。
  - **macOS**：
    - 启动入口：`Siming.app`（未公证包首次打开请在「系统设置 → 隐私与安全性」点「仍要打开」，或执行 `xattr -cr "/Applications/Siming.app"`）；
    - 运行日志：`~/Library/Application Support/Siming/logs/`（开发态 `~/Library/Application Support/Siming Dev/logs/`）；
    - 权限审计：`~/.wenyou-pro/agent[-dev]/permission-audit.jsonl`；
    - DevTools Console 快捷键：`Cmd+Option+I`。
  - **Linux**：
    - 启动入口：`Siming-*.AppImage`（赋予可执行权限后运行）；
    - 运行日志：`~/.config/Siming/logs/`（开发态 `~/.config/Siming Dev/logs/`）；
    - 权限审计：`~/.wenyou-pro/agent[-dev]/permission-audit.jsonl`；
    - DevTools Console 快捷键：`Ctrl+Shift+I`。

## 面板人工纠错与文件脱敏验收
- 「设定与编年史 → 核心状态」可直接修改纪年、回合、已有指标和时钟进度，不调用模型；取消不落盘。测试重读文件，核对未改字段、原始聊天与旧文件保留。
- 两个窗口打开同一状态时，过期值不得覆盖新值；进度与指标超出既有范围时应报错。
- 用虚构账号生成局势书、国策 Markdown、Word 及新编年史。检查正文、标题与 Word 元数据不含已知或明确标注的 QQ 号；普通人口数字与出处仍可用。未标注且不在导入名册中的裸数字与史实数字无法区分；不回写旧档案。

## 同群多剧本验收
- Windows 独立测试档：新建世界勾选「同一个群开过多个剧本」，填写龙墓开本与结本出处，导入同群、同日、同主持的龙墓与白港交错样本。
- 原文搜索能找到两本。模型摘要、取原文和出处上下文只允许本剧本；未归属、白港与结本后的消息不返回。找不到开本时不自动运行模型。
- 局势写入无出处或有跨本出处均失败，不生成报告、不推进游标；有效本剧本引用可生成报告。
- 实机只用合成测试档，不调用用户的 QQ 私聊、真实存档或付费模型。
