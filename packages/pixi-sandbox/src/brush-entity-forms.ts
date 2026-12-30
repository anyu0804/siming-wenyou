import { appStore, recomputeBurgTiers, type MapData, type ProvinceItem, type StateItem } from "./store";
import { purgeEntityPaintHistory } from "./map-renderer";

type EntityKind = "state" | "province";

// --- 表单弹窗 --------------------------------------------------------------
type FormFieldKind = "text" | "color" | "select";

interface FormOption {
	value: string;
	label: string;
}

interface FormFieldSpec {
	key: string;
	label: string;
	kind: FormFieldKind;
	value: string;
	options?: FormOption[];
	required?: boolean;
}

interface FormDialogSpec {
	title: string;
	fields: FormFieldSpec[];
	submitLabel: string;
	onSubmit: (values: Record<string, string>) => void;
	onFieldChange?: (
		key: string,
		value: string,
		setOptions: (key: string, options: FormOption[], selected?: string) => void,
	) => void;
}

let dialogOverlay: HTMLDivElement | null = null;

export function closeFormDialog(): void {
	dialogOverlay?.remove();
	dialogOverlay = null;
}

function openFormDialog(spec: FormDialogSpec): void {
	closeFormDialog();

	const overlay = document.createElement("div");
	overlay.className = "bp-modal-overlay";

	const dialog = document.createElement("div");
	dialog.className = "bp-modal";
	dialog.tabIndex = -1;

	const title = document.createElement("div");
	title.className = "bp-modal-title";
	title.textContent = spec.title;

	const form = document.createElement("div");
	form.className = "bp-modal-form";

	const controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
	const selectTargets = new Map<string, HTMLSelectElement>();

	const setOptions = (key: string, options: FormOption[], selected?: string): void => {
		const select = selectTargets.get(key)!;
		select.innerHTML = "";
		for (const option of options) {
			const node = document.createElement("option");
			node.value = option.value;
			node.textContent = option.label;
			select.appendChild(node);
		}
		if (selected !== undefined) select.value = selected;
	};

	for (const field of spec.fields) {
		const row = document.createElement("label");
		row.className = "bp-modal-row";

		const label = document.createElement("span");
		label.textContent = field.label;

		let control: HTMLInputElement | HTMLSelectElement;
		if (field.kind === "select") {
			const select = document.createElement("select");
			select.className = "bp-select";
			selectTargets.set(field.key, select);
			setOptions(field.key, field.options ?? [], field.value);
			select.addEventListener("change", () => {
				spec.onFieldChange?.(field.key, select.value, setOptions);
			});
			control = select;
		} else {
			const input = document.createElement("input");
			input.className = "bp-modal-input";
			input.type = field.kind;
			input.value = field.value;
			control = input;
		}
		controls.set(field.key, control);
		row.append(label, control);
		form.appendChild(row);
	}

	const error = document.createElement("div");
	error.className = "bp-modal-error";

	const actions = document.createElement("div");
	actions.className = "bp-modal-actions";

	const cancel = document.createElement("button");
	cancel.type = "button";
	cancel.className = "bp-btn";
	cancel.textContent = "取消";
	cancel.addEventListener("click", closeFormDialog);

	const submit = document.createElement("button");
	submit.type = "button";
	submit.className = "bp-btn bp-btn-primary";
	submit.textContent = spec.submitLabel;
	submit.addEventListener("click", () => {
		const values: Record<string, string> = {};
		for (const [key, control] of controls) values[key] = control.value.trim();
		const missing = spec.fields.find((field) => field.required && values[field.key].length === 0);
		if (missing) {
			error.textContent = `请填写「${missing.label}」`;
			return;
		}
		spec.onSubmit(values);
		closeFormDialog();
	});

	actions.append(cancel, submit);
	dialog.append(title, form, error, actions);
	overlay.appendChild(dialog);
	overlay.addEventListener("pointerdown", (event) => {
		if (event.target === overlay) closeFormDialog();
	});
	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeFormDialog();
	});

	document.body.appendChild(overlay);
	dialogOverlay = overlay;
	dialog.focus();
}

