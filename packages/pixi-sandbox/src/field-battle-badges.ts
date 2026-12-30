import { Container, Rectangle, type FederatedPointerEvent } from "pixi.js";
import type { BattleDeployment } from "./battle-contract";
import { renderUnitBadge } from "./battle-layer";
import type { FieldBattle, FieldUnit, FieldBadgeStyle } from "./field-battle-types";

interface BadgeView {
	root: Container;
	unit: FieldUnit;
	appearance: readonly unknown[];
}

// 编辑和撤销会深拷贝整个数组。只比较 renderUnitBadge 实际使用的字段，锚点单独平移。
function appearanceOf(unit: FieldUnit, deployment: BattleDeployment, style: FieldBadgeStyle) {
	const { unitName, echelon, personnel, customBadge } = unit;
	return [
		style,
		unit.color,
		unitName.state === "known" ? unitName.value : null,
		echelon.state === "known" ? echelon.value : null,
		personnel.count.state === "known" ? personnel.count.value : null,
		personnel.scope,
		customBadge?.culture,
		customBadge?.textColor,
		customBadge?.customGlyph,
		customBadge?.customIconDataUrl,
		deployment.assertion,
		deployment.role.state === "known" ? deployment.role.value : null,
	];
}

const dispose = { children: true, context: true, texture: false, textureSource: false };

export class FieldBattleBadges {
	private readonly deploymentByUnitId = new Map<string, BattleDeployment>();
	private readonly badgeByUnitId = new Map<string, BadgeView>();
	private selected: string | null = null;
	private size = 1;
	private scale = 1;
	private style: FieldBadgeStyle = "standard";

	constructor(
		private readonly layer: Container,
		private readonly onPress: (id: string, e: FederatedPointerEvent) => void,
	) {}

	get selectedUnit() {
		return this.selected === null ? undefined : this.badgeByUnitId.get(this.selected)?.unit;
	}

	deployment(id: string) {
		return this.deploymentByUnitId.get(id);
	}

	move(id: string, x: number, y: number) {
		this.badgeByUnitId.get(id)?.root.position.set(x, y);
	}

	restorePosition(id: string) {
		const p = this.deployment(id)?.placement;
		if (p?.state === "known") this.move(id, ...p.value.anchor);
	}

	setScale(viewScale: number, size = this.size) {
		const scale = size / (viewScale || 1);
		this.size = size;
		if (scale === this.scale) return;
		this.scale = scale;
		for (const { root } of this.badgeByUnitId.values()) root.scale.set(scale);
	}

	select(id: string | null) {
		if (id === this.selected) return;
		const previous = this.selected;
		this.selected = id;
		for (const key of [previous, id]) {
			if (key === null) continue;
			const view = this.badgeByUnitId.get(key);
			if (view) this.paint(view);
		}
	}

	sync(battle: FieldBattle, viewScale: number, size = battle.badgeScale ?? 1) {
		this.setScale(viewScale, size);
		this.style = battle.badgeStyle || "standard";
		this.deploymentByUnitId.clear();
		for (const dep of battle.deployments) this.deploymentByUnitId.set(dep.unitId, dep);
		const visible = new Map<string, Container>();
		for (const unit of battle.units) {
			const id = unit.id;
			const deployment = this.deploymentByUnitId.get(id);
			if (deployment?.placement.state !== "known") continue;

			const appearance = appearanceOf(unit, deployment, this.style);
			let view = this.badgeByUnitId.get(id);
			if (!view) {
				const root = new Container({ label: id, eventMode: "static", cursor: "pointer" });
				root.scale.set(this.scale);
				root.on("pointerdown", (e) => this.onPress(id, e));
				view = { root, unit, appearance: [] };
				this.badgeByUnitId.set(id, view);
			}
			const { root } = view;
			visible.set(id, root);
			view.unit = unit;
			if (appearance.some((value, i) => value !== view.appearance[i])) {
				view.appearance = appearance;
				this.paint(view);
			}
			root.position.set(...deployment.placement.value.anchor);
		}
		for (const [id, view] of this.badgeByUnitId) {
			if (visible.has(id)) continue;
			view.root.destroy(dispose);
			this.badgeByUnitId.delete(id);
			if (this.selected === id) this.selected = null;
		}
		let index = 0;
		for (const root of visible.values()) {
			if (this.layer.children[index] !== root) this.layer.addChildAt(root, index);
			index++;
		}
	}

	private paint({ root, unit }: BadgeView) {
		const dep = this.deploymentByUnitId.get(unit.id);
		if (dep?.placement.state !== "known") return;
		// 保留命中容器与事件绑定，只替换发生样式变化的内容。异步自定义图标由渲染器检查销毁状态。
		root.children[0]?.destroy(dispose);
		// 内层使用单位变换，缩放由外层承担。保留原兵牌的文字分辨率。
		renderUnitBadge(root, dep, unit, this.selected === unit.id, undefined, 1, this.style, this.size);
		const content = root.children[0];
		content.position.set(0, 0);
		content.scale.set(1);
		const w = this.style === "minimal" ? 34 : this.style === "compact" ? 76 : 96;
		const h = this.style === "minimal" ? 34 : this.style === "compact" ? 28 : 30;
		root.hitArea = new Rectangle(-w / 2 - 4, -h / 2 - 4, w + 8, h + 8);
	}

	destroy() {
		this.deploymentByUnitId.clear();
		this.badgeByUnitId.clear();
		this.selected = null;
		// 父 viewport 负责一次性递归销毁剩余图元。
	}
}
