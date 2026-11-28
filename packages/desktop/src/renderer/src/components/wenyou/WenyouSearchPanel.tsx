import { environmentEntityKey, environmentEntityRef, LOCAL_ENVIRONMENT } from "@percho/shared";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useSessionWorkspaceStore } from "../../stores/session-workspace";
import { useSessionsStore } from "../../stores/sessions";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CloseIcon, SearchIcon } from "../icons";
import { formatShortTime } from "./wenyou-helpers";
import type {
	WenyouBulletinAnchor,
	WenyouExtendedExecApi,
	WenyouGlobalSearchResult,
	WenyouLocalWorldStats,
	WenyouSearchHit,
	WenyouSearchScope,
} from "./world-bootstrap";

const SCOPE_OPTIONS: ReadonlyArray<{ value: WenyouSearchScope; label: string }> = [
	{ value: "all", label: "全部" },
	{ value: "evidence", label: "群聊原话" },
	{ value: "briefing_ledger", label: "局势与台账" },
	{ value: "canon_policy", label: "设定与国策" },
	{ value: "sessions", label: "历史会话" },
];

const CATEGORY_META: Record<WenyouSearchHit["category"], { label: string; className: string }> = {
	evidence: {
		label: "群聊",
		className: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
	},
	briefing: {
		label: "局势",
		className: "border-accent/30 bg-accent/10 text-accent",
	},
	ledger: {
		label: "台账",
		className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
	},
	canon: {
		label: "设定",
		className: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
	},
	policy: {
		label: "国策",
		className: "border-purple-500/30 bg-purple-500/10 text-purple-700 dark:text-purple-300",
	},
	session: {
		label: "会话",
		className: "border-border bg-hover text-ink-2",
	},
};

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 轻量关键词高亮（按空白分词，大小写不敏感） */
export function renderHighlightedSnippet(snippet: string, query: string): ReactNode {
	const tokens = query
		.trim()
		.split(/\s+/)
		.filter((t) => t.length > 0);
	if (tokens.length === 0) return snippet;
	const pattern = new RegExp(`(${tokens.map(escapeRegExp).join("|")})`, "gi");
	const parts = snippet.split(pattern);
	const lowerTokens = new Set(tokens.map((t) => t.toLowerCase()));
	return parts.map((part, idx) =>
		lowerTokens.has(part.toLowerCase()) ? (
			<mark key={idx} className="rounded bg-accent/20 px-0.5 font-medium text-ink">
				{part}
			</mark>
		) : (
			<Fragment key={idx}>{part}</Fragment>
		),
	);
}

function buildQuotePromptForHit(hit: WenyouSearchHit): string {
	const excerpt = hit.snippet.replace(/\s+/g, " ").trim().slice(0, 140);
	if (hit.sourceId) {
		return `请结合 [${hit.sourceId}]（${hit.title}）：「${excerpt}」帮我核对并分析相关情况。`;
	}
	if (hit.relPath) {
		return `请结合档案 \`${hit.relPath}\`（${hit.title}）：「${excerpt}」帮我核对并分析相关情况。`;
	}
	if (hit.category === "session") {
		return `请结合历史会话「${hit.title}」中的记录：「${excerpt}」继续分析。`;
	}
	return `请结合「${hit.title}」：「${excerpt}」帮我核对并分析相关情况。`;
}

function buildQuotePromptForBulletin(item: WenyouBulletinAnchor): string {
	const excerpt = item.preview.replace(/\s+/g, " ").trim().slice(0, 120);
	return `请结合 [${item.sourceId}]（${item.sender} @ ${item.groupName}）：「${excerpt}」帮我梳理要点。`;
}

/**
 * 右侧文游工作台「全景搜索模式」（0 Token 搜情况 + 搜历史会话）。
 * 严控容器嵌套 ≤ 3 层：顶栏纯分割线，结果区单层轻边框列表。
 */
