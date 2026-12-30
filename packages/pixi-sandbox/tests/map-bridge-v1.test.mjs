import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import fs from 'node:fs/promises';
import { fileURLToPath } from "node:url";
import { createServer } from 'vite';

const server = await createServer({
	root: fileURLToPath(new URL("../", import.meta.url)),
	server: { middlewareMode: true },
	appType: "custom",
});
after(() => server.close());

const { appStore } = await server.ssrLoadModule('/src/store.ts');
const { parseWorkingMap } = await server.ssrLoadModule('/src/map-loader.ts');
const { createImageBaseSpec, buildImageHexMapData } = await server.ssrLoadModule('/src/image-map-builder.ts');
const { serializeProject, parseProject } = await server.ssrLoadModule('/src/project-serializer.ts');
const { migrateLegacyBattle } = await server.ssrLoadModule('/src/battle-storage.ts');
const { importProjectFromBridge, exportProjectForBridge, createImageTheaterFromBridge, initTheaterSwitcher } = await server.ssrLoadModule('/src/theater-manager.ts');
const { resolveWorkspaceScopeFromUrl, resolveTheaterDbName } = await server.ssrLoadModule('/src/theater-cache.ts');
const {
  WENYOU_MAP_BRIDGE_PROTOCOL,
  WENYOU_SANDBOX_VERSION,
  isAllowedHostOrigin,
  resolveBridgeTokenFromUrl,
  resolveReplyTargetOrigin,
  initMapBridge,
} = await server.ssrLoadModule('/src/bridge.ts');

const fixtureSource = await fs.readFile(new URL('./fixtures/fmg-legacy-default.map', import.meta.url), 'utf8');

function createMockWindow(embedded = true, protocol = 'wenyou-sandbox:', search = '') {
  const listeners = new Set();
  const sent = [];
  const parent = {
    postMessage(message, targetOrigin) {
      sent.push({ message, targetOrigin });
    },
  };
  const win = {
    parent: null,
    location: { protocol, search },
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    dispatchMessage(event) {
      for (const fn of listeners) fn(event);
    },
  };
  win.parent = embedded ? parent : win;
  return { win, parent, sent };
}

function flushMicrotasks() {
  return new Promise(resolve => setTimeout(resolve, 15));
}

function resetAppStore() {
  appStore.mapData = null;
  appStore.mapId = '';
  appStore.isSwitchingMap = false;
  appStore.garrisons = [];
  appStore.battle = { schemaVersion: 1, sources: [], battlefields: [], deployments: [] };
  appStore.fieldBattles = [];
  appStore.tacticalItems = [];
  appStore.selectedBurgId = null;
  appStore.selectedTacticalId = null;
}

