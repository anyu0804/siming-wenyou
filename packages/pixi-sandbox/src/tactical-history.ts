import { appStore, type TacticalItem } from "./store";
const MAX_HISTORY = 60;
const history: string[] = [];

export function clearTacticalHistory() {
	history.length = 0;
	appStore.emit("tactical-history-change");
}

export function pushTacticalSnapshot(): void {
	const snapshot = JSON.stringify(appStore.tacticalItems);
	if (history[history.length - 1] === snapshot) return;
	history.push(snapshot);
	if (history.length > MAX_HISTORY) history.shift();
	appStore.emit("tactical-history-change");
}

export function canUndoTactical(): boolean {
	return history.length > 0;
}

export function undoTactical(): void {
	const snapshot = history.pop();
	if (!snapshot) return;
	try {
		const restored = JSON.parse(snapshot) as TacticalItem[];
		appStore.tacticalItems = Array.isArray(restored) ? restored : [];
	} catch {
		return;
	}
	if (
		appStore.selectedTacticalId &&
		!appStore.tacticalItems.some((item) => item.id === appStore.selectedTacticalId)
	) {
		appStore.selectedTacticalId = null;
	}
	appStore.emit("tactical-history-change");
	appStore.emit("tactical-change");
	appStore.emit("tactical-selection-change", appStore.selectedTacticalId);
}

export function deleteSelectedTactical(): void {
	const id = appStore.selectedTacticalId;
	if (!id) return;
	const exists = appStore.tacticalItems.some((item) => item.id === id);
	if (!exists) {
		appStore.selectedTacticalId = null;
		appStore.emit("tactical-selection-change", null);
		return;
	}
	pushTacticalSnapshot();
	appStore.tacticalItems = appStore.tacticalItems.filter((item) => item.id !== id);
	appStore.selectedTacticalId = null;
	appStore.emit("tactical-change");
	appStore.emit("tactical-selection-change", null);
}

export function clearTacticalItems(): void {
	if (!appStore.tacticalItems.length) return;
	pushTacticalSnapshot();
	appStore.tacticalItems = [];
	appStore.selectedTacticalId = null;
	appStore.emit("tactical-change");
	appStore.emit("tactical-selection-change", null);
}
