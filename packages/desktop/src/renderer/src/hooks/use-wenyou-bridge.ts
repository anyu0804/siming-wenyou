import type { WenyouCanvasEvent } from "@percho/shared";
import { useEffect } from "react";
import { sameDirectoryPath } from "../components/wenyou/wenyou-helpers";
import { subscribeExecutionEnvironments } from "../environment-api";
import { selectActiveCwd } from "../lib/active-cwd";
import { useSessionsStore } from "../stores/sessions";
import { useWenyouCanvasStore } from "../stores/wenyou-canvas";

type WenyouExtendedCanvasEvent =
	| WenyouCanvasEvent
	| { kind: "open_search"; cwd: string; initialQuery?: string; query?: string; sessionId?: string };

/**
 * 文游实时事件桥（App 根层挂载）：
 * 1. 追踪当前活跃工作目录 activeCwd，静默刷新文游概览与未读角标；
 * 2. 全局订阅所有执行环境的 onWenyouCanvasEvent，让 Agent 调用 wenyou_* 工具时
 *    右侧 WenyouCanvas 自动展开、切换页签/搜索模式、刷新数据并聚焦刚生成的产物。
 */
export function useWenyouBridge(): void {
	const activeCwd = useSessionsStore(selectActiveCwd);

	useEffect(() => {
		void useWenyouCanvasStore.getState().syncActiveCwd(activeCwd);
	}, [activeCwd]);

	useEffect(() => {
		return subscribeExecutionEnvironments((api) =>
			api.onWenyouCanvasEvent((rawEvent) => {
				const event = rawEvent as WenyouExtendedCanvasEvent;
				if (event.kind === "open_search") {
					const sessions = useSessionsStore.getState();
					const currentCwd = selectActiveCwd(sessions);
					const matchesCwd = Boolean(currentCwd) && sameDirectoryPath(event.cwd, currentCwd);
					const matchesSession =
						Boolean(event.sessionId) &&
						Boolean(sessions.activeSessionId) &&
						event.sessionId === sessions.activeSessionId;
					if (!matchesCwd && !matchesSession) return;
					const canvas = useWenyouCanvasStore.getState();
					const targetCwd = matchesCwd && currentCwd ? currentCwd : event.cwd;
					if (!sameDirectoryPath(canvas.cwd, targetCwd)) {
						void canvas.syncActiveCwd(targetCwd);
					}
					canvas.openSearch(event.initialQuery ?? event.query ?? "");
					return;
				}
				useWenyouCanvasStore.getState().handleCanvasEvent(rawEvent);
			}),
		);
	}, []);
}