test('origin 校验与回复目标计算：仅放行回环与私有局域网 http(s)://、Electron file:// 与精确 wenyou-sandbox://app，拒绝公网域名', () => {
  assert.equal(isAllowedHostOrigin('http://127.0.0.1:5173', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://localhost:3000', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://[::1]:5174', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://192.168.1.10:5173', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://10.0.0.5:7331', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://172.16.0.10:5173', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://172.31.255.1:5173', 'http:'), true);
  assert.equal(isAllowedHostOrigin('http://169.254.1.2:5173', 'http:'), true);
  assert.equal(isAllowedHostOrigin('https://wenyou.local:8443', 'https:'), true);
  assert.equal(isAllowedHostOrigin('null', 'wenyou-sandbox:'), true);
  assert.equal(isAllowedHostOrigin('', 'wenyou-sandbox:'), true);
  assert.equal(isAllowedHostOrigin('null', 'file:'), true);
  assert.equal(isAllowedHostOrigin('', 'file:'), true);
  assert.equal(isAllowedHostOrigin('file://', 'file:'), true);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://app', 'wenyou-sandbox:'), true);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://APP', 'wenyou-sandbox:'), true);
  assert.equal(isAllowedHostOrigin('app://renderer', 'wenyou-sandbox:'), true);

  // 公网域名与公网 IP 必须明确拒绝
  assert.equal(isAllowedHostOrigin('https://evil.example', 'https:'), false);
  assert.equal(isAllowedHostOrigin('https://sandbox.example.com', 'https:'), false);
  assert.equal(isAllowedHostOrigin('http://8.8.8.8:5173', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://172.15.0.1:5173', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://172.32.0.1:5173', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://evil.local.example:5173', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://.local:5173', 'http:'), false);

  // 'null' / '' 源在 http: / https: / 未提供协议时必须拒绝（防 sandboxed iframe '*' 广播泄漏）
  assert.equal(isAllowedHostOrigin('null', 'http:'), false);
  assert.equal(isAllowedHostOrigin('', 'http:'), false);
  assert.equal(isAllowedHostOrigin('null', 'https:'), false);
  assert.equal(isAllowedHostOrigin('', 'https:'), false);
  assert.equal(isAllowedHostOrigin('null'), false);
  assert.equal(isAllowedHostOrigin(''), false);

  // wenyou-sandbox:// 仅允许精确 hostname === 'app' 且无端口/路径/查询串
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://evil', 'wenyou-sandbox:'), false);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://app.evil', 'wenyou-sandbox:'), false);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://app:8080', 'wenyou-sandbox:'), false);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://app/path', 'wenyou-sandbox:'), false);
  assert.equal(isAllowedHostOrigin('wenyou-sandbox://app/', 'wenyou-sandbox:'), false);

  assert.equal(isAllowedHostOrigin('javascript:alert(1)', 'http:'), false);
  assert.equal(isAllowedHostOrigin('ftp://192.168.1.10:21', 'http:'), false);
  assert.equal(isAllowedHostOrigin('chrome-extension://abcdef', 'http:'), false);
  assert.equal(isAllowedHostOrigin('data:text/html,hi', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://192.168.1.10:5173/path', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://192.168.1.10:5173/', 'http:'), false);
  assert.equal(isAllowedHostOrigin('http://user:pass@192.168.1.10:5173', 'http:'), false);
  assert.equal(isAllowedHostOrigin('not-a-url', 'http:'), false);

  assert.equal(resolveReplyTargetOrigin('http://127.0.0.1:5179'), 'http://127.0.0.1:5179');
  assert.equal(resolveReplyTargetOrigin('http://192.168.1.10:5173'), 'http://192.168.1.10:5173');
  assert.equal(resolveReplyTargetOrigin('wenyou-sandbox://app'), 'wenyou-sandbox://app');
  assert.equal(resolveReplyTargetOrigin('app://renderer'), 'app://renderer');
  assert.equal(resolveReplyTargetOrigin('null'), '*');
  assert.equal(resolveReplyTargetOrigin(''), '*');
  assert.equal(resolveReplyTargetOrigin(null), '*');
});

test('http(s) 服务态下拒绝 null/空 origin（阻断 sandboxed iframe * 广播泄漏）', async () => {
  resetAppStore();
  const { win, parent, sent } = createMockWindow(true, 'http:');
  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () => [],
    exportProject: async () => ({
      projectJson: '{"secret":true}',
      activeMapId: 'm1',
      mapName: 'm1',
      theaterCount: 1,
    }),
  });
  await flushMicrotasks();
  sent.length = 0;

  // sandboxed iframe (origin === 'null' / '') 尝试触发 ping 与导出，在 http: 沙盘下必须全部静默丢弃
  win.dispatchMessage({
    source: parent,
    origin: 'null',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'req-null-1' },
  });
  win.dispatchMessage({
    source: parent,
    origin: '',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'request_export_project', requestId: 'req-null-exp' },
  });
  win.dispatchMessage({
    source: parent,
    origin: 'wenyou-sandbox://evil',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'req-evil-sandbox' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 0, 'http: 沙盘必须拒绝 null/空 origin 以及非 app 的 wenyou-sandbox:// 源');

  // 合法局域网 http origin 仍正常响应精确 origin
  win.dispatchMessage({
    source: parent,
    origin: 'http://192.168.1.25:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'req-lan-ok' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetOrigin, 'http://192.168.1.25:5179');
  assert.equal(sent[0].message.requestId, 'req-lan-ok');

  bridge.destroy();
});

test('嵌入握手、上下文同步与非法来源/非法协议忽略', async () => {
  resetAppStore();
  const { win, parent, sent } = createMockWindow(true);
  const badgeNodes = [];
  const mockDoc = {
    getElementById(id) {
      if (id !== 'wenyou-theater-bar') return null;
      return {
        appendChild(node) {
          node.isConnected = true;
          badgeNodes.push(node);
        },
      };
    },
    createElement() {
      return {
        id: '',
        style: { cssText: '' },
        textContent: '',
        title: '',
        isConnected: false,
        remove() { this.isConnected = false; },
      };
    },
  };

  const bridge = initMapBridge({
    win,
    doc: mockDoc,
    listTheaters: async () => [],
  });
  await flushMicrotasks();

  // 初始化后主动发一次 ready
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetOrigin, '*');
  assert.deepEqual(sent[0].message, {
    protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
    type: 'ready',
    payload: {
      version: WENYOU_SANDBOX_VERSION,
      activeMapId: null,
      mapName: null,
      theaterCount: 0,
    },
  });

  // 忽略非法协议、非 parent 来源、非法 scheme origin
  win.dispatchMessage({ source: {}, origin: 'http://127.0.0.1:5173', data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping' } });
  win.dispatchMessage({ source: parent, origin: 'ftp://attacker.test', data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping' } });
  win.dispatchMessage({ source: parent, origin: 'http://127.0.0.1:5173', data: { protocol: 'wrong-protocol/v1', type: 'ping' } });
  await flushMicrotasks();
  assert.equal(sent.length, 1);

  // 合法 loopback ping -> 精确 origin 回复 pong
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'req-ping-1' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].targetOrigin, 'http://127.0.0.1:5179');
  assert.equal(sent[1].message.type, 'pong');
  assert.equal(sent[1].message.requestId, 'req-ping-1');
  assert.equal(sent[1].message.payload.version, WENYOU_SANDBOX_VERSION);

  // Electron file:// (origin === 'null') ping -> targetOrigin === '*' 回复 pong
  win.dispatchMessage({
    source: parent,
    origin: 'null',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'req-file-1' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 3);
  assert.equal(sent[2].targetOrigin, '*');
  assert.equal(sent[2].message.requestId, 'req-file-1');

  // sync_context（不含 viewer）+ 局域网 origin -> context_acked + 轻标记更新
  win.dispatchMessage({
    source: parent,
    origin: 'http://192.168.1.25:5179',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'sync_context',
      payload: { worldId: 'w-north', worldTitle: '北境诸侯', currentEra: '永安三年' },
    },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 4);
  assert.equal(sent[3].targetOrigin, 'http://192.168.1.25:5179');
  assert.deepEqual(sent[3].message, {
    protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
    type: 'context_acked',
    payload: { worldId: 'w-north', currentEra: '永安三年', activeMapId: null },
  });
  assert.deepEqual(bridge.getLastContext(), {
    worldId: 'w-north',
    worldTitle: '北境诸侯',
    currentEra: '永安三年',
  });
  assert.equal(badgeNodes.length, 1);
  assert.match(badgeNodes[0].textContent, /北境诸侯/);
  assert.equal(badgeNodes[0].title, 'worldId=w-north');

  // sync_context（显式携带可选 viewer）仍向下兼容
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'sync_context',
      payload: { worldId: 'w-north', worldTitle: '北境诸侯', currentEra: '永安四年', viewer: 'gm' },
    },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 5);
  assert.equal(sent[4].targetOrigin, 'http://127.0.0.1:5179');
  assert.equal(badgeNodes[0].title, 'worldId=w-north viewer=gm');

  bridge.destroy();
  assert.equal(badgeNodes[0].isConnected, false);
});

test('非嵌入态（独立标签页）不向自身发送任何 bridge 消息', async () => {
  resetAppStore();
  const { win, sent } = createMockWindow(false);
  const bridge = initMapBridge({ win, doc: null, listTheaters: async () => [] });
  await flushMicrotasks();
  win.dispatchMessage({
    source: win,
    origin: 'http://127.0.0.1:5173',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 0);
  bridge.destroy();
});

test('load_project / request_export_project 真实 v4 工程往返与选择/原文聚焦出站通知', async () => {
  resetAppStore();
  const map = parseWorkingMap(fixtureSource);
  const firstBurg = map.burgs.find(b => b.i > 0 && !b.removed);
  assert.ok(firstBurg, 'fixture 应含至少一座有效城邦');
  firstBurg.name = '镇海城';
  const legacyBattle = migrateLegacyBattle(map.source.mapId, [
    { id: 'u-guard', provinceId: firstBurg.province, unitName: '镇海卫', troops: 4200, color: '#ef4444', status: '驻防', x: firstBurg.x, y: firstBurg.y },
  ]);
  const initialState = {
    version: 4,
    mapData: map,
    garrisons: legacyBattle.garrisons,
    battle: legacyBattle.battle,
    fieldBattles: [],
    tacticalItems: [{ id: 't-front', type: 'frontline', points: [[10, 20], [50, 60]], color: '#ef4444', width: 4, label: '北线' }],
  };
  const projectJson = serializeProject([initialState], map.source.mapId);

  const memoryTheaters = new Map();
  const { win, parent, sent } = createMockWindow(true);
  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () => Array.from(memoryTheaters.values()).map(t => ({ mapId: t.mapData.source.mapId, name: t.mapData.source.name })),
    importProject: async (jsonText) => {
      const parsed = parseProject(jsonText);
      memoryTheaters.clear();
      for (const theater of parsed.theaters) {
        memoryTheaters.set(theater.mapData.source.mapId, theater);
      }
      const active = parsed.theaters.find(t => t.mapData.source.mapId === parsed.activeMapId);
      appStore.mapData = active.mapData;
      appStore.mapId = active.mapData.source.mapId;
      appStore.garrisons = active.garrisons;
      appStore.battle = active.battle;
      appStore.fieldBattles = active.fieldBattles;
      appStore.tacticalItems = active.tacticalItems;
      appStore.emit('map:loaded', active.mapData);
      return {
        activeMapId: appStore.mapId,
        mapName: appStore.mapData.source.name,
        theaterCount: memoryTheaters.size,
      };
    },
    exportProject: async () => {
      const theaters = Array.from(memoryTheaters.values());
      return {
        projectJson: serializeProject(theaters, appStore.mapId),
        activeMapId: appStore.mapId,
        mapName: appStore.mapData.source.name,
        theaterCount: theaters.length,
      };
    },
  });
  await flushMicrotasks();
  sent.length = 0;

  // 1) load_project
  win.dispatchMessage({
    source: parent,
    origin: 'http://localhost:5175',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'load_project',
      requestId: 'req-load-1',
      payload: { fileName: 'round1.json', projectJson, forceOverwrite: true },
    },
  });
  await flushMicrotasks();

  const loadedMsg = sent.find(item => item.message.type === 'project_loaded');
  assert.ok(loadedMsg, '应回复 project_loaded');
  assert.equal(loadedMsg.targetOrigin, 'http://localhost:5175');
  assert.equal(loadedMsg.message.requestId, 'req-load-1');
  assert.equal(loadedMsg.message.payload.ok, true);
  assert.equal(loadedMsg.message.payload.activeMapId, map.source.mapId);
  assert.equal(loadedMsg.message.payload.theaterCount, 1);

  // 2) request_export_project
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'http://localhost:5175',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'request_export_project', requestId: 'req-exp-1' },
  });
  await flushMicrotasks();

  const exportedMsg = sent.find(item => item.message.type === 'project_exported');
  assert.ok(exportedMsg, '应回复 project_exported');
  assert.equal(exportedMsg.targetOrigin, 'http://localhost:5175');
  assert.equal(exportedMsg.message.requestId, 'req-exp-1');
  assert.equal(exportedMsg.message.payload.ok, true);
  const roundtrip = parseProject(exportedMsg.message.payload.projectJson);
  assert.equal(roundtrip.activeMapId, map.source.mapId);
  assert.equal(roundtrip.theaters[0].mapData.burgs.find(b => b.i === firstBurg.i).name, '镇海城');
  assert.equal(roundtrip.theaters[0].garrisons[0].id, 'u-guard');
  assert.equal(roundtrip.theaters[0].tacticalItems[0].id, 't-front');

  // 3) 非法工程 JSON 应优雅返回 ok: false 而不抛未捕获异常
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'http://localhost:5175',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'load_project',
      requestId: 'req-bad',
      payload: { fileName: 'broken.json', projectJson: '{"format":"bad"}' },
    },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'project_loaded');
  assert.equal(sent[0].message.requestId, 'req-bad');
  assert.equal(sent[0].message.payload.ok, false);
  assert.ok(typeof sent[0].message.payload.error === 'string' && sent[0].message.payload.error.length > 0);

  // 4) 选中城邦 / 兵牌 / 原文聚焦出站通知（均发往精确 lastHostOrigin）
  sent.length = 0;
  appStore.emit('selection:burg', firstBurg.i);
  appStore.emit('selection:unit', 'u-guard');
  appStore.emit('source:focus', { sourceId: 'src-msg-99', highlightQuote: '镇海城告急' });

  assert.equal(sent.length, 3);
  assert.equal(sent[0].targetOrigin, 'http://localhost:5175');
  assert.equal(sent[0].message.type, 'selection_changed');
  assert.equal(sent[0].message.payload.kind, 'burg');
  assert.equal(sent[0].message.payload.id, firstBurg.i);
  assert.equal(sent[0].message.payload.name, '镇海城');

  assert.equal(sent[1].message.type, 'selection_changed');
  assert.equal(sent[1].message.payload.kind, 'unit');
  assert.equal(sent[1].message.payload.id, 'u-guard');
  assert.equal(sent[1].message.payload.name, '镇海卫');
  assert.equal(sent[1].message.payload.personnel, 4200);
  assert.equal(sent[1].message.payload.x, firstBurg.x);

  assert.deepEqual(sent[2].message, {
    protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
    type: 'focus_source',
    payload: { sourceId: 'src-msg-99', highlightQuote: '镇海城告急' },
  });

  bridge.destroy();
});

