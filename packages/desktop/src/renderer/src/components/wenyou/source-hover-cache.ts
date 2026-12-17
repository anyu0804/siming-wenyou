import { getExecutionApi } from "../../environment-api";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";

export interface PreviewMessage {
	sourceId: string;
	sender: string;
	groupName?: string;
	timestamp?: string;
	text: string;
}

const TTL_MS = 30_000;
const MAX_ENTRIES = 64;
// 缓存 Promise 让重复悬停共用进行中的 IPC。切换工作区后旧 Promise 不会回写缓存。
const cache = new Map<string, { expires: number; request: Promise<PreviewMessage[]> }>();
useWenyouCanvasStore.subscribe((state, previous) => {
	if (state.cwd !== previous.cwd) cache.clear();
});

async function fetchPreview(cwd: string, sourceId: string | undefined, query: string) {
	const api = getExecutionApi(cwd);
	if (sourceId) {
		const data = await api.wenyouLookupSource({ cwd, sourceId, window: 2 });
		if (!data) return [];
		const index = data.messages.findIndex((message) => message.sourceId === sourceId);
		if (index < 0) return [];
		return data.messages.slice(Math.max(0, index - 1), index + 2).map((message) => ({
			...message,
			groupName: data.groupName || message.groupName,
		}));
	}
	const { hits } = await api.wenyouGlobalSearch({
		cwd,
		query,
		scope: "evidence",
		excludeNoise: true,
		limit: 3,
	});
	return hits
		.flatMap((hit) =>
			hit.category === "evidence" && hit.sourceId
				? [
						{
							sourceId: hit.sourceId,
							sender: hit.title,
							groupName: hit.subtitle,
							timestamp: hit.timestamp,
							text: hit.snippet,
						},
					]
				: [],
		)
		.slice(0, 3);
}

export function loadSourcePreview(cwd: string, sourceId: string | undefined, query: string) {
	const key = JSON.stringify([cwd, sourceId ? "source" : "query", sourceId || query]);
	const entry = cache.get(key);
	cache.delete(key);
	if (entry && entry.expires > Date.now()) {
		cache.set(key, entry);
		return entry.request;
	}

	const request = fetchPreview(cwd, sourceId, query);
	cache.set(key, { expires: Date.now() + TTL_MS, request });
	if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
	void request.catch(() => {
		if (cache.get(key)?.request === request) cache.delete(key);
	});
	return request;
}
