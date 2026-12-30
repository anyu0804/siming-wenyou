import { appStore } from "./store";
import { setInputOwner } from "./input-owner";
import { listTheaters } from "./theater-cache";
import { computeHexRadiusForPreset, probeImageDimensions, type ImageGridPreset } from "./image-map-builder";

export interface ImageImportOptions {
	name: string;
	imageUrl: string;
	width: number;
	height: number;
	gridPreset: ImageGridPreset;
	mapWidthKm?: number;
}

const IMAGE_FILE_RE = /\.(png|jpe?g|webp|svg|gif|bmp)$/i;

function isImageFile(file: File): boolean {
	return IMAGE_FILE_RE.test(file.name) || file.type.startsWith("image/");
}

function readFileAsDataUrl(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === "string" && reader.result.startsWith("data:")) {
				resolve(reader.result);
			} else {
				reject(new Error("无法将图片读取为 Data URL"));
			}
		};
		reader.onerror = () => reject(reader.error ?? new Error("读取本地图片失败"));
		reader.readAsDataURL(file);
	});
}

function createImageImportDialog(
	root: HTMLElement,
	status: HTMLElement,
	commitImageTheater: (options: ImageImportOptions) => Promise<void>,
) {
	let imageConfigModal: HTMLDivElement | null = null;
	const closeImageModal = () => {
		imageConfigModal?.remove();
		imageConfigModal = null;
	};

	async function openImageImportDialog(file: File): Promise<void> {
		if (appStore.isSwitchingMap) return;
		closeImageModal();
		status.textContent = `正在读取图片「${file.name}」…`;
		let dataUrl: string;
		let dims: { width: number; height: number };
		try {
			dataUrl = await readFileAsDataUrl(file);
			dims = await probeImageDimensions(dataUrl);
		} catch (error) {
			console.error("[theater-manager] 读取本地图片失败", error);
			status.textContent = `读取图片失败：${String(error)}`;
			return;
		}

		const defaultName = file.name.replace(IMAGE_FILE_RE, "") || "图片战区";
		const rCoarse = computeHexRadiusForPreset(dims.width, dims.height, "coarse");
		const rStandard = computeHexRadiusForPreset(dims.width, dims.height, "standard");
		const rFine = computeHexRadiusForPreset(dims.width, dims.height, "fine");

		const backdrop = document.createElement("div");
		backdrop.id = "wenyou-image-import-modal";
		backdrop.style.cssText =
			"position:fixed;inset:0;z-index:10020;background:#020617aa;display:flex;align-items:center;justify-content:center;padding:16px;";
		const panel = document.createElement("form");
		panel.style.cssText =
			"width:min(420px,92vw);background:var(--ink-panel);color:var(--ink-text);border:1px solid var(--ink-line);border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:12px;box-shadow:0 16px 40px #00000080;font-size:12px;";

		const heading = document.createElement("div");
		heading.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;";
		const title = document.createElement("strong");
		title.textContent = "导入静态图片建图";
		title.style.fontSize = "14px";
		const meta = document.createElement("span");
		meta.textContent = `${dims.width} × ${dims.height} px`;
		meta.style.color = "var(--ink-subtle)";
		heading.append(title, meta);

		const nameLabel = document.createElement("label");
		nameLabel.style.cssText = "display:flex;flex-direction:column;gap:4px;";
		nameLabel.textContent = "战区名称";
		const nameInput = document.createElement("input");
		nameInput.type = "text";
		nameInput.value = defaultName;
		nameInput.required = true;
		nameInput.style.cssText =
			"background:var(--ink-control);color:var(--parchment);border:1px solid var(--ink-line);border-radius:4px;padding:6px 8px;";
		nameLabel.appendChild(nameInput);

		const densityWrap = document.createElement("div");
		densityWrap.style.cssText = "display:flex;flex-direction:column;gap:6px;";
		const densityTitle = document.createElement("span");
		densityTitle.textContent = "虚拟六角网格密度";
		const densityGroup = document.createElement("div");
		densityGroup.style.cssText = "display:grid;grid-template-columns:repeat(3,1fr);gap:6px;";
		let selectedPreset: ImageGridPreset = "standard";
		const presetDefs: Array<{ key: ImageGridPreset; label: string; hint: string }> = [
			{ key: "coarse", label: "粗略", hint: `~2200格 (r=${rCoarse})` },
			{ key: "standard", label: "标准", hint: `~5000格 (r=${rStandard})` },
			{ key: "fine", label: "精细", hint: `~9500格 (r=${rFine})` },
		];
		const presetButtons: HTMLButtonElement[] = [];
		const syncPresetButtons = () => {
			for (const btn of presetButtons) {
				const active = btn.dataset.preset === selectedPreset;
				btn.style.borderColor = active ? "var(--ink-highlight)" : "var(--ink-line)";
				btn.style.background = active ? "var(--ink-accent)" : "var(--ink-control)";
				btn.style.color = active ? "var(--parchment)" : "var(--ink-text)";
			}
		};
		for (const def of presetDefs) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.dataset.preset = def.key;
			btn.style.cssText =
				"display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 4px;border:1px solid var(--ink-line);border-radius:6px;cursor:pointer;";
			const strong = document.createElement("strong");
			strong.textContent = def.label;
			const small = document.createElement("span");
			small.textContent = def.hint;
			small.style.cssText = "font-size:10px;opacity:0.85;";
			btn.append(strong, small);
			btn.addEventListener("click", () => {
				selectedPreset = def.key;
				syncPresetButtons();
			});
			presetButtons.push(btn);
			densityGroup.appendChild(btn);
		}
		syncPresetButtons();
		densityWrap.append(densityTitle, densityGroup);

		const scaleLabel = document.createElement("label");
		scaleLabel.style.cssText = "display:flex;flex-direction:column;gap:4px;";
		scaleLabel.textContent = "全图横向跨度（km，可选；留空不设比例尺）";
		const scaleInput = document.createElement("input");
		scaleInput.type = "number";
		scaleInput.min = "0";
		scaleInput.step = "any";
		scaleInput.placeholder = "例如 1200";
		scaleInput.style.cssText =
			"background:var(--ink-control);color:var(--parchment);border:1px solid var(--ink-line);border-radius:4px;padding:6px 8px;";
		scaleLabel.appendChild(scaleInput);

		const actions = document.createElement("div");
		actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:4px;";
		const cancelBtn = document.createElement("button");
		cancelBtn.type = "button";
		cancelBtn.textContent = "取消";
		cancelBtn.style.cssText =
			"background:var(--ink-control);color:var(--ink-text);border:1px solid var(--ink-line);border-radius:4px;padding:6px 12px;cursor:pointer;";
		const confirmBtn = document.createElement("button");
		confirmBtn.type = "submit";
		confirmBtn.textContent = "确认建图";
		confirmBtn.style.cssText =
			"background:var(--ink-accent);color:var(--parchment);border:1px solid var(--ink-highlight);border-radius:4px;padding:6px 14px;cursor:pointer;font-weight:600;";
		actions.append(cancelBtn, confirmBtn);

		panel.append(heading, nameLabel, densityWrap, scaleLabel, actions);
		backdrop.appendChild(panel);
		root.appendChild(backdrop);
		imageConfigModal = backdrop;
		status.textContent = "请确认图片战区参数";

		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				cleanup();
				status.textContent = "已取消图片建图";
			}
		};
		const cleanup = () => {
			window.removeEventListener("keydown", onKeyDown);
			closeImageModal();
		};
		window.addEventListener("keydown", onKeyDown);
		cancelBtn.addEventListener("click", () => {
			cleanup();
			status.textContent = "已取消图片建图";
		});
		backdrop.addEventListener("click", (event) => {
			if (event.target === backdrop) {
				cleanup();
				status.textContent = "已取消图片建图";
			}
		});
		panel.addEventListener("submit", (event) => {
			event.preventDefault();
			const mapName = nameInput.value.trim() || defaultName;
			const rawKm = scaleInput.value.trim();
			const parsedKm = rawKm ? Number(rawKm) : undefined;
			const mapWidthKm =
				parsedKm !== undefined && Number.isFinite(parsedKm) && parsedKm > 0 ? parsedKm : undefined;
			cleanup();
			void commitImageTheater({
				name: mapName,
				imageUrl: dataUrl,
				width: dims.width,
				height: dims.height,
				gridPreset: selectedPreset,
				mapWidthKm,
			});
		});
		nameInput.focus();
		nameInput.select();
	}

	return openImageImportDialog;
}

