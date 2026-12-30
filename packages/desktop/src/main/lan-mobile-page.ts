/**
 * 手机端观察页（PWA）：单个 HTML 字符串 + manifest，零外部请求（无 CDN、无第三方脚本）。
 *
 * 设计约束：
 * - token 只从 URL `?t=` 读一次，随后存 sessionStorage，并用 history.replaceState 抹掉地址栏
 *   （截图/分享时不再外泄）；「添加到主屏幕」后没有 URL 参数时提供手动重输入口。
 * - 四个底部 Tab：局势与待裁定 / 台账与国策 / 设定与地图 / 对话与控制。
 * - 第 4 个 Tab 复用现有 /api/snapshot + /api/stream（SSE），带 ping 心跳 watchdog 自动重连；
 *   remoteControl 为 true 时才出现输入框、中止按钮与「允许一次 / 拒绝」审批卡。
 */

/** PWA manifest：独立窗口 + 跟随系统深浅色。 */
export function renderMobileManifest(): string {
	return JSON.stringify({
		name: "司命 · 文游工作台",
		short_name: "司命",
		start_url: "/",
		scope: "/",
		display: "standalone",
		background_color: "#0b0d10",
		theme_color: "#0b0d10",
		icons: [{ src: "/icon.png", sizes: "1024x1024", type: "image/png", purpose: "any" }],
	});
}

const MOBILE_CSS = `
:root {
	color-scheme: light dark;
	--bg: #f6f5f2;
	--surface: #ffffff;
	--surface-2: #f0eeea;
	--ink: #14161a;
	--ink-2: #3c4048;
	--ink-dim: #61656e;
	--line: #dcd8d0;
	--accent: #8a5a12;
	--on-accent: #ffffff;
	--amber-bg: #fff4d6;
	--amber-line: #d9a53a;
	--amber-ink: #6b4406;
	--ok: #1f6f43;
	--warn: #8a2d10;
	--serif: "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "STSong", "SimSun", serif;
}
@media (prefers-color-scheme: dark) {
	:root {
		--bg: #0b0d10;
		--surface: #15181d;
		--surface-2: #1d2128;
		--ink: #eef0f3;
		--ink-2: #c8ccd3;
		--ink-dim: #949aa4;
		--line: #2a2f38;
		--accent: #f0c060;
		--on-accent: #14161a;
		--amber-bg: #2b2113;
		--amber-line: #a8792a;
		--amber-ink: #f6d992;
		--ok: #6ad19a;
		--warn: #f08a72;
	}
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); }
body {
	font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
	padding-bottom: calc(64px + env(safe-area-inset-bottom));
	-webkit-text-size-adjust: 100%;
}
header {
	position: sticky; top: 0; z-index: 5;
	padding: calc(10px + env(safe-area-inset-top)) 16px 10px;
	background: var(--surface); border-bottom: 1px solid var(--line);
	display: flex; align-items: center; gap: 10px;
}
header h1 { font-size: 16px; margin: 0; flex: 1; font-weight: 600; }
header .era { font-size: 12px; color: var(--ink-dim); }
main { padding: 12px 14px 24px; max-width: 720px; margin: 0 auto; }
section.card {
	background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
	padding: 12px 14px; margin-bottom: 12px;
}
section.amber { background: var(--amber-bg); border-color: var(--amber-line); color: var(--amber-ink); }
h2 { font-size: 15px; margin: 0 0 8px; font-weight: 600; }
h3 { font-size: 14px; margin: 12px 0 6px; font-weight: 600; color: var(--ink-2); }
p { margin: 6px 0; color: var(--ink-2); white-space: pre-wrap; word-break: break-word; }
.tag {
	display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px;
	border: 1px solid var(--line); color: var(--ink-dim); margin-right: 6px;
}
.tag.draft { border-color: var(--amber-line); color: var(--amber-ink); background: var(--amber-bg); }
.src {
	display: inline-block; font-size: 11px; padding: 1px 6px; margin: 0 4px 4px 0;
	border-radius: 6px; border: 1px solid var(--line); background: var(--surface-2);
	color: var(--accent); text-decoration: none;
}
button, select, input, textarea { font: inherit; color: inherit; }
button {
	background: var(--surface-2); border: 1px solid var(--line); border-radius: 9px;
	padding: 8px 12px; min-height: 38px;
}
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); font-weight: 600; }
button.danger { color: var(--warn); border-color: var(--warn); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row > * { min-width: 0; }
select, input[type="text"], textarea {
	background: var(--surface-2); border: 1px solid var(--line); border-radius: 9px;
	padding: 8px 10px; width: 100%;
}
textarea { min-height: 68px; resize: vertical; }
nav.tabs {
	position: fixed; left: 0; right: 0; bottom: 0; z-index: 10;
	display: grid; grid-template-columns: repeat(4, 1fr);
	background: var(--surface); border-top: 1px solid var(--line);
	padding-bottom: env(safe-area-inset-bottom);
}
nav.tabs button {
	background: none; border: 0; border-radius: 0; padding: 10px 4px 12px;
	min-height: 56px; font-size: 11px; color: var(--ink-dim); display: grid; gap: 2px;
}
nav.tabs button[aria-selected="true"] { color: var(--accent); font-weight: 600; }
nav.tabs .glyph { font-size: 17px; line-height: 1; }
.policy {
	--serif:
		"Source Han Serif SC", "思源宋体", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "STSong",
		"SimSun", "宋体", serif;
	font-family: var(--serif);
}
.doc {
	font-family: var(--serif); font-size: 16px; line-height: 1.85; color: var(--ink);
	white-space: pre-wrap; word-break: break-word;
}
.mapwrap { overflow: auto; -webkit-overflow-scrolling: touch; border-radius: 10px; background: var(--surface-2); }
.mapwrap img { display: block; width: 100%; height: auto; transition: width .15s ease; }
.empty { color: var(--ink-dim); font-size: 13px; padding: 10px 0; }
.hint { color: var(--ink-dim); font-size: 12px; }
.sr-only {
	position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
	overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.drawer {
	position: fixed; inset: auto 0 0 0; z-index: 20; max-height: 72vh; overflow: auto;
	width: 100%; max-width: none; margin: 0; border: 0; color: var(--ink);
	background: var(--surface); border-top: 1px solid var(--line);
	border-radius: 16px 16px 0 0; padding: 14px 16px calc(16px + env(safe-area-inset-bottom));
	box-shadow: 0 -12px 40px rgba(0, 0, 0, .28);
}
.drawer:not([open]) { display: none; }
.drawer::backdrop { background: rgba(0, 0, 0, .45); }
.drawer.fallback[open] { display: block; box-shadow: 0 0 0 100vmax rgba(0, 0, 0, .45); }
.msg { border-bottom: 1px dashed var(--line); padding: 6px 0; font-size: 13px; }
.msg b { color: var(--accent); font-weight: 600; }
.pill { font-size: 11px; border-radius: 999px; padding: 2px 8px; background: var(--surface-2); color: var(--ink-dim); }
.pill.live { color: var(--ok); }
.clock { margin: 8px 0; }
.clock .bar { height: 7px; border-radius: 4px; background: var(--surface-2); overflow: hidden; }
.clock .bar span { display: block; height: 100%; background: var(--accent); }
table.metrics { width: 100%; border-collapse: collapse; font-size: 13px; }
table.metrics th, table.metrics td { text-align: left; padding: 3px 6px; border-bottom: 1px solid var(--line); }
.error { color: var(--warn); font-size: 13px; }
`;

