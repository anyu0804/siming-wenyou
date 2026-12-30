import { setInputOwner } from "./input-owner";

function ensureBattlePanelStyles(): void {
	if (typeof document === "undefined") return;
	const styleId = "battle-panel-styles";
	if (document.getElementById(styleId)) return;
	const style = document.createElement("style");
	style.id = styleId;
	style.textContent = `
    #battle-panel {
      position: fixed;
      top: max(110px, var(--wenyou-sandbox-toolbar-bottom, 0px));
      right: 14px;
      bottom: 20px;
      width: min(640px, 78vw);
      z-index: 120;
      background: linear-gradient(180deg, rgba(41, 38, 32, 0.96) 0%, rgba(41, 38, 32, 0.98) 100%);
      color: var(--ink-text);
      border: 1px solid rgba(204, 99, 76, 0.32);
      border-radius: 12px;
      box-shadow: 0 25px 60px -10px rgba(0, 0, 0, 0.85), 0 0 24px rgba(204, 99, 76, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      overflow-y: auto;
      padding: 16px 18px;
      font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Microsoft YaHei", sans-serif;
      box-sizing: border-box;
    }
    #battle-panel::-webkit-scrollbar {
      width: 6px;
    }
    #battle-panel::-webkit-scrollbar-track {
      background: rgba(41, 38, 32, 0.4);
    }
    #battle-panel::-webkit-scrollbar-thumb {
      background: rgba(204, 99, 76, 0.25);
      border-radius: 3px;
    }
    #battle-panel::-webkit-scrollbar-thumb:hover {
      background: rgba(204, 99, 76, 0.5);
    }

    /* 顶栏 */
    .bp-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid rgba(204, 99, 76, 0.2);
      padding-bottom: 10px;
      margin-bottom: 10px;
    }
    .bp-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .bp-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--parchment);
      letter-spacing: 0.5px;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .bp-title-tag {
      font-size: 10px;
      font-weight: 700;
      color: var(--ink-highlight);
      background: rgba(204, 99, 76, 0.15);
      border: 1px solid rgba(204, 99, 76, 0.35);
      border-radius: 4px;
      padding: 1px 6px;
    }
    .bp-header-actions {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .bp-btn-icon {
      background: rgba(77, 69, 58, 0.7);
      border: 1px solid rgba(202, 185, 156, 0.25);
      color: var(--ink-subtle);
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      transition: all 0.15s;
    }
    .bp-btn-icon:hover:not(:disabled) {
      background: rgba(77, 69, 58, 0.9);
      color: var(--parchment);
      border-color: var(--ink-highlight);
    }
    .bp-btn-icon:disabled {
      opacity: 0.35;
      cursor: not-allowed;
    }
    .bp-btn-close {
      background: rgba(77, 69, 58, 0.6);
      border: 1px solid rgba(202, 185, 156, 0.2);
      color: var(--ink-subtle);
      font-size: 13px;
      width: 24px;
      height: 24px;
      border-radius: 6px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 0.15s;
    }
    .bp-btn-close:hover {
      background: rgba(204, 99, 76, 0.25);
      border-color: rgba(204, 99, 76, 0.5);
      color: #fca5a5;
    }

    /* 选项卡导航 */
    .bp-nav-tabs {
      display: flex;
      gap: 6px;
      margin-bottom: 10px;
      padding: 3px;
      background: rgba(41, 38, 32, 0.6);
      border: 1px solid rgba(202, 185, 156, 0.15);
      border-radius: 8px;
    }
    .bp-tab-btn {
      flex: 1;
      padding: 5px 12px;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 6px;
      color: var(--ink-subtle);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
      transition: all 0.15s;
    }
    .bp-tab-btn:hover {
      color: var(--parchment);
      background: rgba(77, 69, 58, 0.5);
    }
    .bp-tab-btn.active {
      background: linear-gradient(135deg, rgba(2, 132, 199, 0.35) 0%, rgba(204, 99, 76, 0.22) 100%);
      color: var(--ink-highlight);
      border-color: rgba(204, 99, 76, 0.45);
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.3);
    }
    .bp-tab-demo {
      flex: 0 0 auto;
      font-size: 11px;
      padding: 5px 10px;
      color: var(--ink-text);
      background: rgba(77, 69, 58, 0.4);
      border: 1px dashed rgba(202, 185, 156, 0.25);
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .bp-tab-demo:hover {
      border-color: var(--ink-highlight);
      color: var(--parchment);
    }

    /* 状态与交互提示 */
    .bp-tips-bar {
      display: flex;
      gap: 8px;
      align-items: flex-start;
      background: rgba(204, 99, 76, 0.08);
      border: 1px solid rgba(204, 99, 76, 0.2);
      border-radius: 6px;
      padding: 7px 10px;
      font-size: 11px;
      color: var(--ink-subtle);
      line-height: 1.5;
      margin-bottom: 10px;
    }
    .bp-tips-bar strong {
      color: var(--ink-highlight);
    }
    #battle-status {
      font-size: 11px;
      line-height: 1.4;
      color: var(--ink-highlight);
      margin-bottom: 8px;
      padding: 0;
      transition: all 0.2s;
    }
    #battle-status:not(:empty) {
      padding: 6px 10px;
      background: rgba(204, 99, 76, 0.12);
      border-left: 3px solid var(--ink-highlight);
      border-radius: 4px;
    }

    /* 模块卡片 */
    .bp-card {
      background: rgba(41, 38, 32, 0.45);
      border: 1px solid rgba(202, 185, 156, 0.16);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 10px;
      transition: border-color 0.15s;
    }
    .bp-card:hover {
      border-color: rgba(204, 99, 76, 0.25);
    }
    .bp-card-title {
      font-size: 11.5px;
      font-weight: 700;
      color: var(--ink-highlight);
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
      letter-spacing: 0.3px;
    }

    /* 通用输入控件 */
    .bp-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-bottom: 6px;
    }
    .bp-field-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--ink-subtle);
      letter-spacing: 0.2px;
    }
    .bp-input, .bp-select {
      background: rgba(77, 69, 58, 0.7);
      color: var(--parchment);
      border: 1px solid rgba(202, 185, 156, 0.25);
      border-radius: 6px;
      padding: 5px 8px;
      font-size: 11.5px;
      outline: none;
      box-sizing: border-box;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .bp-input:focus, .bp-select:focus {
      border-color: var(--ink-highlight);
      box-shadow: 0 0 0 2px rgba(204, 99, 76, 0.2);
    }
    .bp-input::placeholder {
      color: var(--ink-subtle);
    }

    /* 按钮样式 */
    .bp-btn {
      padding: 5px 10px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      transition: all 0.15s;
      outline: none;
      box-sizing: border-box;
      white-space: nowrap;
    }
    .bp-btn-primary {
      background: linear-gradient(135deg, var(--ink-accent) 0%, #8b3021 100%);
      color: #ffffff;
      border: 1px solid var(--ink-highlight);
      box-shadow: 0 2px 5px rgba(2, 132, 199, 0.35);
      font-weight: 600;
    }
    .bp-btn-primary:hover {
      box-shadow: 0 0 8px rgba(204, 99, 76, 0.5);
      transform: translateY(-1px);
    }
    .bp-btn-secondary {
      background: rgba(77, 69, 58, 0.75);
      color: var(--ink-text);
      border: 1px solid rgba(202, 185, 156, 0.28);
    }
    .bp-btn-secondary:hover {
      background: rgba(77, 69, 58, 0.9);
      color: #ffffff;
      border-color: rgba(202, 185, 156, 0.5);
    }
    .bp-btn-danger {
      background: rgba(204, 99, 76, 0.15);
      color: #fca5a5;
      border: 1px solid rgba(204, 99, 76, 0.35);
    }
    .bp-btn-danger:hover {
      background: rgba(204, 99, 76, 0.3);
      color: #ffffff;
      border-color: var(--ink-accent);
    }

    /* 战役部队多选列表 */
    #battle-units {
      width: 100%;
      background: rgba(41, 38, 32, 0.75);
      color: var(--ink-text);
      border: 1px solid rgba(204, 99, 76, 0.25);
      border-radius: 6px;
      padding: 4px;
      font-size: 11.5px;
      outline: none;
      box-sizing: border-box;
    }
    #battle-units option {
      padding: 4px 7px;
      border-radius: 4px;
      margin-bottom: 2px;
    }
    #battle-units option:checked {
      background: linear-gradient(90deg, var(--ink-accent) 0%, #8b3021 100%);
      color: #ffffff;
      font-weight: 600;
    }

    /* 浮动绘制控制条 */
    #battle-draw-controls {
      position: sticky;
      bottom: 0;
      background: linear-gradient(180deg, rgba(30, 58, 138, 0.95) 0%, rgba(41, 38, 32, 0.98) 100%);
      border: 1px solid var(--ink-highlight);
      border-radius: 8px;
      padding: 10px 12px;
      margin-top: 10px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6), 0 0 12px rgba(204, 99, 76, 0.3);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    #battle-draw-controls[hidden] {
      display: none !important;
    }
  `;
	document.head.appendChild(style);
}