export function createTheaterSwitcher(
	root: HTMLElement,
	transition: (target: string | File) => Promise<void>,
	commitImageTheater: (options: ImageImportOptions) => Promise<void>,
) {
	const header = document.createElement("div");
	header.id = "wenyou-sandbox-header";
	const tools = document.createElement("div");
	const bar = document.createElement("div");
	bar.id = "wenyou-theater-bar";
	const dock = document.createElement("div");
	dock.id = "wenyou-tool-dock";
	const files = document.createElement("div");
	files.id = "theater-files";
	files.hidden = true;
	const label = document.createElement("label");
	label.textContent = "战区";
	label.htmlFor = "theater-select";
	const select = document.createElement("select");
	select.id = "theater-select";
	const open = document.createElement("button");
	open.textContent = "导入 .map";
	const openImage = document.createElement("button");
	openImage.id = "import-image-map";
	openImage.textContent = "导入图片建图";
	openImage.title = "从任意 PNG/JPG/WEBP/SVG 静态地图生成六角推演沙盘";
	const remove = document.createElement("button");
	remove.id = "delete-theater";
	remove.textContent = "删除战区";
	remove.title = "从浏览器缓存删除当前已载入的战区地图";
	const save = document.createElement("button");
	save.textContent = "暂存当前战区";
	const download = document.createElement("button");
	download.id = "download-map";
	download.textContent = "下载 .map";
	const exportProject = document.createElement("button");
	exportProject.id = "export-project";
	exportProject.textContent = "导出推演工程";
	const importProject = document.createElement("button");
	importProject.textContent = "导入工程";
	importProject.title = "恢复文件中的全部战区；相同地图身份覆盖，其他战区保留";
	for (const button of [open, openImage, remove, save, download, exportProject, importProject]) {
		button.type = "button";
	}
	const projectInput = document.createElement("input");
	projectInput.id = "project-file";
	projectInput.type = "file";
	projectInput.accept = ".json,application/json";
	projectInput.hidden = true;
	const imageInput = document.createElement("input");
	imageInput.id = "image-map-file";
	imageInput.type = "file";
	imageInput.accept = ".png,.jpg,.jpeg,.webp,.svg,.gif,.bmp,image/*";
	imageInput.hidden = true;
	const input = document.createElement("input");
	input.type = "file";
	input.accept = ".map";
	input.hidden = true;
	const status = document.createElement("span");
	status.setAttribute("role", "status");
	status.setAttribute("aria-live", "polite");
	status.textContent =
		appStore.mapData === null
			? "空沙盘：点击「导入 .map」或「导入图片建图」，也可直接拖入文件开始"
			: "可将 .map、工程 .json 或图片拖入窗口";
	files.append(
		label,
		select,
		open,
		openImage,
		importProject,
		save,
		download,
		exportProject,
		remove,
		input,
		imageInput,
		projectInput,
	);
	bar.append(dock, files, status);
	bar.addEventListener("pointerdown", () => setInputOwner("map"));
	header.append(bar, tools);
	root.append(header);

	const blocker = document.createElement("div");
	blocker.style.cssText =
		"position:fixed;inset:0;z-index:10001;background:#201f1c66;cursor:progress;display:none;";
	root.appendChild(blocker);

	const syncSelect = () => {
		select.value = appStore.mapData === null ? "" : appStore.mapId;
		remove.disabled = appStore.mapData === null;
		remove.style.opacity = remove.disabled ? "0.45" : "1";
		remove.style.cursor = remove.disabled ? "default" : "pointer";
	};
	const refresh = async () => {
		const entries = await listTheaters();
		if (appStore.mapData !== null) {
			if (!entries.some((entry) => entry.mapId === appStore.mapId)) {
				entries.push({ mapId: appStore.mapId, name: appStore.mapData.source.name });
			}
			select.replaceChildren(...entries.map((entry) => new Option(entry.name, entry.mapId)));
			select.value = appStore.mapId;
		} else {
			// 空沙盘：历史战区仍可从下拉恢复；禁用占位项防止被选中
			const placeholder = new Option("未加载地图 — 请导入 .map", "");
			placeholder.disabled = true;
			select.replaceChildren(placeholder, ...entries.map((entry) => new Option(entry.name, entry.mapId)));
			select.value = "";
		}
	};

	const openImageImportDialog = createImageImportDialog(root, status, commitImageTheater);
	select.addEventListener("change", () => {
		void transition(select.value);
	});
	open.addEventListener("click", () => input.click());
	openImage.addEventListener("click", () => imageInput.click());
	remove.addEventListener("click", () => {
		void transition("delete-theater");
	});
	save.addEventListener("click", () => {
		void transition("save");
	});
	download.addEventListener("click", () => {
		void transition("download-map");
	});
	exportProject.addEventListener("click", () => {
		void transition("export-project");
	});
	importProject.addEventListener("click", () => projectInput.click());
	syncSelect();
	projectInput.addEventListener("change", () => {
		const file = projectInput.files![0];
		projectInput.value = "";
		if (file) void transition(file);
	});
	imageInput.addEventListener("change", () => {
		const file = imageInput.files![0];
		imageInput.value = "";
		if (file) void openImageImportDialog(file);
	});
	input.addEventListener("change", () => {
		const file = input.files![0];
		input.value = "";
		if (file) void transition(file); // 用户可取消系统文件对话框
	});
	window.addEventListener("dragover", (event) => {
		if (!event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = appStore.isSwitchingMap ? "none" : "copy";
	});
	window.addEventListener("drop", (event) => {
		if (!event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault(); // 阻止浏览器导航到本地文件
		const files = Array.from(event.dataTransfer.files);
		if (files.length !== 1) {
			status.textContent = "请一次拖入一个 FMG .map、工程 .json 或图片文件";
			return;
		}
		const dropped = files[0];
		if (isImageFile(dropped)) {
			void openImageImportDialog(dropped);
			return;
		}
		void transition(dropped);
	});
	// 键盘监听在 window 上；inert 只屏蔽 DOM 焦点，不能拦住已有全局快捷键。
	for (const type of ["keydown", "keyup"]) {
		window.addEventListener(
			type,
			(event) => {
				if (appStore.isSwitchingMap) {
					event.preventDefault();
					event.stopImmediatePropagation();
				}
			},
			{ capture: true },
		);
	}
	void refresh().catch((error) => {
		console.error("[theater-manager] 读取战区目录失败", error);
		status.textContent = `读取战区目录失败：${String(error)}`;
	});

	return { tools, blocker, status, syncSelect, refresh };
}