test('create_image_theater 入站建图与 project:autosaved 静默回传 autosave_project 闭环', async () => {
  resetAppStore();
  const memoryTheaters = new Map();
  const { win, parent, sent } = createMockWindow(true);
  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () =>
      Array.from(memoryTheaters.values()).map(t => ({ mapId: t.mapData.source.mapId, name: t.mapData.source.name })),
    readTheater: async (mapId) => memoryTheaters.get(mapId),
    createImageTheater: async (payload) => {
      const spec = createImageBaseSpec({
        name: payload.name,
        width: 800,
        height: 500,
        imageUrl: payload.imageUrl,
        imageRelPath: payload.imageRelPath,
        gridPreset: payload.gridPreset ?? 'standard',
        mapWidthKm: payload.mapWidthKm,
      });
      const mapData = buildImageHexMapData(spec);
      const theater = {
        version: 4,
        mapData,
        garrisons: [],
        battle: { schemaVersion: 1, sources: [], battlefields: [], deployments: [] },
        fieldBattles: [],
        tacticalItems: [],
      };
      memoryTheaters.set(mapData.source.mapId, theater);
      appStore.mapData = mapData;
      appStore.mapId = mapData.source.mapId;
      appStore.garrisons = [];
      appStore.battle = theater.battle;
      appStore.fieldBattles = [];
      appStore.tacticalItems = [];
      appStore.emit('map:loaded', mapData);
      return {
        activeMapId: mapData.source.mapId,
        mapName: mapData.source.name,
        cellCount: mapData.cells.count,
        ...(mapData.source.kmPerPixel !== undefined ? { kmPerPixel: mapData.source.kmPerPixel } : {}),
        theaterCount: memoryTheaters.size,
      };
    },
  });
  await flushMicrotasks();
  sent.length = 0;

  // 1) create_image_theater 正常创建图片战区
  win.dispatchMessage({
    source: parent,
    origin: 'wenyou-sandbox://app',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'create_image_theater',
      requestId: 'req-img-1',
      payload: {
        name: '高卢行省图',
        imageUrl: 'wenyou-asset://vault?cwd=demo&path=gaul.png',
        imageRelPath: '05-沙盘与图集/gaul.png',
        gridPreset: 'coarse',
        mapWidthKm: 1000,
      },
    },
  });
  await flushMicrotasks();

  const created = sent.find(item => item.message.type === 'image_theater_created');
  assert.ok(created, '应回复 image_theater_created');
  assert.equal(created.targetOrigin, 'wenyou-sandbox://app');
  assert.equal(created.message.requestId, 'req-img-1');
  assert.equal(created.message.payload.ok, true);
  assert.equal(created.message.payload.mapName, '高卢行省图');
  assert.ok(created.message.payload.cellCount > 0);
  assert.equal(created.message.payload.kmPerPixel, 1.25);

  // 2) 缺少 imageUrl 时优雅返回 ok: false
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'wenyou-sandbox://app',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'create_image_theater',
      requestId: 'req-img-bad',
      payload: { name: '坏图' },
    },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'image_theater_created');
  assert.equal(sent[0].message.payload.ok, false);

  // 3) 用户涂色+修补后触发 project:autosaved -> 自动静默发 autosave_project
  sent.length = 0;
  appStore.mapData.cells.state[0] = 1;
  appStore.mapData.source.overlayAlpha = 0.5;
  appStore.mapData.source.retouchStrokes = [
    { id: 'r-1', color: '#cccccc', width: 20, points: [[10, 10], [40, 30]] },
  ];
  appStore.emit('project:autosaved');
  await flushMicrotasks();

  const autosave = sent.find(item => item.message.type === 'autosave_project');
  assert.ok(autosave, '应发送 autosave_project');
  assert.equal(autosave.targetOrigin, 'wenyou-sandbox://app');
  assert.equal(autosave.message.payload.activeMapId, appStore.mapId);
  assert.equal(autosave.message.payload.mapName, '高卢行省图');
  assert.equal(autosave.message.payload.theaterCount, 1);
  const parsed = parseProject(autosave.message.payload.projectJson);
  assert.equal(parsed.theaters[0].mapData.cells.state[0], 1);
  assert.equal(parsed.theaters[0].mapData.source.overlayAlpha, 0.5);
  assert.equal(parsed.theaters[0].mapData.source.retouchStrokes.length, 1);

  bridge.destroy();
});