export function createBattlePanelView(root: HTMLElement, toolbar: HTMLElement) {
	ensureBattlePanelStyles();

	const entry = document.createElement("button");
	entry.id = "battle-open";
	entry.type = "button";
	entry.textContent = "战役";
	const panel = document.createElement("section");
	panel.id = "battle-panel";
	panel.hidden = true;
	panel.innerHTML = `
    <header class="bp-header">
      <div class="bp-title-wrap">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--ink-highlight)" stroke-width="2">
          <circle cx="12" cy="12" r="10"></circle>
          <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"></polygon>
        </svg>
        <span class="bp-title">战役制图与战术标绘</span>
      </div>
      <div class="bp-header-actions">
        <button id="battle-undo" class="bp-btn-icon" title="撤销操作">↩ 撤销</button>
        <button id="battle-redo" class="bp-btn-icon" title="重做操作">↪ 重做</button>
        <button id="battle-close" class="bp-btn-close" title="收起战役面板">✕</button>
      </div>
    </header>

    <div class="bp-tips-bar">
      <div style="flex:1;">
        <div><strong>交互提示</strong>：地图点击选择部队，Shift 多选；拖动移动，Alt 旋转；中/右键漫游地图。</div>
        <div style="color:var(--ink-subtle);font-size:10px;margin-top:2px;">拆分部队：选中部队 → 打开兵牌设计器 → 拆分已保存部队。</div>
      </div>
    </div>

    <div id="battle-status" role="status"></div>

    <div class="bp-nav-tabs">
      <button id="battle-tab-map" class="bp-tab-btn active">部署与地形</button>
      <button id="battle-tab-orbat" class="bp-tab-btn">编制与来源 (ORBAT)</button>
      <button id="battle-demo" class="bp-tab-demo" title="添加固定坐标的虚构示例，与现有部队无关，不会拆分部队">+ 虚构河谷示例</button>
    </div>

    <div id="battle-controls">
      <!-- 卡片 1: 战场与尺度 -->
      <div class="bp-card">
        <div class="bp-card-title">
          <span>战场与空间尺度</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr auto;gap:8px;margin-bottom:8px;align-items:flex-end;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battlefield-select">当前战场</label>
            <select id="battlefield-select" class="bp-select"></select>
          </div>
          <button id="battle-export" class="bp-btn bp-btn-secondary" title="导出包含标定尺度与假设说明的战场高清 PNG">导出战场 PNG</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr auto auto;gap:8px;margin-bottom:8px;align-items:flex-end;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battlefield-name">新战场名称</label>
            <input id="battlefield-name" class="bp-input" placeholder="输入战场名称">
          </div>
          <button id="battlefield-create" class="bp-btn bp-btn-primary">画新战场</button>
          <button id="battlefield-redraw" class="bp-btn bp-btn-secondary">重画边界</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr auto auto;gap:8px;margin-bottom:8px;align-items:flex-end;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-distance">已知距离 (米)</label>
            <input id="battle-distance" class="bp-input" type="number" min="0" placeholder="无资料则留空">
          </div>
          <button id="battle-calibrate" class="bp-btn bp-btn-secondary">选两点标定</button>
          <button id="battle-uncalibrate" class="bp-btn bp-btn-secondary">设为未校准</button>
        </div>
        <div id="battle-scale" style="font-size:11px;color:var(--ink-highlight);background:rgba(41, 38, 32,0.6);border:1px dashed rgba(204, 99, 76,0.25);border-radius:4px;padding:4px 8px;"></div>
      </div>

      <!-- 卡片 2: 方案与依据 -->
      <div class="bp-card">
        <div class="bp-card-title">
          <span>作战方案与假设依据</span>
        </div>
        <div class="bp-field">
          <label class="bp-field-label" for="battle-note">来源或假设说明</label>
          <input id="battle-note" class="bp-input" placeholder="填写本次设置的依据或明确假设">
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-basis">推导依据</label>
            <select id="battle-basis" class="bp-select">
              <option value="assumption">明确假设</option>
              <option value="quoted">原文记录</option>
              <option value="inference">推断</option>
            </select>
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-assertion">方案状态</label>
            <select id="battle-assertion" class="bp-select">
              <option value="plan">方案 (Plan)</option>
              <option value="reported">场景既有记录 (Reported)</option>
            </select>
          </div>
        </div>
      </div>

      <!-- 卡片 3: 战术地形 -->
      <div class="bp-card">
        <div class="bp-card-title">
          <span>战术地形标绘</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-feature">现有地形对象</label>
            <select id="battle-feature" class="bp-select"><option value="">新建对象</option></select>
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-feature-kind">地形类型</label>
            <select id="battle-feature-kind" class="bp-select">
              <option value="obstacle">部署障碍区</option>
              <option value="deployment-zone">允许部署区</option>
              <option value="passage-line">道路/通行线</option>
              <option value="bridge">桥</option>
              <option value="ford">渡口</option>
              <option value="pass">隘口</option>
            </select>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1.2fr 1fr;gap:8px;margin-bottom:8px;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-feature-name">地形名称</label>
            <input id="battle-feature-name" class="bp-input" placeholder="输入地形标签">
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-obstacle">通行口关联障碍</label>
            <select id="battle-obstacle" class="bp-select"><option value="">无关联障碍</option></select>
          </div>
        </div>
        <div class="bp-field" style="margin-bottom:8px;">
          <label class="bp-field-label" for="battle-passage-width">通行口宽度 (地图单位，空白为未知)</label>
          <input id="battle-passage-width" class="bp-input" type="number" min="0" placeholder="通行口宽度">
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button id="battle-feature-draw" class="bp-btn bp-btn-primary">在地图绘制/重画</button>
          <button id="battle-feature-remove" class="bp-btn bp-btn-danger">删除选中地形</button>
        </div>
      </div>

      <!-- 卡片 4: 部队部署与正面阵形 -->
      <div class="bp-card">
        <div class="bp-card-title">
          <span>部队部署与正面阵形</span>
        </div>
        <div class="bp-field">
          <label class="bp-field-label" for="battle-units">部队列表 (按住 Shift/Ctrl 多选)</label>
          <select id="battle-units" multiple size="5"></select>
        </div>
        <div style="margin-bottom:8px;">
          <button id="battle-place" class="bp-btn bp-btn-secondary" style="width:100%;">点击地图定位所选单个部队</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:6px;margin-bottom:8px;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-facing">朝向(0-360°)</label>
            <input id="battle-facing" class="bp-input" type="number" min="0" max="359.99" value="0">
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-frontage">正面宽度</label>
            <input id="battle-frontage" class="bp-input" type="number" min="0" value="60">
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-depth">纵深距离</label>
            <input id="battle-depth" class="bp-input" type="number" min="0" value="40">
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-line">梯队序号</label>
            <input id="battle-line" class="bp-input" type="number" min="1" step="1" value="1">
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1.2fr 1.2fr;gap:6px;margin-bottom:8px;">
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-role">战术任务</label>
            <select id="battle-role" class="bp-select">
              <option value="line">战线</option>
              <option value="reserve">预备队</option>
            </select>
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-reserve">预备所属</label>
            <select id="battle-reserve" class="bp-select"><option value="">不专属某单位</option></select>
          </div>
          <div class="bp-field" style="margin-bottom:0;">
            <label class="bp-field-label" for="battle-zone">展开区域</label>
            <select id="battle-zone" class="bp-select"><option value="">当前战场边界</option></select>
          </div>
        </div>
        <div style="font-size:10.5px;color:var(--ink-subtle);margin-bottom:8px;">正面与纵深为地图单位。布阵时沿所画正面线依次排列所选部队。</div>
        <div style="display:flex;gap:8px;margin-bottom:10px;">
          <button id="battle-deploy" class="bp-btn bp-btn-primary" style="flex:1;">画正面并布阵</button>
          <button id="battle-rotate-left" class="bp-btn bp-btn-secondary" title="逆时针旋转 15 度">⟲ -15°</button>
          <button id="battle-rotate-right" class="bp-btn bp-btn-secondary" title="顺时针旋转 15 度">⟳ +15°</button>
        </div>

        <div id="battle-unit-badge-settings" style="background:rgba(41, 38, 32,0.6);border:1px solid rgba(204, 99, 76,0.2);border-radius:6px;padding:8px 10px;">
          <div style="font-weight:600;color:var(--ink-highlight);font-size:11px;margin-bottom:3px;">兵牌分档与自定义</div>
          <div id="battle-selected-echelon-info" style="color:var(--ink-highlight);margin-bottom:6px;font-size:11px;">未选中部队</div>
          <div style="display:flex;gap:6px;">
            <button id="battle-auto-echelon" type="button" class="bp-btn bp-btn-secondary" style="flex:1;font-size:11px;">按人数匹配编制</button>
            <button id="battle-open-custom-badge" type="button" class="bp-btn bp-btn-primary" style="flex:1;font-size:11px;">打开兵牌设计器</button>
          </div>
        </div>
      </div>

      <!-- 浮动绘制控制条 -->
      <div id="battle-draw-controls" hidden>
        <div style="display:flex;align-items:center;gap:8px;">
          <strong id="battle-draw-help" style="color:var(--parchment);font-size:12px;flex:1;"></strong>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button id="battle-draw-finish" class="bp-btn bp-btn-primary">完成绘制</button>
          <button id="battle-draw-cancel" class="bp-btn bp-btn-secondary">取消绘制</button>
        </div>
      </div>
    </div>
    <div id="battle-orbat-mount" hidden style="height:620px"></div>`;
	entry.addEventListener("pointerdown", () => setInputOwner("map"));
	panel.addEventListener("pointerdown", () => setInputOwner("map"));
	toolbar.append(entry);
	root.append(panel);
	const el = <T extends HTMLElement>(id: string): T => panel.querySelector<T>(`#${id}`)!;
	const input = (id: string): HTMLInputElement => el<HTMLInputElement>(id);
	const select = (id: string): HTMLSelectElement => el<HTMLSelectElement>(id);
	const status = el("battle-status");
	const battlefieldSelect = select("battlefield-select");
	const unitSelect = select("battle-units");

	/** 所有战役表单/画布回调共用一个 UI 错误出口，保留原错和堆栈。 */
	const run = (action: () => void | Promise<void>): void => {
		void Promise.resolve()
			.then(action)
			.catch((error) => {
				console.error("[battle-panel] 用户操作失败", error);
				status.textContent = `操作失败：${String(error)}`;
			});
	};
	const button = (id: string, action: () => void | Promise<void>): void => {
		el<HTMLButtonElement>(id).addEventListener("click", () => run(action));
	};
	const numeric = (id: string, positive = true): number => {
		const raw = input(id).value.trim();
		const value = Number(raw);
		if (raw === "" || !Number.isFinite(value) || (positive && value <= 0)) throw new Error("请填写有效数值");
		return value;
	};

	return { entry, panel, el, input, select, status, battlefieldSelect, unitSelect, run, button, numeric };
}

export type BattlePanelView = ReturnType<typeof createBattlePanelView>;