const MOBILE_JS = `
(function () {
	var TOKEN_KEY = "siming-lan-token";
	var WINDOW = 30;
	var state = {
		token: null, worlds: [], world: null, overview: null, tab: "briefing",
		snapshot: null, stream: null, streamFailures: 0, lastPing: 0, watchdog: null,
		selectedSession: null, drafts: Object.create(null), sending: Object.create(null), live: Object.create(null),
		ledgerFilter: "all", mapIndex: 0, mapZoom: 0
	};
	var chatCards = new Map();
	var drawerTrigger = null;

	function el(id) { return document.getElementById(id); }
	function text(node, value) { node.textContent = value == null ? "" : String(value); }
	function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
	function make(tag, className, value) {
		var node = document.createElement(tag);
		if (className) node.className = className;
		if (value != null) node.textContent = String(value);
		return node;
	}
	function withToken(path) {
		return path + (path.indexOf("?") === -1 ? "?" : "&") + "t=" + encodeURIComponent(state.token || "");
	}
	function scrubUrl(url) { return withToken(url); }

	function readToken() {
		var params = new URLSearchParams(window.location.search);
		var fromUrl = params.get("t");
		if (fromUrl) {
			try { window.sessionStorage.setItem(TOKEN_KEY, fromUrl); } catch (error) {}
			params.delete("t");
			var query = params.toString();
			var clean = window.location.pathname + (query ? "?" + query : "") + window.location.hash;
			try { window.history.replaceState(null, "", clean); } catch (error) {}
			return fromUrl;
		}
		try { return window.sessionStorage.getItem(TOKEN_KEY); } catch (error) { return null; }
	}

	function saveToken(value) {
		state.token = value;
		try { window.sessionStorage.setItem(TOKEN_KEY, value); } catch (error) {}
	}

	function api(path, options) {
		var init = options || {};
		init.headers = init.headers || {};
		if (init.method && init.method !== "GET") init.headers.Authorization = "Bearer " + (state.token || "");
		init.cache = "no-store";
		return fetch(scrubUrl(path), init).then(function (response) {
			if (response.status === 401) {
				var error = new Error("unauthorized");
				error.code = 401;
				throw error;
			}
			if (!response.ok) {
				var failure = new Error("http " + response.status);
				failure.code = response.status;
				throw failure;
			}
			return response.json();
		});
	}

	function showTokenScreen(message) {
		var screen = el("token-screen");
		screen.hidden = false;
		el("app").hidden = true;
		if (message) text(el("token-error"), message);
	}

	function hideTokenScreen() {
		el("token-screen").hidden = true;
		el("app").hidden = false;
		el("token-error").textContent = "";
	}

	function submitTokenForm() {
		var value = el("token-input").value.trim();
		if (!value) return;
		var token = value;
		var match = value.match(/[?&]t=([^&\\s]+)/);
		if (match) token = decodeURIComponent(match[1]);
		saveToken(token);
		start();
	}

	function setTab(tab) {
		state.tab = tab;
		var tabs = document.querySelectorAll("nav.tabs button");
		for (var index = 0; index < tabs.length; index++) {
			var button = tabs[index];
			var selected = button.getAttribute("data-tab") === tab;
			button.setAttribute("aria-selected", String(selected));
			button.tabIndex = selected ? 0 : -1;
		}
		["briefing", "ledger", "atlas", "chat"].forEach(function (name) {
			el("panel-" + name).hidden = name !== tab;
		});
		if (tab === "chat") {
			loadSnapshot();
			openStream();
		}
	}

	function renderWorldSelect() {
		var select = el("world-select");
		clear(select);
		state.worlds.forEach(function (world) {
			var option = document.createElement("option");
			option.value = world.worldKey;
			option.textContent = world.worldTitle + (world.currentEra ? " · " + world.currentEra : "");
			if (state.world === world.worldKey) option.selected = true;
			select.appendChild(option);
		});
		select.hidden = state.worlds.length < 2;
	}

	function sourceChips(refs) {
		var row = make("div");
		if (!refs || !refs.length) return row;
		refs.forEach(function (ref) {
			var chip = make("button", "src", "[" + ref + "]");
			chip.type = "button";
			chip.addEventListener("click", function () { openSource(ref); });
			row.appendChild(chip);
		});
		return row;
	}

	function openSource(sourceId) {
		var drawer = el("drawer");
		var body = el("drawer-body");
		clear(body);
		var loading = body.appendChild(make("p", "empty", "正在读取原话上下文…"));
		drawerTrigger = document.activeElement;
		if (typeof drawer.showModal === "function") {
			if (!drawer.open) drawer.showModal();
		} else {
			drawer.classList.add("fallback");
			drawer.setAttribute("open", "");
		}
		el("drawer-close").focus();
		api("/api/wenyou/source?world=" + encodeURIComponent(state.world || "") +
			"&sourceId=" + encodeURIComponent(sourceId) + "&window=" + WINDOW)
			.then(function (context) {
				if (body.firstChild !== loading) return;
				clear(body);
				body.appendChild(make("h2", null, "原话回溯 · " + (context.groupName || "")));
				body.appendChild(make("p", "hint", "共 " + (context.totalGroupMessages || context.messages.length) +
					" 条，当前窗口 ±" + (context.windowSize || WINDOW) + " 条"));
				(context.messages || []).forEach(function (message) {
					var item = make("div", "msg");
					item.appendChild(make("b", null, message.sender || "?"));
					item.appendChild(document.createTextNode(" " + (message.timestamp || "")));
					item.appendChild(make("div", null, message.text || ""));
					body.appendChild(item);
				});
			})
			.catch(function () {
				if (body.firstChild !== loading) return;
				clear(body);
				body.appendChild(make("p", "error", "读取失败：链接可能已过期，请回到桌面端重新开启互联。"));
			});
	}

	function restoreDrawerFocus() {
		if (el("drawer").hasAttribute("open")) return;
		var trigger = drawerTrigger;
		drawerTrigger = null;
		if (trigger && document.contains(trigger)) trigger.focus();
	}

	function closeDrawer() {
		var drawer = el("drawer");
		if (typeof drawer.close === "function") {
			drawer.close();
		} else {
			drawer.removeAttribute("open");
			restoreDrawerFocus();
		}
	}

	function renderBriefing() {
		var panel = el("panel-briefing");
		clear(panel);
		var overview = state.overview;
		if (!overview) {
			panel.appendChild(make("p", "empty", "暂无世界数据。"));
			return;
		}
		var pending = (overview.pendingRulings || []).filter(function (item) { return item.status === "pending"; });
		if (pending.length) {
			var card = make("section", "card amber");
			card.appendChild(make("h2", null, "待裁定 · " + pending.length + " 项"));
			pending.forEach(function (item) {
				var block = make("div");
				block.appendChild(make("div", "tag draft", item.originLabel || "待裁定"));
				block.appendChild(make("h3", null, item.title));
				if (item.detail) block.appendChild(make("p", null, item.detail));
				if (item.faction) block.appendChild(make("span", "tag", item.faction));
				if (item.turnLabel) block.appendChild(make("span", "tag", item.turnLabel));
				block.appendChild(sourceChips(item.sourceRefs));
				card.appendChild(block);
			});
			panel.appendChild(card);
		}
		var briefings = overview.briefings || [];
		if (!briefings.length) {
			panel.appendChild(make("p", "empty", "还没有局势书。在桌面端让司命发布一份即可。"));
		}
		briefings.forEach(function (briefing) {
			var card = make("section", "card");
			card.appendChild(make("h2", null, briefing.title));
			card.appendChild(make("p", "hint", (briefing.turnLabel || "") + " · " + (briefing.createdAt || "")));
			card.appendChild(make("h3", null, "核心结论"));
			card.appendChild(make("p", null, briefing.headline || "（无）"));
			var progress = briefing.progressItems || [];
			if (progress.length) {
				card.appendChild(make("h3", null, "进度"));
				progress.forEach(function (item) {
					card.appendChild(make("span", "tag", item.status));
					card.appendChild(make("p", null, (item.title || "") + "：" + (item.detail || "")));
					card.appendChild(sourceChips(item.sourceRefs));
				});
			}
			card.appendChild(make("h3", null, "外交局势"));
			card.appendChild(make("p", null, briefing.diplomacySummary || "（无）"));
			var checks = briefing.intelChecks || [];
			if (checks.length) {
				card.appendChild(make("h3", null, "情报核查"));
				checks.forEach(function (check) {
					card.appendChild(make("span", "tag", check.reliability));
					card.appendChild(make("p", null, (check.claim || "") + " → " + (check.verdict || "")));
					card.appendChild(sourceChips(check.sourceRefs));
				});
			}
			card.appendChild(make("h3", null, "战略判断"));
			card.appendChild(make("p", null, briefing.strategicJudgment || "（无）"));
			panel.appendChild(card);
		});
	}

	function wireLedgerFilters() {
		var filters = [["all", "全部"], ["unconfirmed_draft", "未定案草案"], ["settlement", "数值结算"], ["treaty", "条约"], ["military", "军事"], ["economy", "经济"], ["fact", "事实"]];
		var bar = el("ledger-filters");
		filters.forEach(function (entry) {
			var button = make("button", null, entry[1]);
			button.type = "button";
			button.value = entry[0];
			button.addEventListener("click", function () {
				state.ledgerFilter = entry[0];
				renderLedgerEntries();
			});
			bar.appendChild(button);
		});
	}

	function renderLedgerEntries() {
		el("ledger-filters").querySelectorAll("button").forEach(function (button) {
			var active = button.value === state.ledgerFilter;
			button.classList.toggle("primary", active);
			button.setAttribute("aria-pressed", String(active));
		});
		var panel = el("ledger-list");
		clear(panel);
		var entries = (state.overview.rollingLedger || []).filter(function (entry) {
			return state.ledgerFilter === "all" || entry.category === state.ledgerFilter;
		});
		if (!entries.length) panel.appendChild(make("p", "empty", "该分类没有台账记录。"));
		entries.forEach(function (entry) {
			var draft = entry.category === "unconfirmed_draft" || (entry.tag || "").indexOf("未定案草案") !== -1;
			var card = make("section", draft ? "card amber" : "card");
			card.appendChild(make("span", "tag" + (draft ? " draft" : ""), entry.tag || entry.category));
			if (entry.faction) card.appendChild(make("span", "tag", entry.faction));
			card.appendChild(make("p", null, entry.summary || ""));
			card.appendChild(make("p", "hint", entry.updatedAt || ""));
			card.appendChild(sourceChips(entry.sourceRefs));
			panel.appendChild(card);
		});
	}

	function renderLedger() {
		if (!state.overview) return;
		if (!el("ledger-filters").firstChild) wireLedgerFilters();
		renderLedgerEntries();
		var panel = el("ledger-policies");
		clear(panel);
		var policies = state.overview.policies || [];
		panel.appendChild(make("h2", null, "国策书案（" + policies.length + "）"));
		if (!policies.length) panel.appendChild(make("p", "empty", "还没有国策文书。"));
		policies.forEach(function (policy) {
			var card = make("section", "card policy");
			card.appendChild(make("h2", null, policy.serialNo + " · " + policy.title));
			card.appendChild(make("p", "hint", [policy.actor, policy.turnLabel, policy.createdAt].filter(Boolean).join(" · ")));
			var body = make("div", "doc", policy.content || "");
			card.appendChild(body);
			panel.appendChild(card);
		});
	}

	function renderAtlas() {
		var stateCard = el("atlas-state");
		var mapCard = el("atlas-map");
		var docCard = el("atlas-docs");
		clear(stateCard);
		clear(mapCard);
		clear(docCard);
		clear(el("doc-view"));
		var overview = state.overview;
		if (!overview) return;
		var world = overview.worldState;
		if (world) {
			stateCard.appendChild(make("h2", null, "核心状态"));
			stateCard.appendChild(make("p", "hint", world.currentEra + " · 第 " + world.currentTurn + " 回合"));
			(world.clocks || []).forEach(function (clock) {
				var wrapper = make("div", "clock");
				wrapper.appendChild(make("div", null, clock.title + " " + clock.current + "/" + clock.max));
				var bar = make("div", "bar");
				var fill = make("span");
				var ratio = clock.max > 0 ? Math.max(0, Math.min(1, clock.current / clock.max)) : 0;
				fill.style.width = Math.round(ratio * 100) + "%";
				bar.appendChild(fill);
				wrapper.appendChild(bar);
				if (clock.note) wrapper.appendChild(make("p", "hint", clock.note));
				stateCard.appendChild(wrapper);
			});
			(world.entities || []).forEach(function (entity) {
				stateCard.appendChild(make("h3", null, entity.name + (entity.status ? "（" + entity.status + "）" : "")));
				var table = make("table", "metrics");
				var head = table.createTHead().insertRow();
				["指标", "数值"].forEach(function (label) {
					var header = make("th", null, label);
					header.setAttribute("scope", "col");
					head.appendChild(header);
				});
				var body = table.createTBody();
				(entity.metrics || []).forEach(function (metric) {
					var row = body.insertRow();
					var label = make("th", null, metric.label || metric.key);
					label.setAttribute("scope", "row");
					row.appendChild(label);
					row.appendChild(make("td", null, String(metric.value) + (metric.unit || "")));
				});
				stateCard.appendChild(table);
			});
		} else {
			stateCard.appendChild(make("p", "empty", "该世界还没有 world-state.json。"));
		}

		var maps = overview.maps || [];
		mapCard.appendChild(make("h2", null, "态势图（" + maps.length + "）"));
		if (!maps.length) {
			mapCard.appendChild(make("p", "empty", "还没有登记地图。"));
		} else {
			var caption = mapCard.appendChild(make("p", "hint"));
			var wrap = make("div", "mapwrap");
			var image = document.createElement("img");
			var updateAtlasMap = function (zoomDelta) {
				if (zoomDelta) {
					var zoom = Math.max(0, Math.min(4, state.mapZoom + zoomDelta));
					if (state.mapZoom === zoom) return;
					state.mapZoom = zoom;
				} else {
					var current = maps[state.mapIndex];
					state.mapZoom = 0;
					text(caption, current.name + (current.yearLabel ? " · " + current.yearLabel : ""));
					image.alt = current.name || "态势图";
					image.src = scrubUrl(current.mobileUrl);
					wrap.scrollLeft = 0;
					wrap.scrollTop = 0;
				}
				image.style.width = (100 + state.mapZoom * 40) + "%";
			};
			updateAtlasMap();
			wrap.appendChild(image);
			mapCard.appendChild(wrap);
			var zoomRow = make("div", "row");
			var zoomOut = make("button", null, "缩小");
			var zoomIn = make("button", null, "放大");
			zoomOut.type = "button";
			zoomIn.type = "button";
			zoomOut.addEventListener("click", function () { updateAtlasMap(-1); });
			zoomIn.addEventListener("click", function () { updateAtlasMap(1); });
			zoomRow.appendChild(zoomOut);
			zoomRow.appendChild(zoomIn);
			if (maps.length > 1) {
				var next = make("button", null, "下一张");
				next.type = "button";
				next.addEventListener("click", function () {
					state.mapIndex = (state.mapIndex + 1) % maps.length;
					updateAtlasMap();
				});
				zoomRow.appendChild(next);
			}
			mapCard.appendChild(zoomRow);
		}

		var docs = overview.canonDocs || [];
		docCard.appendChild(make("h2", null, "设定与编年史（" + docs.length + "）"));
		if (!docs.length) docCard.appendChild(make("p", "empty", "还没有定稿文档。"));
		docs.forEach(function (doc) {
			var button = make("button", null, (doc.kind === "chronicle" ? "编年" : "设定") + " · " + doc.title);
			button.type = "button";
			button.setAttribute("aria-controls", "doc-view");
			button.setAttribute("aria-expanded", "false");
			button.style.display = "block";
			button.style.width = "100%";
			button.style.margin = "6px 0";
			button.addEventListener("click", function () { openDoc(doc.relPath, button); });
			docCard.appendChild(button);
		});
	}

	function openDoc(relPath, button) {
		var holder = el("doc-view");
		var expand = button.getAttribute("aria-expanded") !== "true";
		var buttons = el("atlas-docs").querySelectorAll("button");
		for (var index = 0; index < buttons.length; index++) {
			buttons[index].setAttribute("aria-expanded", String(expand && buttons[index] === button));
		}
		clear(holder);
		if (!expand) return;
		var loading = holder.appendChild(make("p", "empty", "正在读取定稿文档…"));
		api("/api/wenyou/canon?world=" + encodeURIComponent(state.world || "") +
			"&path=" + encodeURIComponent(relPath))
			.then(function (doc) {
				if (holder.firstChild !== loading) return;
				clear(holder);
				var card = make("section", "card");
				card.appendChild(make("h2", null, relPath.split("/").pop()));
				card.appendChild(make("div", "doc", doc.content || ""));
				holder.appendChild(card);
				holder.scrollIntoView({ behavior: "smooth", block: "start" });
			})
			.catch(function () {
				if (holder.firstChild !== loading) return;
				clear(holder);
				holder.appendChild(make("p", "error", "读取失败或该文档不在允许范围内。"));
			});
	}

	function syncComposerState() {
		var remote = !!(state.snapshot && state.snapshot.remoteControl);
		var disabled = !remote || !state.selectedSession;
		var sending = !!(state.selectedSession && state.sending[state.selectedSession]);
		el("composer-input").disabled = disabled;
		el("composer-send").disabled = disabled || sending;
		el("composer-abort").disabled = disabled;
	}

	function selectSession(sessionId) {
		// 即便赋回相同的文字也可能打断输入法，只有切换会话时才恢复草稿。
		if (state.selectedSession === sessionId) return;
		state.selectedSession = sessionId;
		el("composer-input").value = sessionId ? state.drafts[sessionId] || "" : "";
		syncComposerState();
	}

	function renderSessions(list) {
		var select = el("chat-session");
		select.hidden = false;
		if (!list.some(function (brief) { return brief.sessionId === state.selectedSession; })) {
			selectSession(list.length ? list[0].sessionId : null);
		}
		var options = list.length ? list : [{ sessionId: "", name: "暂无会话" }];
		while (select.options.length > options.length) select.remove(select.options.length - 1);
		options.forEach(function (brief, index) {
			var option = select.options[index] || select.appendChild(make("option"));
			var label = (brief.name || "会话") + (brief.readOnly ? "（只读）" : "");
			if (option.value !== brief.sessionId) option.value = brief.sessionId;
			if (option.textContent !== label) text(option, label);
		});
		select.value = state.selectedSession || "";
	}

	function createChatCard() {
		var card = make("section", "card");
		var head = card.appendChild(make("div", "row"));
		var error = card.appendChild(make("p", "error"));
		var body = card.appendChild(make("p")).appendChild(document.createTextNode(""));
		var todos = card.appendChild(make("div"));
		return { card: card, head: head, error: error, body: body, todos: todos };
	}

	function renderMessages(views) {
		var panel = el("chat-messages");
		var next = new Map();
		views.forEach(function (view, index) {
			var item = chatCards.get(view.sessionId) || createChatCard();
			next.set(view.sessionId, item);
			if (panel.children[index] !== item.card) panel.insertBefore(item.card, panel.children[index] || null);
			var head = item.head;
			clear(head);
			head.appendChild(make("h2", null, view.name || "会话"));
			if (view.agentActive) head.appendChild(make("span", "pill live", "运行中"));
			if (view.currentTool) head.appendChild(make("span", "pill", view.currentTool));
			if (view.queued) head.appendChild(make("span", "pill", "排队"));
			item.error.hidden = !view.lastError;
			text(item.error, view.lastError);
			item.body.data = state.live[view.sessionId] || view.assistantTail || "（暂无输出）";
			clear(item.todos);
			if (view.todos && view.todos.length) {
				item.todos.appendChild(make("h3", null, "待办"));
				view.todos.forEach(function (todo) {
					item.todos.appendChild(make("p", "hint", "[" + todo.status + "] " + todo.content));
				});
			}
		});
		chatCards.forEach(function (item, id) {
			if (!next.has(id)) item.card.remove();
		});
		chatCards = next;
	}

	function renderChat() {
		var snapshot = state.snapshot;
		el("chat-loading").hidden = true;
		renderSessions(snapshot.list || []);
		renderMessages(snapshot.views || []);
		var panel = el("chat-permissions");
		clear(panel);
		var permissions = snapshot.pendingPermissions || [];
		permissions.forEach(function (request) {
			var card = make("section", "card amber");
			card.appendChild(make("h2", null, "待审批 · " + (request.title || request.kind || "")));
			card.appendChild(make("p", null, request.message || ""));
			if (snapshot.remoteControl) {
				var row = make("div", "row");
				var allow = make("button", "primary", "允许一次");
				var deny = make("button", "danger", "拒绝");
				allow.type = "button";
				deny.type = "button";
				allow.addEventListener("click", function () { respondPermission(request.id, "allowOnce"); });
				deny.addEventListener("click", function () { respondPermission(request.id, "deny"); });
				row.appendChild(allow);
				row.appendChild(deny);
				card.appendChild(row);
			} else {
				card.appendChild(make("p", "hint", "桌面端未开启「允许远程控制」，请在电脑上处理。"));
			}
			panel.appendChild(card);
		});

		el("chat-composer").hidden = false;
		el("chat-readonly").hidden = !!snapshot.remoteControl;
		el("chat-controls").hidden = !snapshot.remoteControl;
		syncComposerState();
	}

	function sendPrompt(value) {
		var sessionId = state.selectedSession;
		var prompt = (value || "").trim();
		if (!sessionId || !prompt || state.sending[sessionId]) return;
		state.sending[sessionId] = true;
		syncComposerState();
		api("/api/sessions/" + encodeURIComponent(sessionId) + "/prompt", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: prompt })
		}).then(function () {
			delete state.sending[sessionId];
			var input = el("composer-input");
			if (state.drafts[sessionId] === value) delete state.drafts[sessionId];
			if (state.selectedSession === sessionId && input.value === value) input.value = "";
			syncComposerState();
			loadSnapshot();
		}).catch(function () {
			delete state.sending[sessionId];
			syncComposerState();
			alert("发送失败：会话可能已只读或已结束。");
		});
	}

	function abortRun() {
		var sessionId = state.selectedSession;
		if (!sessionId) return;
		api("/api/sessions/" + encodeURIComponent(sessionId) + "/abort", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}"
		}).then(loadSnapshot).catch(function () { alert("中止失败。"); });
	}

	function respondPermission(requestId, answer) {
		api("/api/permissions/" + encodeURIComponent(requestId) + "/respond", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ answer: answer })
		}).then(loadSnapshot).catch(function () { alert("应答失败。"); });
	}

	function loadSnapshot() {
		if (!state.token) return;
		return api("/api/snapshot").then(function (snapshot) {
			state.snapshot = snapshot;
			if (state.tab === "chat") renderChat();
		}).catch(function (error) {
			if (error.code === 401) showTokenScreen("访问令牌已失效，请回到桌面端重新开启跨设备互联。");
		});
	}

	function openStream() {
		if (!state.token || state.stream) return;
		state.lastPing = Date.now();
		var source = new EventSource(scrubUrl("/api/stream"));
		state.stream = source;
		source.addEventListener("hello", function () {
			state.lastPing = Date.now();
			state.streamFailures = 0;
		});
		source.addEventListener("ping", function () {
			state.lastPing = Date.now();
			state.streamFailures = 0;
		});
		source.addEventListener("view", function () {
			loadSnapshot();
		});
		source.addEventListener("list", function () {
			loadSnapshot();
		});
		source.addEventListener("perm", function () {
			loadSnapshot();
		});
		source.addEventListener("perm_resolved", function () {
			loadSnapshot();
		});
		source.addEventListener("event", function (message) {
			try {
				var data = JSON.parse(message.data);
				var event = data.event || {};
				if (event.type === "message_update" && event.assistantMessageEvent &&
					event.assistantMessageEvent.type === "text_delta") {
					var sessionId = data.sessionId;
					state.live[sessionId] = ((state.live[sessionId] || "") + (event.assistantMessageEvent.delta || "")).slice(-4000);
					var item = chatCards.get(sessionId);
					if (item) item.body.data = state.live[sessionId];
				}
			} catch (error) {}
		});
		source.onerror = function () {
			state.streamFailures += 1;
			if (source.readyState === EventSource.CLOSED || state.streamFailures > 5) {
				try { source.close(); } catch (error) {}
				state.stream = null;
				var delay = Math.min(15000, 800 * state.streamFailures);
				window.setTimeout(openStream, delay);
			}
		};
		// watchdog：半开连接（切网后常见）靠 ping 静默判活，超时主动重连（全局单例防泄漏）
		if (!state.watchdog) {
			state.watchdog = window.setInterval(function () {
				if (!state.stream) return;
				if (Date.now() - state.lastPing > 50000) {
					try { state.stream.close(); } catch (error) {}
					state.stream = null;
					openStream();
				}
			}, 15000);
		}
	}

	function renderHeader() {
		var overview = state.overview;
		text(el("world-title"), overview ? overview.worldTitle : "司命 · 文游工作台");
		text(el("world-era"), overview ? overview.currentEra || "" : "");
	}

	function loadWorlds() {
		return api("/api/wenyou/worlds").then(function (payload) {
			state.worlds = payload.worlds || [];
			if (!state.worlds.length) {
				text(el("world-title"), "没有找到文游世界");
				el("panel-briefing").appendChild(make("p", "empty", "在桌面端打开一个文游战役工作区后再回来。"));
				return null;
			}
			if (!state.world) state.world = state.worlds[0].worldKey;
			renderWorldSelect();
			return loadOverview();
		});
	}

	function loadOverview() {
		return api("/api/wenyou/overview?world=" + encodeURIComponent(state.world || "")).then(function (overview) {
			state.overview = overview;
			state.mapIndex = 0;
			state.mapZoom = 0;
			renderHeader();
			renderBriefing();
			renderLedger();
			renderAtlas();
		}).catch(function (error) {
			if (error.code === 401) showTokenScreen("访问令牌已失效，请回到桌面端重新开启跨设备互联。");
			else if (error.code === 404) {
				var panel = el("panel-briefing");
				clear(panel);
				panel.appendChild(make("p", "empty", "这个文游世界已不可用，请刷新。"));
			}
		});
	}

	function start() {
		if (!state.token) {
			showTokenScreen(null);
			return;
		}
		hideTokenScreen();
		loadWorlds();
		if (state.tab === "chat") {
			loadSnapshot();
			openStream();
		}
	}

	function wire() {
		var tabs = document.querySelectorAll("nav.tabs button");
		for (var index = 0; index < tabs.length; index++) {
			tabs[index].addEventListener("click", function (event) {
				setTab(event.currentTarget.getAttribute("data-tab"));
			});
			tabs[index].addEventListener("keydown", function (event) {
				var position = Array.prototype.indexOf.call(tabs, event.currentTarget);
				if (event.key === "ArrowLeft") position = (position + tabs.length - 1) % tabs.length;
				else if (event.key === "ArrowRight") position = (position + 1) % tabs.length;
				else if (event.key === "Home") position = 0;
				else if (event.key === "End") position = tabs.length - 1;
				else return;
				event.preventDefault();
				setTab(tabs[position].getAttribute("data-tab"));
				tabs[position].focus();
			});
		}
		el("world-select").addEventListener("change", function (event) {
			state.world = event.target.value;
			loadOverview();
		});
		el("chat-session").addEventListener("change", function (event) {
			selectSession(event.target.value);
		});
		var input = el("composer-input");
		input.addEventListener("input", function () {
			if (state.selectedSession) state.drafts[state.selectedSession] = input.value;
		});
		el("composer-send").addEventListener("click", function () { sendPrompt(input.value); });
		el("composer-abort").addEventListener("click", abortRun);
		el("token-submit").addEventListener("click", submitTokenForm);
		el("token-input").addEventListener("keydown", function (event) {
			if (event.key === "Enter") submitTokenForm();
		});
		var drawer = el("drawer");
		el("drawer-close").addEventListener("click", closeDrawer);
		drawer.addEventListener("close", restoreDrawerFocus);
		drawer.addEventListener("cancel", function (event) {
			event.preventDefault();
			closeDrawer();
		});
		drawer.addEventListener("keydown", function (event) {
			if (event.key === "Escape") {
				event.preventDefault();
				closeDrawer();
			} else if (event.key === "Tab" && typeof drawer.showModal !== "function") {
				event.preventDefault();
				el("drawer-close").focus();
			}
		});
		drawer.addEventListener("click", function (event) {
			if (event.target !== drawer) return;
			var rect = drawer.getBoundingClientRect();
			if (event.clientX < rect.left || event.clientX >= rect.right ||
				event.clientY < rect.top || event.clientY >= rect.bottom) closeDrawer();
		});
		document.addEventListener("click", function (event) {
			if (!drawer.hasAttribute("open") || typeof drawer.showModal === "function" || drawer.contains(event.target)) return;
			event.preventDefault();
			event.stopPropagation();
			closeDrawer();
		}, true);
		window.addEventListener("visibilitychange", function () {
			if (document.visibilityState === "visible" && state.tab === "chat") loadSnapshot();
		});
	}

	state.token = readToken();
	wire();
	start();
})();
`;