test('theater-manager 桥接导出入口在空沙盘与非法 JSON 时显式抛错', async () => {
  resetAppStore();
  await assert.rejects(() => importProjectFromBridge('{broken'), /JSON|Unexpected|Expected/i);
  await assert.rejects(() => exportProjectForBridge(), /尚未导入地图/);
});

test('bridge load_project 透传 fileName 并支持直接载入 Azgaar .map 原始文本', async () => {
  resetAppStore();
  const capturedCalls = [];
  const { win, parent, sent } = createMockWindow(true);
  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () => (appStore.mapData ? [{ mapId: appStore.mapId, name: appStore.mapData.source.name }] : []),
    importProject: async (rawContent, options) => {
      capturedCalls.push({ rawContent, options });
      const parsedMap = parseWorkingMap(rawContent, options?.fileName?.replace(/\.map$/i, ''));
      if (options?.fileName) {
        parsedMap.source.name = options.fileName.replace(/\.map$/i, '');
      }
      appStore.mapData = parsedMap;
      appStore.mapId = parsedMap.source.mapId;
      return {
        activeMapId: parsedMap.source.mapId,
        mapName: parsedMap.source.name,
        theaterCount: 1,
      };
    },
  });
  await flushMicrotasks();
  sent.length = 0;

  win.dispatchMessage({
    source: parent,
    origin: 'wenyou-sandbox://app',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'load_project',
      requestId: 'req-fmg-map-1',
      payload: {
        fileName: '高卢战区.map',
        projectJson: fixtureSource,
        forceOverwrite: true,
      },
    },
  });
  await flushMicrotasks();

  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].options?.fileName, '高卢战区.map');
  assert.equal(capturedCalls[0].options?.forceOverwrite, true);
  const loaded = sent.find(item => item.message.type === 'project_loaded');
  assert.ok(loaded, '应回复 project_loaded');
  assert.equal(loaded.message.requestId, 'req-fmg-map-1');
  assert.equal(loaded.message.payload.ok, true);
  assert.equal(loaded.message.payload.mapName, '高卢战区');
  assert.ok(loaded.message.payload.activeMapId);

  // 同时验证 parseWorkingMap fallbackName 与 importProjectFromBridge .map 分支签名兼容
  const fallbackMap = parseWorkingMap(fixtureSource, '自定义底图名');
  assert.ok(fallbackMap.source.mapId);
  await assert.rejects(
    () => importProjectFromBridge('not-a-valid-fmg-map', { fileName: 'broken.map' }),
    /FMG|行数不足/,
  );

  bridge.destroy();
});