// --- 国家 / 省份 增删改 ------------------------------------------------------
/** 面板在 `map:loaded` 之前禁用全部实体管理按钮，处理函数直接消费已加载地图。 */
function loadedMap(): MapData {
	return appStore.mapData as MapData;
}

export function validStates(mapData: MapData): StateItem[] {
	return mapData.states.filter((state) => state.i > 0 && !state.removed);
}

export function validProvinces(mapData: MapData): ProvinceItem[] {
	return mapData.provinces.filter((province) => province.i > 0 && !province.removed);
}

function burgOptions(mapData: MapData, stateId?: number, placeholder = "（暂不设首府）"): FormOption[] {
	const options: FormOption[] = [{ value: "0", label: placeholder }];
	for (const burg of mapData.burgs) {
		if (burg.i <= 0 || burg.removed) continue;
		if (stateId !== undefined && burg.state !== stateId) continue;
		options.push({ value: String(burg.i), label: `${burg.i} · ${burg.name}` });
	}
	return options;
}

function stateOptions(mapData: MapData): FormOption[] {
	return validStates(mapData).map((state) => ({
		value: String(state.i),
		label: `${state.i} · ${state.name}`,
	}));
}

export function createEntityActions(
	setStatus: (text: string) => void,
	syncSelection: () => void,
	syncHistoryButtons: () => void,
) {
	const entityActionButtons: HTMLButtonElement[] = [];

	function buildEntityActionRow(kind: EntityKind): HTMLDivElement {
		const row = document.createElement("div");
		row.className = "bp-actions";

		const actions =
			kind === "state"
				? [
						{
							label: "+ 新建国家",
							title: "新建一个政权，并立即切换到涂刷政权模式",
							run: openCreateStateForm,
						},
						{ label: "改名/色", title: "修改当前选中势力的名称与颜色", run: openEditStateForm },
						{ label: "删除", title: "删除当前选中势力，其地块回归中立地", run: deleteActiveState },
					]
				: [
						{
							label: "+ 新建省份",
							title: "新建一个省份，并立即切换到涂刷省份模式",
							run: openCreateProvinceForm,
						},
						{ label: "改名/色", title: "修改当前选中省份的名称、颜色与所属国家", run: openEditProvinceForm },
						{ label: "删除", title: "删除当前选中省份，其地块归还国家直辖", run: deleteActiveProvince },
					];

		for (const action of actions) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "bp-btn bp-btn-mini";
			button.textContent = action.label;
			button.title = action.title;
			button.dataset.entityAction = kind;
			button.addEventListener("click", action.run);
			entityActionButtons.push(button);
			row.appendChild(button);
		}
		return row;
	}

	function setEntityActionsEnabled(enabled: boolean): void {
		for (const button of entityActionButtons) button.disabled = !enabled;
	}

	function openCreateStateForm(): void {
		const mapData = loadedMap();
		openFormDialog({
			title: "新建国家",
			submitLabel: "确认新建",
			fields: [
				{ key: "name", label: "国名", kind: "text", value: "新政权", required: true },
				{ key: "color", label: "颜色", kind: "color", value: "#bd3d32" },
				{
					key: "capital",
					label: "首都城市",
					kind: "select",
					value: "0",
					options: burgOptions(mapData, undefined, "（暂不设首都，涂刷后自动定锚）"),
				},
			],
			onSubmit: (values) => createState(mapData, values),
		});
	}

	function createState(mapData: MapData, values: Record<string, string>): void {
		const newId = Math.max(0, ...mapData.states.map((state) => state.i)) + 1;
		const capitalId = Number(values.capital);
		const capital =
			capitalId > 0 ? mapData.burgs.find((burg) => burg.i === capitalId && !burg.removed) : undefined;

		const state: StateItem = {
			i: newId,
			name: values.name,
			color: values.color,
			pole: capital ? [capital.x, capital.y] : [mapData.width / 2, mapData.height / 2],
			removed: false,
		};
		if (capital) {
			for (const other of mapData.states) {
				if (other.capital === capital.i) other.capital = 0;
			}
			if (capital.province > 0) {
				const oldProv = mapData.provinces.find((p) => p.i === capital.province && !p.removed);
				if (oldProv && oldProv.state !== newId) {
					if (oldProv.burg === capital.i) oldProv.burg = 0;
					capital.province = 0;
					mapData.cells.province[capital.cell] = 0;
				}
			}
			state.center = capital.cell;
			state.capital = capital.i;
			mapData.cells.state[capital.cell] = newId;
			capital.state = newId;
		}
		mapData.states.push(state);
		recomputeBurgTiers(mapData);

		appStore.activeStateId = newId;
		appStore.interactionMode = "brush-state";
		appStore.viewMode = "state";
		appStore.emit("entity:changed");
		appStore.emit("view:changed", "state");
		appStore.emit("brush:changed", "brush-state");
		syncSelection();
		setStatus(
			`已新建国家 ${newId} · ${state.name}${capital ? `，首都 ${capital.name}` : "，涂刷地块后自动定锚"}`,
		);
	}

	function openEditStateForm(): void {
		const mapData = loadedMap();
		const state = validStates(mapData).find((item) => item.i === appStore.activeStateId);
		if (!state) {
			setStatus("请先在「势力」下拉框中选择要编辑的国家");
			return;
		}
		openFormDialog({
			title: `编辑国家 ${state.i} · ${state.name}`,
			submitLabel: "保存",
			fields: [
				{ key: "name", label: "国名", kind: "text", value: state.name, required: true },
				{ key: "color", label: "颜色", kind: "color", value: state.color },
			],
			onSubmit: (values) => {
				state.name = values.name;
				state.color = values.color;
				appStore.emit("entity:changed");
				setStatus(`已更新国家 ${state.i} · ${state.name}`);
			},
		});
	}

	function deleteActiveState(): void {
		const mapData = loadedMap();
		const state = validStates(mapData).find((item) => item.i === appStore.activeStateId);
		if (!state) {
			setStatus("请先在「势力」下拉框中选择要删除的国家");
			return;
		}
		if (!window.confirm(`确认删除国家「${state.name}」？其名下地块将全部回归中立地。`)) return;

		const stateId = state.i;
		state.removed = true;
		for (let cell = 0; cell < mapData.cells.count; cell++) {
			if (mapData.cells.state[cell] === stateId) mapData.cells.state[cell] = 0;
		}
		for (const province of mapData.provinces) {
			if (province.state === stateId) province.state = 0;
		}
		for (const burg of mapData.burgs) {
			if (burg.state !== stateId) continue;
			burg.state = 0;
			burg.capital = 0;
		}
		recomputeBurgTiers(mapData);
		purgeEntityPaintHistory("state", stateId);
		syncHistoryButtons();
		appStore.emit("entity:changed");
		setStatus(`已删除国家 ${stateId} · ${state.name}`);
	}

	function openCreateProvinceForm(): void {
		const mapData = loadedMap();
		const states = validStates(mapData);
		if (!states.length) {
			setStatus("尚无有效国家，请先新建国家再新建省份");
			return;
		}
		const defaultStateId = states.some((state) => state.i === appStore.activeStateId)
			? appStore.activeStateId
			: states[0].i;

		openFormDialog({
			title: "新建省份",
			submitLabel: "确认新建",
			fields: [
				{ key: "name", label: "省名", kind: "text", value: "新省份", required: true },
				{
					key: "state",
					label: "所属国家",
					kind: "select",
					value: String(defaultStateId),
					options: stateOptions(mapData),
				},
				{ key: "color", label: "颜色", kind: "color", value: "#668979" },
				{
					key: "capital",
					label: "省首府城市",
					kind: "select",
					value: "0",
					options: burgOptions(mapData, defaultStateId, "（暂不设首府，涂刷后自动定锚）"),
				},
			],
			onFieldChange: (key, value, setOptions) => {
				if (key !== "state") return;
				const stateId = Number(value);
				setOptions("capital", burgOptions(mapData, stateId, "（暂不设首府，涂刷后自动定锚）"), "0");
			},
			onSubmit: (values) => createProvince(mapData, values),
		});
	}

	function createProvince(mapData: MapData, values: Record<string, string>): void {
		const newId = Math.max(0, ...mapData.provinces.map((province) => province.i)) + 1;
		const burgId = Number(values.capital);
		const burg = burgId > 0 ? mapData.burgs.find((item) => item.i === burgId && !item.removed) : undefined;

		const province: ProvinceItem = {
			i: newId,
			name: values.name,
			color: values.color,
			state: Number(values.state),
			centerCell: burg ? burg.cell : 0,
			burg: burg ? burg.i : 0,
			x: burg ? burg.x : mapData.width / 2,
			y: burg ? burg.y : mapData.height / 2,
		};
		if (burg) {
			for (const other of mapData.provinces) {
				if (other.burg === burg.i) other.burg = 0;
			}
			mapData.cells.province[burg.cell] = newId;
			burg.province = newId;
		}
		mapData.provinces.push(province);
		recomputeBurgTiers(mapData);

		appStore.activeProvinceId = newId;
		appStore.interactionMode = "brush-province";
		appStore.viewMode = "province";
		appStore.emit("entity:changed");
		appStore.emit("view:changed", "province");
		appStore.emit("brush:changed", "brush-province");
		syncSelection();
		setStatus(
			`已新建省份 ${newId} · ${province.name}${burg ? `，首府 ${burg.name}` : "，涂刷地块后自动定锚"}`,
		);
	}

	function openEditProvinceForm(): void {
		const mapData = loadedMap();
		const province = validProvinces(mapData).find((item) => item.i === appStore.activeProvinceId);
		if (!province) {
			setStatus("请先在「省份」下拉框中选择要编辑的省份");
			return;
		}
		openFormDialog({
			title: `编辑省份 ${province.i} · ${province.name}`,
			submitLabel: "保存",
			fields: [
				{ key: "name", label: "省名", kind: "text", value: province.name, required: true },
				{
					key: "state",
					label: "所属国家",
					kind: "select",
					value: String(province.state),
					options: [...stateOptions(mapData), { value: "0", label: "0 · 无主省份" }],
				},
				{ key: "color", label: "颜色", kind: "color", value: province.color },
			],
			onSubmit: (values) => {
				province.name = values.name;
				province.color = values.color;
				province.state = Number(values.state);
				recomputeBurgTiers(mapData);
				appStore.emit("entity:changed");
				setStatus(`已更新省份 ${province.i} · ${province.name}`);
			},
		});
	}

	function deleteActiveProvince(): void {
		const mapData = loadedMap();
		const province = validProvinces(mapData).find((item) => item.i === appStore.activeProvinceId);
		if (!province) {
			setStatus("请先在「省份」下拉框中选择要删除的省份");
			return;
		}
		if (!window.confirm(`确认删除省份「${province.name}」？其地块将归还国家直辖，驻军转为无省份状态。`))
			return;

		const provId = province.i;
		province.removed = true;
		for (let cell = 0; cell < mapData.cells.count; cell++) {
			if (mapData.cells.province[cell] === provId) mapData.cells.province[cell] = 0;
		}
		for (const burg of mapData.burgs) {
			if (burg.province === provId) burg.province = 0;
		}
		for (const unit of appStore.garrisons) {
			if (unit.provinceId.state === "known" && unit.provinceId.value === provId) {
				unit.provinceId = { ...unit.provinceId, value: null };
			}
		}
		recomputeBurgTiers(mapData);
		purgeEntityPaintHistory("province", provId);
		syncHistoryButtons();
		appStore.emit("entity:changed");
		appStore.emit("garrisons-change");
		setStatus(`已删除省份 ${provId} · ${province.name}`);
	}

	return { buildEntityActionRow, setEntityActionsEnabled };
}