/** 手机观察页 HTML（深/浅色自适应、横竖屏 + 安全区、零外部资源）。 */
export function renderMobileObserverHtml(): string {
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0b0d10" media="(prefers-color-scheme: dark)" />
<meta name="theme-color" content="#f6f5f2" media="(prefers-color-scheme: light)" />
<meta name="robots" content="noindex,nofollow" />
<meta name="referrer" content="no-referrer" />
<title>司命 · 文游工作台</title>
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="icon" type="image/png" href="/icon.png" />
<link rel="apple-touch-icon" href="/icon.png" />
<style>${MOBILE_CSS}</style>
</head>
<body>
<section id="token-screen" hidden>
	<main>
		<section class="card">
			<h1>需要访问链接</h1>
			<p>请粘贴桌面端「设置 → 跨设备互联」里复制的完整链接（含 <code>?t=</code> 令牌），或直接粘贴令牌本身。</p>
			<label for="token-input">访问链接或令牌</label>
			<input id="token-input" type="text" inputmode="text" autocomplete="off" placeholder="http://192.168.x.x:7331/?t=… 或 令牌" />
			<p id="token-error" class="error"></p>
			<button id="token-submit" class="primary" type="button">打开观察页</button>
			<p class="hint">令牌只保存在本次会话（sessionStorage）；已添加到主屏幕时可随时在此重输。</p>
		</section>
	</main>
</section>
<div id="app" hidden>
	<header>
		<div style="flex:1;min-width:0">
			<h1 id="world-title">司命 · 文游工作台</h1>
			<div id="world-era" class="era"></div>
		</div>
		<select id="world-select" aria-label="切换文游世界" style="width:auto;max-width:42%"></select>
	</header>
	<main>
		<section id="panel-briefing" role="tabpanel" aria-labelledby="tab-briefing"></section>
		<section id="panel-ledger" role="tabpanel" aria-labelledby="tab-ledger" hidden>
			<div id="ledger-filters" class="row"></div>
			<div id="ledger-list"></div>
			<div id="ledger-policies"></div>
		</section>
		<section id="panel-atlas" role="tabpanel" aria-labelledby="tab-atlas" hidden>
			<section id="atlas-state" class="card"></section>
			<section id="atlas-map" class="card"></section>
			<section id="atlas-docs" class="card"></section>
			<div id="doc-view"></div>
		</section>
		<section id="panel-chat" role="tabpanel" aria-labelledby="tab-chat" hidden>
			<p id="chat-loading" class="empty">正在连接司命会话…</p>
			<div class="row"><select id="chat-session" aria-label="切换会话" hidden></select></div>
			<div id="chat-messages"></div>
			<div id="chat-permissions"></div>
			<section id="chat-composer" class="card" hidden>
				<p id="chat-readonly" class="hint">只读模式：桌面端开启「允许远程控制」后可在这里发消息与中止。</p>
				<div id="chat-controls" hidden>
					<label for="composer-input" class="sr-only">给司命发消息</label>
					<textarea id="composer-input" placeholder="给司命发消息…"></textarea>
					<div class="row">
						<button id="composer-send" type="button" class="primary">发送</button>
						<button id="composer-abort" type="button" class="danger">中止</button>
					</div>
				</div>
			</section>
		</section>
	</main>
	<nav class="tabs" role="tablist">
		<button id="tab-briefing" type="button" data-tab="briefing" role="tab" aria-selected="true"
			aria-controls="panel-briefing" tabindex="0"><span class="glyph" aria-hidden="true">◆</span>局势</button>
		<button id="tab-ledger" type="button" data-tab="ledger" role="tab" aria-selected="false"
			aria-controls="panel-ledger" tabindex="-1"><span class="glyph" aria-hidden="true">▤</span>台账</button>
		<button id="tab-atlas" type="button" data-tab="atlas" role="tab" aria-selected="false"
			aria-controls="panel-atlas" tabindex="-1"><span class="glyph" aria-hidden="true">◎</span>设定</button>
		<button id="tab-chat" type="button" data-tab="chat" role="tab" aria-selected="false"
			aria-controls="panel-chat" tabindex="-1"><span class="glyph" aria-hidden="true">▷</span>对话</button>
	</nav>
	<dialog id="drawer" class="drawer" aria-label="原话上下文">
		<div class="row">
			<div style="flex:1"></div>
			<button id="drawer-close" type="button">关闭</button>
		</div>
		<div id="drawer-body"></div>
	</dialog>
</div>
<script>${MOBILE_JS}</script>
</body>
</html>`;
}