test('workspace 隔离库名解析：无参数保持原库名，不同 workspace 物理隔离', () => {
  assert.equal(resolveWorkspaceScopeFromUrl(''), null);
  assert.equal(resolveWorkspaceScopeFromUrl('?foo=bar'), null);
  assert.equal(resolveWorkspaceScopeFromUrl('?workspace=%20%20'), null);
  assert.equal(resolveWorkspaceScopeFromUrl('?workspace=world%2Falpha'), 'world/alpha');

  assert.equal(resolveTheaterDbName(null), 'wenyou-theaters');
  assert.equal(resolveTheaterDbName(''), 'wenyou-theaters');

  const dbA = resolveTheaterDbName('world/alpha');
  const dbB = resolveTheaterDbName('world/beta');
  assert.match(dbA, /^wenyou-pixi-theaters-[0-9a-f]{8}$/);
  assert.match(dbB, /^wenyou-pixi-theaters-[0-9a-f]{8}$/);
  assert.notEqual(dbA, dbB);
  assert.equal(dbA, resolveTheaterDbName('world/alpha'));
});

test('bridge 透传 workspaceKey、重放启动早期消息并处理 reset_sandbox', async () => {
  resetAppStore();
  const { win, parent, sent } = createMockWindow(true);
  let resetCalls = 0;

  const earlyPing = {
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'early-1' },
  };
  const bridge = initMapBridge({
    win,
    doc: null,
    workspaceScope: 'ws-url-alpha',
    earlyMessages: [earlyPing],
    listTheaters: async () => [],
    resetSandbox: async () => {
      resetCalls += 1;
      appStore.mapData = null;
      appStore.mapId = '';
      appStore.emit('map:cleared');
    },
  });
  await flushMicrotasks();

  const initReady = sent.find(item => item.message.type === 'ready');
  assert.ok(initReady, '应发送初始 ready');
  assert.equal(initReady.message.payload.workspaceKey, 'ws-url-alpha');

  const earlyPong = sent.find(item => item.message.type === 'pong' && item.message.requestId === 'early-1');
  assert.ok(earlyPong, '应重放启动早期收到的 ping 并回复 pong');
  assert.equal(earlyPong.message.payload.workspaceKey, 'ws-url-alpha');

  // sync_context 更新 workspaceKey 后，后续消息附带新 workspaceKey
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: {
      protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
      type: 'sync_context',
      payload: {
        worldId: 'w-south',
        worldTitle: '南境',
        currentEra: '建元二年',
        viewer: 'gm',
        workspaceKey: 'ws-ctx-beta',
      },
    },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'context_acked');
  assert.equal(sent[0].message.payload.workspaceKey, 'ws-ctx-beta');

  // reset_sandbox 清空并回复单次 ready（附带 requestId 与 workspaceKey）
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'reset_sandbox', requestId: 'req-reset-1' },
  });
  await flushMicrotasks();
  assert.equal(resetCalls, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'ready');
  assert.equal(sent[0].message.requestId, 'req-reset-1');
  assert.equal(sent[0].message.payload.activeMapId, null);
  assert.equal(sent[0].message.payload.theaterCount, 0);
  assert.equal(sent[0].message.payload.workspaceKey, 'ws-ctx-beta');

  bridge.destroy();
});