export function WenyouSearchPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const totalEvidenceHint = useWenyouCanvasStore((s) => s.overview?.totalEvidenceCount ?? 0);
	const searchInitialQuery = useWenyouCanvasStore((s) => s.searchInitialQuery);
	const closeSearch = useWenyouCanvasStore((s) => s.closeSearch);
	const setActiveTab = useWenyouCanvasStore((s) => s.setActiveTab);
	const setBriefingSubView = useWenyouCanvasStore((s) => s.setBriefingSubView);
	const setSelectedBriefingId = useWenyouCanvasStore((s) => s.setSelectedBriefingId);
	const setSelectedPolicyId = useWenyouCanvasStore((s) => s.setSelectedPolicyId);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);

	const [query, setQuery] = useState(searchInitialQuery);
	const [scope, setScope] = useState<WenyouSearchScope>("all");
	const [excludeNoise, setExcludeNoise] = useState(true);

	const [localStats, setLocalStats] = useState<WenyouLocalWorldStats | null>(null);
	const [loadingStats, setLoadingStats] = useState(false);
	const [statsError, setStatsError] = useState<string | null>(null);

	const [searchResult, setSearchResult] = useState<WenyouGlobalSearchResult | null>(null);
	const [searching, setSearching] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);

	const inputRef = useRef<HTMLInputElement | null>(null);
	const statsSeqRef = useRef(0);
	const searchSeqRef = useRef(0);

	// 外部通过 openSearch(query) 传入新初始词时同步到输入框并聚焦
	useEffect(() => {
		setQuery(searchInitialQuery);
		inputRef.current?.focus();
	}, [searchInitialQuery]);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	// 空词默认态：加载 0 Token 本地世界概况
	useEffect(() => {
		if (!cwd) {
			setLocalStats(null);
			return;
		}
		const seq = ++statsSeqRef.current;
		let cancelled = false;
		const loadStats = async () => {
			setLoadingStats(true);
			setStatsError(null);
			try {
				const execApi = getExecutionApi(cwd) as unknown as WenyouExtendedExecApi;
				if (typeof execApi.wenyouGetLocalStats !== "function") {
					if (!cancelled && seq === statsSeqRef.current) setLocalStats(null);
					return;
				}
				const res = await execApi.wenyouGetLocalStats({ cwd });
				if (!cancelled && seq === statsSeqRef.current) {
					setLocalStats(res);
				}
			} catch (err) {
				if (!cancelled && seq === statsSeqRef.current) {
					setStatsError(err instanceof Error ? err.message : String(err));
				}
			} finally {
				if (!cancelled && seq === statsSeqRef.current) {
					setLoadingStats(false);
				}
			}
		};
		void loadStats();
		return () => {
			cancelled = true;
		};
	}, [cwd, totalEvidenceHint]);

	// 有搜索词：200ms 防抖调 wenyouGlobalSearch
	useEffect(() => {
		const trimmed = query.trim();
		if (!cwd || !trimmed) {
			searchSeqRef.current += 1;
			setSearchResult(null);
			setSearching(false);
			setSearchError(null);
			return;
		}
		const seq = ++searchSeqRef.current;
		setSearching(true);
		setSearchError(null);
		const timer = window.setTimeout(() => {
			const run = async () => {
				try {
					const execApi = getExecutionApi(cwd) as unknown as WenyouExtendedExecApi;
					if (typeof execApi.wenyouGlobalSearch !== "function") {
						if (seq === searchSeqRef.current) {
							setSearchResult({ query: trimmed, scope, totalMatched: 0, hits: [] });
						}
						return;
					}
					const res = await execApi.wenyouGlobalSearch({
						cwd,
						query: trimmed,
						scope,
						excludeNoise,
						limit: 60,
					});
					if (seq === searchSeqRef.current) {
						setSearchResult(res);
					}
				} catch (err) {
					if (seq === searchSeqRef.current) {
						setSearchError(err instanceof Error ? err.message : String(err));
					}
				} finally {
					if (seq === searchSeqRef.current) {
						setSearching(false);
					}
				}
			};
			void run();
		}, 200);
		return () => window.clearTimeout(timer);
	}, [cwd, query, scope, excludeNoise]);

	const handleSelectHit = async (hit: WenyouSearchHit) => {
		if (hit.category === "evidence" || (hit.category === "ledger" && hit.sourceId)) {
			if (hit.sourceId) {
				void openSourceContext(hit.sourceId, hit.snippet);
			}
			return;
		}
		if (hit.category === "ledger") {
			setBriefingSubView("ledger");
			setActiveTab("briefing");
			closeSearch();
			return;
		}
		if (hit.category === "briefing") {
			if (hit.artifactId) setSelectedBriefingId(hit.artifactId);
			setBriefingSubView("briefing");
			setActiveTab("briefing");
			closeSearch();
			return;
		}
		if (hit.category === "canon") {
			setActiveTab("archive-export");
			closeSearch();
			return;
		}
		if (hit.category === "policy") {
			if (hit.artifactId) setSelectedPolicyId(hit.artifactId);
			setActiveTab("policy-desk");
			closeSearch();
			return;
		}
		if (hit.category === "session") {
			try {
				const sessionsStore = useSessionsStore.getState();
				const env = cwd ? environmentEntityRef(cwd).environment : LOCAL_ENVIRONMENT;
				const scopedSessionId = hit.sessionId ? environmentEntityKey(env, hit.sessionId) : null;
				const alreadyOpen = scopedSessionId
					? sessionsStore.sessions?.find(
							(s) => s.sessionId === scopedSessionId || s.sessionId === hit.sessionId,
						)
					: undefined;
				if (alreadyOpen) {
					sessionsStore.switchSession(alreadyOpen.sessionId);
					if (alreadyOpen.sessionFile) {
						useSessionWorkspaceStore.getState().addMember(
							{ file: alreadyOpen.sessionFile, sessionId: alreadyOpen.sessionId },
							{ activate: true },
						);
					}
					return;
				}
				if (hit.sessionFile) {
					const targetFile = hit.sessionFile.startsWith("percho-env-v1:")
						? hit.sessionFile
						: environmentEntityKey(env, hit.sessionFile);
					const result = await sessionsStore.openFromHistory(targetFile);
					if (result?.ok && result.meta?.sessionFile) {
						useSessionWorkspaceStore.getState().addMember(
							{ file: result.meta.sessionFile, sessionId: result.meta.sessionId },
							{ activate: result.latest },
						);
					}
				}
			} catch (err) {
				setSearchError(err instanceof Error ? err.message : String(err));
			}
		}
	};

	const trimmedQuery = query.trim();

	return (
		<div className="flex h-full min-h-0 flex-col" data-wenyou-search-panel="">
			{/* 顶区：搜索输入 + 范围过滤 + 过滤水群 */}
			<div className="shrink-0 space-y-2.5 border-b border-border px-4 py-3">
				<div className="flex items-center gap-2">
					<div className="relative flex min-w-0 flex-1 items-center">
						<SearchIcon size={13} className="pointer-events-none absolute left-2.5 text-ink-faint" />
						<input
							ref={inputRef}
							type="text"
							aria-label="全景搜索（0 Token）"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="搜群聊原话、局势、设定、国策或历史会话（0 Token）…"
							className="w-full rounded-lg border border-border bg-surface py-1.5 pr-8 pl-8 text-ui-12 text-ink outline-none focus:border-accent"
						/>
						{query && (
							<button
								type="button"
								aria-label="清空搜索词"
								onClick={() => {
									setQuery("");
									inputRef.current?.focus();
								}}
								className="absolute right-2 rounded p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
							>
								<CloseIcon size={10} />
							</button>
						)}
					</div>
					<button
						type="button"
						onClick={closeSearch}
						title="返回原页签 (Esc)"
						className="shrink-0 rounded-lg border border-border px-2.5 py-1.5 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
					>
						返回
					</button>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-1">
						{SCOPE_OPTIONS.map((opt) => {
							const active = scope === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									aria-pressed={active}
									onClick={() => setScope(opt.value)}
									className={`rounded-full border px-2.5 py-0.5 text-ui-11 transition-colors ${
										active
											? "border-accent bg-accent/12 font-medium text-accent"
											: "border-border text-ink-dim hover:bg-hover hover:text-ink"
									}`}
								>
									{opt.label}
								</button>
							);
						})}
					</div>
					<label className="flex cursor-pointer items-center gap-1.5 text-ui-11 text-ink-dim hover:text-ink">
						<input
							type="checkbox"
							checked={excludeNoise}
							onChange={(e) => setExcludeNoise(e.target.checked)}
							className="accent-ink"
						/>
						<span>过滤水群</span>
					</label>
				</div>
			</div>

			{/* 主体滚动区 */}
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
				{!trimmedQuery ? (
					/* 空词默认态：0 Token 本地世界概况 */
					<div className="space-y-4">
						{loadingStats && !localStats ? (
							<p className="py-10 text-center text-ui-12 text-ink-faint">正在读取本地世界概况（0 Token）…</p>
						) : statsError ? (
							<p className="rounded-lg bg-err/10 px-3 py-2 text-ui-12 text-err">
								读取本地概况失败：{statsError}
							</p>
						) : !localStats || localStats.totalEvidenceCount === 0 ? (
							<div className="py-10 text-center text-ui-12 text-ink-faint">
								<p className="text-ui-13 font-medium text-ink">暂无本地群聊记录</p>
								<p className="mt-1">
									请先在「局势书与台账」绑定并同步 QQ 群，或把导出聊天记录放入{" "}
									<code className="font-mono">00-群聊收集/</code>；也可直接输入关键词搜索设定、国策与历史会话。
								</p>
							</div>
						) : (
							<>
								{/* 1. 简明统计条（1层轻边框） */}
								<div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-ui-12 text-ink-2">
									<span>
										已入库 <strong className="font-mono text-ink">{localStats.totalEvidenceCount}</strong> 条消息
									</span>
									<span className="text-ink-faint">/</span>
									<span>
										有效史料{" "}
										<strong className="font-mono text-ink">{localStats.meaningfulEvidenceCount}</strong> 条
									</span>
									<span className="text-ink-faint">/</span>
									<span>
										覆盖 <strong className="font-mono text-ink">{localStats.groups.length}</strong> 个群
									</span>
									<span className="ml-auto text-ui-10 text-ink-faint">0 Token 本地索引</span>
								</div>

								{/* 2. 疑似裁判/骰娘与活跃成员 */}
								{localStats.topSpeakers.length > 0 && (
									<section className="space-y-2">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-ui-12 font-semibold text-ink">疑似裁判 / 骰娘与活跃成员</h3>
											<span className="text-ui-10 text-ink-faint">点击人名直接检索发言</span>
										</div>
										<div className="flex flex-wrap items-center gap-1.5">
											{localStats.topSpeakers.map((speaker) => (
												<button
													key={`${speaker.sender}-${speaker.senderId ?? ""}`}
													type="button"
													onClick={() => setQuery(speaker.sender)}
													className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-ui-11 text-ink transition-colors hover:border-accent hover:bg-accent/8"
													title={`搜索 ${speaker.sender} 的发言（共 ${speaker.messageCount} 条，长文 ${speaker.longPostCount} 条）`}
												>
													{speaker.roleHint === "gm_candidate" && (
														<span className="rounded bg-amber-500/15 px-1 text-ui-10 font-medium text-amber-700 dark:text-amber-300">
															裁判?
														</span>
													)}
													{speaker.roleHint === "dice_candidate" && (
														<span className="rounded bg-sky-500/15 px-1 text-ui-10 font-medium text-sky-700 dark:text-sky-300">
															骰娘?
														</span>
													)}
													<span>{speaker.sender}</span>
													<span className="font-mono text-ui-10 text-ink-faint">
														{speaker.messageCount}
													</span>
												</button>
											))}
										</div>
									</section>
								)}

								{/* 3. 高密度长公报与设定原帖快跳 */}
								{localStats.topBulletins.length > 0 && (
									<section className="space-y-2 border-t border-border pt-3.5">
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-ui-12 font-semibold text-ink">高密度长公报与设定原帖快跳</h3>
											<span className="text-ui-10 text-ink-faint">点击直看前后原文</span>
										</div>
										<div className="divide-y divide-border rounded-xl border border-border bg-surface">
											{localStats.topBulletins.map((item) => {
												const shortPreview =
													item.preview.length > 80 ? `${item.preview.slice(0, 80)}…` : item.preview;
												return (
													<div
														key={item.sourceId}
														className="flex items-start justify-between gap-2 px-3.5 py-2.5 transition-colors hover:bg-hover/50"
													>
														<button
															type="button"
															onClick={() => void openSourceContext(item.sourceId, shortPreview)}
															className="min-w-0 flex-1 text-left"
														>
															<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-11">
																<span className="font-medium text-ink">{item.sender}</span>
																<span className="text-ink-faint">{item.groupName}</span>
																<span className="font-mono text-ui-10 text-ink-faint">
																	{formatShortTime(item.timestamp)}
																</span>
																<span className="font-mono text-ui-10 text-ink-faint">
																	{item.charCount} 字
																</span>
															</div>
															<p className="mt-1 line-clamp-2 text-ui-12 leading-relaxed text-ink-2">
																{shortPreview}
															</p>
														</button>
														<button
															type="button"
															onClick={() => fillWenyouPrompt(buildQuotePromptForBulletin(item))}
															className="shrink-0 rounded-md border border-border px-2 py-0.5 text-ui-10 text-ink-dim transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
															title="引用此条原文到聊天输入框"
														>
															引用
														</button>
													</div>
												);
											})}
										</div>
									</section>
								)}
							</>
						)}
					</div>
				) : (
					/* 有搜索词结果态 */
					<div className="space-y-3">
						<div className="flex items-center justify-between gap-2 text-ui-11 text-ink-dim">
							<span>
								{searching
									? "正在本地检索（0 Token）…"
									: searchResult
										? `共命中 ${searchResult.totalMatched} 条（0 Token 本地检索）`
										: "输入关键词开始检索"}
							</span>
							{searchResult && searchResult.hits.length < searchResult.totalMatched && (
								<span className="text-ui-10 text-ink-faint">
									展示前 {searchResult.hits.length} 条
								</span>
							)}
						</div>

						{searchError && (
							<p className="rounded-lg bg-err/10 px-3 py-2 text-ui-12 text-err">检索失败：{searchError}</p>
						)}

						{!searching && searchResult && searchResult.hits.length === 0 && !searchError ? (
							<div className="py-10 text-center text-ui-12 text-ink-faint">
								未找到与「{trimmedQuery}」匹配的记录，可尝试切换范围或取消「过滤水群」。
							</div>
						) : searchResult && searchResult.hits.length > 0 ? (
							<div className="divide-y divide-border rounded-xl border border-border bg-surface">
								{searchResult.hits.map((hit) => {
									const badge = CATEGORY_META[hit.category] ?? CATEGORY_META.evidence;
									return (
										<div
											key={hit.id}
											className="flex items-start justify-between gap-2 px-3.5 py-2.5 transition-colors hover:bg-hover/50"
										>
											<button
												type="button"
												onClick={() => void handleSelectHit(hit)}
												className="min-w-0 flex-1 text-left"
											>
												<div className="flex flex-wrap items-center gap-1.5 text-ui-11">
													<span
														className={`shrink-0 rounded-full border px-1.5 py-0.2 text-ui-10 font-medium ${badge.className}`}
													>
														{badge.label}
													</span>
													<span className="truncate font-medium text-ink">{hit.title}</span>
													{hit.subtitle && (
														<span className="truncate text-ink-faint">{hit.subtitle}</span>
													)}
													{hit.timestamp && (
														<span className="ml-auto shrink-0 font-mono text-ui-10 text-ink-faint">
															{formatShortTime(hit.timestamp)}
														</span>
													)}
												</div>
												<p className="mt-1 line-clamp-3 break-words text-ui-12 leading-relaxed text-ink-2">
													{renderHighlightedSnippet(hit.snippet, trimmedQuery)}
												</p>
											</button>
											<button
												type="button"
												onClick={() => fillWenyouPrompt(buildQuotePromptForHit(hit))}
												className="shrink-0 rounded-md border border-border px-2 py-0.5 text-ui-10 text-ink-dim transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
												title="引用此条证据到聊天输入框"
											>
												引用
											</button>
										</div>
									);
								})}
							</div>
						) : null}
					</div>
				)}
			</div>
		</div>
	);
}