test('createImageTheaterFromBridge 在异步 probeImageDimensions 期间立即持有切换锁防 TOCTOU 重入', async () => {
  resetAppStore();
  const prevImage = globalThis.Image;
  let rejectProbe;
  try {
    globalThis.Image = class HangingImage {
      constructor() {
        this.crossOrigin = '';
      }
      set src(_url) {
        rejectProbe = () => this.onerror?.(new Error('probe aborted'));
      }
    };

    const first = createImageTheaterFromBridge({
      name: '并发测试图',
      imageUrl: 'wenyou-asset://vault?path=slow.png',
    });

    // 在 probe 尚未结束前，切换锁必须已生效
    assert.equal(appStore.isSwitchingMap, true);

    await assert.rejects(
      () => createImageTheaterFromBridge({ name: '二次重入', imageUrl: 'wenyou-asset://vault?path=second.png' }),
      /正在切换战区/,
    );

    rejectProbe();
    await assert.rejects(() => first, /图片底图加载失败/);
    // 失败后锁必须干净释放
    assert.equal(appStore.isSwitchingMap, false);
  } finally {
    if (prevImage) globalThis.Image = prevImage;
    else delete globalThis.Image;
  }
});

test('bridgeToken 令牌门禁：从 URL 解析并拦截缺失/伪造令牌的高危控制指令，仅放行匹配令牌', async () => {
  resetAppStore();
  assert.equal(resolveBridgeTokenFromUrl(''), null);
  assert.equal(resolveBridgeTokenFromUrl('?workspace=demo'), null);
  assert.equal(resolveBridgeTokenFromUrl('?workspace=demo&bridgeToken=tok-abc-123'), 'tok-abc-123');

  const { win, parent, sent } = createMockWindow(true, 'http:', '?bridgeToken=secret-token-xyz');
  let importCalls = 0;
  let exportCalls = 0;
  let resetCalls = 0;
  let createImgCalls = 0;

  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () => [],
    importProject: async () => {
      importCalls += 1;
      return { activeMapId: 'm1', mapName: 'm1', theaterCount: 1 };
    },
    exportProject: async () => {
      exportCalls += 1;
      return { projectJson: '{"ok":true}', activeMapId: 'm1', mapName: 'm1', theaterCount: 1 };
    },
    resetSandbox: async () => {
      resetCalls += 1;
    },
    createImageTheater: async () => {
      createImgCalls += 1;
      return { activeMapId: 'm-img', mapName: 'img', cellCount: 10, theaterCount: 1 };
    },
  });
  await flushMicrotasks();
  sent.length = 0;

  // 1) 缺失令牌或错误令牌的高危控制指令必须全部拒绝
  const forgedCommands = [
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'load_project', requestId: 'f1', payload: { fileName: 'a.json', projectJson: '{}' } },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'load_project', requestId: 'f2', bridgeToken: 'wrong', payload: { fileName: 'a.json', projectJson: '{}' } },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'reset_sandbox', requestId: 'f3' },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'reset_sandbox', requestId: 'f4', bridgeToken: 'wrong' },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'request_export_project', requestId: 'f5' },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'request_export_project', requestId: 'f6', bridgeToken: 'wrong' },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'create_image_theater', requestId: 'f7', payload: { name: 'bad', imageUrl: 'wenyou-asset://vault?path=a.png' } },
    { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'create_image_theater', requestId: 'f8', bridgeToken: 'wrong', payload: { name: 'bad', imageUrl: 'wenyou-asset://vault?path=a.png' } },
  ];
  for (const data of forgedCommands) {
    win.dispatchMessage({ source: parent, origin: 'http://127.0.0.1:5179', data });
  }
  await flushMicrotasks();
  assert.equal(importCalls, 0);
  assert.equal(exportCalls, 0);
  assert.equal(resetCalls, 0);
  assert.equal(createImgCalls, 0);
  assert.equal(sent.length, 0);

  // 2) ping / sync_context 允许不带令牌（但携带错误令牌时仍拒绝）
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'p-wrong', bridgeToken: 'wrong' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 0);

  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'p-ok' },
  });
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'pong');

  // 3) 携带合法 bridgeToken 的 4 类控制指令全部放行
  sent.length = 0;
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'load_project', requestId: 'ok-load', bridgeToken: 'secret-token-xyz', payload: { fileName: 'a.json', projectJson: '{}' } },
  });
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'request_export_project', requestId: 'ok-exp', bridgeToken: 'secret-token-xyz' },
  });
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'create_image_theater', requestId: 'ok-img', bridgeToken: 'secret-token-xyz', payload: { name: 'ok', imageUrl: 'wenyou-asset://vault?path=a.png' } },
  });
  win.dispatchMessage({
    source: parent,
    origin: 'http://127.0.0.1:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'reset_sandbox', requestId: 'ok-reset', bridgeToken: 'secret-token-xyz' },
  });
  await flushMicrotasks();
  assert.equal(importCalls, 1);
  assert.equal(exportCalls, 1);
  assert.equal(createImgCalls, 1);
  assert.equal(resetCalls, 1);
  assert.equal(sent.length, 4);

  bridge.destroy();
});

test('http(s) 沙盘未收到合法宿主握手前禁止向 * 广播 autosave_project，握手后仅发精确 origin', async () => {
  resetAppStore();
  const map = parseWorkingMap(fixtureSource);
  appStore.mapData = map;
  appStore.mapId = map.source.mapId;

  const { win, parent, sent } = createMockWindow(true, 'http:');
  const bridge = initMapBridge({
    win,
    doc: null,
    listTheaters: async () => [{ mapId: map.source.mapId, name: map.source.name }],
    readTheater: async () => undefined,
  });
  await flushMicrotasks();
  sent.length = 0;

  // 1) 未握手状态下触发 project:autosaved -> 绝不向 '*' 广播整份工程 JSON
  appStore.emit('project:autosaved');
  await flushMicrotasks();
  assert.equal(sent.filter(item => item.message.type === 'autosave_project').length, 0);

  // 2) 公网非法宿主尝试握手必须被拒绝，仍不能触发 autosave 广播
  win.dispatchMessage({
    source: parent,
    origin: 'https://evil.example',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'evil-ping' },
  });
  appStore.emit('project:autosaved');
  await flushMicrotasks();
  assert.equal(sent.length, 0);

  // 3) 收到合法私有局域网宿主握手后，project:autosaved 仅发往该精确 origin
  win.dispatchMessage({
    source: parent,
    origin: 'http://192.168.1.25:5179',
    data: { protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: 'ping', requestId: 'lan-ping' },
  });
  await flushMicrotasks();
  sent.length = 0;

  appStore.emit('project:autosaved');
  await flushMicrotasks();
  const autosave = sent.find(item => item.message.type === 'autosave_project');
  assert.ok(autosave, '合法握手后应发送 autosave_project');
  assert.equal(autosave.targetOrigin, 'http://192.168.1.25:5179');
  assert.notEqual(autosave.targetOrigin, '*');

  bridge.destroy();
});

function setupAutosave(t) {
  resetAppStore();
  appStore.mapData = buildImageHexMapData(createImageBaseSpec({
    name: '自动暂存', width: 300, height: 180, imageUrl: 'wenyou-asset://vault?path=sample.png',
  }));
  appStore.mapId = appStore.mapData.source.mapId;

  // 读请求在微任务中完成，写事务由测试显式提交，控制 saveTheater 的完成顺序。
  const writes = [];
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  const db = {
    transaction(_name, mode) {
      const tx = {};
      if (mode === 'readwrite') writes.push(tx);
      tx.objectStore = () => ({
        transaction: tx, get: () => request(), getKey: () => request(),
        put(value, key) { if (key === appStore.mapId) tx.snapshot = value; },
        delete() {},
      });
      return tx;
    },
  };
  const elements = [];
  function createElement() {
    const node = Object.assign(new EventTarget(), {
      style: {}, append() {}, appendChild() {}, setAttribute() {}, replaceChildren() {},
    });
    elements.push(node);
    return node;
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, sent } = createMockWindow();
  const globals = {
    window: Object.assign(win, { setTimeout, clearTimeout, confirm: t.mock.fn(() => false) }),
    document: { createElement, addEventListener() {} },
    Option: class {},
    indexedDB: { open: () => request(db) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
  }
  const bridge = initMapBridge({ win, doc: null });
  const subscriptions = t.mock.method(appStore, 'on');
  t.after(() => {
    for (const { arguments: args } of subscriptions.mock.calls) appStore.off(...args);
    bridge.destroy();
    db.onclose?.();
    resetAppStore();
  });
  initTheaterSwitcher(createElement());
  const saved = t.mock.fn();
  appStore.on('project:autosaved', saved);
  return { writes, saved, sent, remove: elements.find(node => node.id === 'delete-theater') };
}

test('实体编辑写入期间改变战场视角，仅在最新事务提交后通知宿主一次', async (t) => {
  const battle = JSON.parse(await fs.readFile(new URL('./fixtures/field-battle/sample.json', import.meta.url), 'utf8'));
  const { writes, saved, sent } = setupAutosave(t);
  appStore.fieldBattles = [battle];
  appStore.mapData.states[1].name = '新国名';
  appStore.emit('entity:changed');
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(writes.length, 1);

  battle.view.x += 10;
  appStore.emit('fieldbattle:changed', { battleId: battle.id, kind: 'view' });
  t.mock.timers.tick(500);
  assert.equal(writes.length, 1);
  writes[0].oncomplete();
  await nextTurn();
  assert.equal(saved.mock.callCount(), 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].snapshot.fieldBattles[0].view, battle.view);
  writes[1].oncomplete();
  await nextTurn();
  assert.equal(saved.mock.callCount(), 1);
  const messages = sent.filter(({ message }) => message.type === 'autosave_project');
  assert.equal(messages.length, 1);
  const [latest] = JSON.parse(messages[0].message.payload.projectJson).theaters;
  assert.equal(latest.map.states[1].name, '新国名');
  assert.deepEqual(latest.fieldBattles[0].view, battle.view);

  // 通知已消费，后续单独移动视角只写本地。
  battle.view.x += 10;
  appStore.emit('fieldbattle:changed', { battleId: battle.id, kind: 'view' });
  t.mock.timers.tick(500);
  await nextTurn();
  writes[2].oncomplete();
  await nextTurn();
  assert.equal(saved.mock.callCount(), 1);
});

test('取消删除战区后，原有防抖计时到期仍会保存并通知宿主', async (t) => {
  const { writes, saved, remove } = setupAutosave(t);
  const leaving = t.mock.fn();
  appStore.on('theater:leaving', leaving);
  appStore.emit('entity:changed');
  t.mock.timers.tick(250);
  remove.dispatchEvent(new Event('click'));
  await nextTurn();
  assert.equal(window.confirm.mock.callCount(), 1);
  assert.equal(writes.length, 0);
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(writes.length, 1);
  writes[0].oncomplete();
  await nextTurn();
  assert.equal(saved.mock.callCount(), 1);
  assert.equal(leaving.mock.callCount(), 0);
});

test('intentional clear sends durable empty state and discards an old in-flight autosave', async () => {
  resetAppStore();
  const { win, sent } = createMockWindow(true);
  const map = parseWorkingMap(fixtureSource);
  appStore.mapData = map;
  appStore.mapId = map.source.mapId;
  let releaseRead;
  let pendingRead = false;
  let empty = false;
  const bridge = initMapBridge({
    win, doc: null,
    workspaceScope: 'ws-a',
    listTheaters: async () => pendingRead ? await new Promise((resolve) => { releaseRead = resolve; }) : [],
    readIntentionallyEmpty: async () => empty,
  });
  try {
    await flushMicrotasks();
    sent.length = 0;
    pendingRead = true;
    appStore.emit('project:autosaved');
    assert.equal(typeof releaseRead, 'function');
    pendingRead = false;
    empty = true;
    appStore.mapData = null;
    appStore.mapId = '';
    appStore.emit('map:cleared');
    releaseRead([]);
    await flushMicrotasks();
    assert.equal(sent.some(({ message }) => message.type === 'autosave_project'), false);
    const ready = sent.find(({ message }) => message.type === 'ready');
    assert.equal(ready?.message.payload.activeMapId, null);
    assert.equal(ready?.message.payload.intentionallyEmpty, true);
  } finally {
    bridge.destroy();
    resetAppStore();
  }
});

test("多战区自动保存复用未改动 JSON，改名、导入、删除、工作区变更均废弃旧片段", async () => {
	resetAppStore();
	const { win, parent, sent } = createMockWindow();
	function makeMap(mapId) {
		return buildImageHexMapData(createImageBaseSpec({
			mapId, name: mapId, width: 300, height: 180, gridPreset: "coarse",
			imageUrl: "wenyou-asset://vault?path=sample.png",
		}));
	}
	const active = makeMap('active-"quoted"');
	const other = makeMap("other");
	appStore.mapData = active;
	appStore.mapId = active.source.mapId;
	const archived = {
		version: 4, mapData: other, garrisons: [], battle: appStore.battle, fieldBattles: [], tacticalItems: [],
	};
	const catalog = [active.source, other.source];
	let reads = 0;
	let conversions = 0;
	const heights = other.cells.h;
	heights[Symbol.iterator] = function* () {
		conversions++;
		yield* Uint8Array.prototype.values.call(this);
	};
	const bridge = initMapBridge({
		win, doc: null, listTheaters: async () => catalog,
		readTheater: async (id) => {
			assert.equal(id, other.source.mapId);
			reads++;
			return archived;
		},
	});
	async function save() {
		sent.length = 0;
		appStore.emit("project:autosaved");
		await flushMicrotasks();
		const messages = sent.filter(({ message }) => message.type === "autosave_project");
		assert.equal(messages.length, 1);
		const payload = messages[0].message.payload;
		const archive = JSON.parse(payload.projectJson);
		assert.equal(archive.activeMapId, active.source.mapId);
		assert.equal(archive.theaters.length, payload.theaterCount);
		return archive.theaters;
	}
	try {
		const initial = await save();
		assert.equal(initial.length, 2);
		active.cells.h[0] = 57;
		appStore.emit("brush:painted", { cells: 1 });
		assert.equal((await save())[0].map.heights[0], 57);
		appStore.tacticalItems.push({
			id: "arrow", type: "arrow", points: [[1, 2], [3, 4]], color: "#123456", width: 3,
		});
		appStore.emit("tactical-change");
		const edited = await save();
		assert.deepEqual(edited[0].tacticalItems, appStore.tacticalItems);
		assert.deepEqual(edited[1], initial[1]);
		assert.deepEqual([reads, conversions], [1, 1]);
		other.source.name = "新战区名";
		assert.equal((await save())[1].map.name, other.source.name);
		assert.equal(reads, 2);
		other.cells.h[0] = 62;
		appStore.emit("map:loading");
		appStore.emit("map:loaded", active);
		assert.equal((await save())[1].map.heights[0], 62);
		catalog.pop();
		assert.equal((await save()).length, 1);
		other.cells.h[0] = 77;
		catalog.push(other.source);
		assert.equal((await save())[1].map.heights[0], 77);
		other.cells.h[0] = 88;
		win.dispatchMessage({
			source: parent, origin: "wenyou-sandbox://app",
			data: {
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL, type: "sync_context",
				payload: { worldId: "world", worldTitle: "测试", currentEra: "era", workspaceKey: "new-workspace" },
			},
		});
		assert.equal((await save())[1].map.heights[0], 88);
		assert.deepEqual([reads, conversions], [5, 5]);
	} finally {
		bridge.destroy();
		resetAppStore();
	}
});
