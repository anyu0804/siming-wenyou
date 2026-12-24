import { environmentEntityKey, environmentEntityRef, LOCAL_ENVIRONMENT } from "@percho/shared";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useSessionWorkspaceStore } from "../../stores/session-workspace";
import { useSessionsStore } from "../../stores/sessions";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CloseIcon, SearchIcon } from "../icons";
import { Select } from "../ui/Select";
import { parseSourceLinkSegments } from "./SourceNotes";
import { formatMessageTime } from "./wenyou-helpers";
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

const CATEGORY_LABEL: Record<WenyouSearchHit["category"], string> = {
	evidence: "群聊",
	briefing: "局势",
	ledger: "台账",
	canon: "设定",
	policy: "国策",
	session: "会话",
};

function snippetForReading(hit: WenyouSearchHit) {
	if (hit.category === "session" || hit.category === "evidence") return hit.snippet;
	return parseSourceLinkSegments(hit.snippet)
		.map((part) => (part.kind === "text" ? part.text : ""))
		.join("");
}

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
	const parts: ReactNode[] = [];
	let offset = 0;
	for (const match of snippet.matchAll(pattern)) {
		parts.push(snippet.slice(offset, match.index));
		parts.push(
			<mark key={match.index} className="rounded bg-accent/20 px-0.5 font-medium text-ink">
				{match[0]}
			</mark>,
		);
		offset = match.index + match[0].length;
	}
	parts.push(snippet.slice(offset));
	return parts;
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

/** 全景搜索，默认展示本地群聊概况。 */
export function WenyouSearchPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const totalEvidenceHint = useWenyouCanvasStore((s) => s.overview?.totalEvidenceCount ?? 0);
	const searchInitialQuery = useWenyouCanvasStore((s) => s.searchInitialQuery);
	const closeSearch = useWenyouCanvasStore((s) => s.closeSearch);
	const setActiveTab = useWenyouCanvasStore((s) => s.setActiveTab);
	const setBriefingSubView = useWenyouCanvasStore((s) => s.setBriefingSubView);
	const setSelectedBriefingId = useWenyouCanvasStore((s) => s.setSelectedBriefingId);
	const setSelectedPolicyId = useWenyouCanvasStore((s) => s.setSelectedPolicyId);
	const openCanonDoc = useWenyouCanvasStore((s) => s.openCanonDoc);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);

	const [query, setQuery] = useState(searchInitialQuery);
	const [scope, setScope] = useState<WenyouSearchScope>("all");
	const [excludeNoise, setExcludeNoise] = useState(true);

	const [statsData, setStatsData] = useState<{ cwd: string; stats: WenyouLocalWorldStats } | null>(null);
	const localStats = statsData?.cwd === cwd ? statsData.stats : null;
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

	// biome-ignore lint/correctness/useExhaustiveDependencies: 导入新消息时即使世界目录未变化也要重读本地概况。
	useEffect(() => {
		if (!cwd) {
			setStatsData(null);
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
					if (!cancelled && seq === statsSeqRef.current) setStatsData(null);
					return;
				}
				const res = await execApi.wenyouGetLocalStats({ cwd });
				if (!cancelled && seq === statsSeqRef.current) {
					setStatsData({ cwd, stats: res });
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

	// 有搜索词：200ms 防抖调 wenyouGlobalSearch；入库消息变动时重检当前词。
	// biome-ignore lint/correctness/useExhaustiveDependencies: totalEvidenceHint 用于触发索引刷新。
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
		// 新请求尚未返回时，旧结果不能继续冒充本次搜索或被引用。
		setSearchResult(null);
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
	}, [cwd, query, scope, excludeNoise, totalEvidenceHint]);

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
			if (hit.relPath) openCanonDoc(hit.relPath);
			else setActiveTab("archive-export");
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
						useSessionWorkspaceStore
							.getState()
							.addMember(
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
						useSessionWorkspaceStore
							.getState()
							.addMember(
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
			<div className="wy-toolbar">
				<div className="relative flex min-w-32 flex-1 items-center">
					<SearchIcon size={13} className="pointer-events-none absolute left-2.5 text-ink-faint" />
					<input
						ref={inputRef}
						type="text"
						aria-label="全景搜索"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="查原话、局势、档案或会话…"
						className="wy-field w-full min-w-0"
						style={{ paddingInline: "1.875rem" }}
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
				<Select
					variant="ghost"
					value={scope}
					options={SCOPE_OPTIONS}
					ariaLabel="搜索范围"
					onChange={(value) => setScope(value as WenyouSearchScope)}
				/>
				<label className="flex cursor-pointer items-center gap-1.5 text-ui-11 text-ink-dim hover:text-ink">
					<input
						type="checkbox"
						checked={excludeNoise}
						onChange={(e) => setExcludeNoise(e.target.checked)}
						className="accent-ink"
					/>
					<span>过滤水群</span>
				</label>
				<button type="button" onClick={closeSearch} title="返回原页签 (Esc)" className="wy-btn">
					返回
				</button>
			</div>

			{/* 主体滚动区 */}
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
				{!trimmedQuery ? (
					/* 空词默认态：本地世界概况 */
					<div className="space-y-4">
						{loadingStats && !localStats ? (
							<p className="py-10 text-center text-ui-12 text-ink-faint">正在读取本地世界概况…</p>
						) : statsError ? (
							<p className="rounded-lg bg-err/10 px-3 py-2 text-ui-12 text-err">
								读取本地概况失败：{statsError}
							</p>
						) : !localStats || localStats.totalEvidenceCount === 0 ? (
							<div className="py-10 text-center text-ui-12 text-ink-faint">
								<p className="text-ui-13 font-medium text-ink">暂无本地群聊记录</p>
								<p className="mt-1">先在局势书中绑定并扫描 QQ 群。也可直接搜索设定、国策与历史会话。</p>
							</div>
						) : (
							<>
								{/* 1. 简明统计条（1层轻边框） */}
								<div className="wy-card flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-ui-12 text-ink-2">
									<span>
										已入库 <strong className="font-mono text-ink">{localStats.totalEvidenceCount}</strong>{" "}
										条消息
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
									<span className="ml-auto text-ui-10 text-ink-faint">仅在本地搜索</span>
								</div>

								{/* 2. 疑似裁判/骰娘与活跃成员 */}
								{localStats.topSpeakers.length > 0 && (
									<section className="space-y-2">
										<div className="flex items-center justify-between gap-2">
											<h3 className="wy-title text-ui-14 font-semibold text-ink">
												疑似裁判 / 骰娘与活跃成员
											</h3>
											<span className="text-ui-10 text-ink-faint">点击人名直接检索发言</span>
										</div>
										<div className="flex flex-wrap items-center gap-1.5">
											{localStats.topSpeakers.map((speaker) => (
												<button
													key={`${speaker.sender}-${speaker.senderId ?? ""}`}
													type="button"
													onClick={() => setQuery(speaker.sender)}
													className="wy-btn"
													title={`搜索 ${speaker.sender} 的发言（共 ${speaker.messageCount} 条，长文 ${speaker.longPostCount} 条）`}
												>
													{speaker.roleHint === "gm_candidate" && (
														<span className="wy-status" data-tone="warn">
															裁判?
														</span>
													)}
													{speaker.roleHint === "dice_candidate" && (
														<span className="wy-status" data-tone="accent">
															骰娘?
														</span>
													)}
													<span>{speaker.sender}</span>
													<span className="tabular-nums text-ui-11 text-ink-dim">{speaker.messageCount}</span>
												</button>
											))}
										</div>
									</section>
								)}

								{/* 3. 公报与设定原帖 */}
								{localStats.topBulletins.length > 0 && (
									<section className="space-y-2 pt-2">
										<div className="fade-rule mb-3" />
										<div className="flex items-center justify-between gap-2">
											<h3 className="wy-title text-ui-14 font-semibold text-ink">
												高密度长公报与设定原帖快跳
											</h3>
											<span className="text-ui-10 text-ink-faint">点击直看前后原文</span>
										</div>
										<div className="wy-card overflow-hidden">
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
																<span className="tabular-nums text-ui-11 text-ink-dim">
																	{formatMessageTime(item.timestamp)}
																</span>
																<span className="tabular-nums text-ui-11 text-ink-dim">
																	{item.charCount} 字
																</span>
															</div>
															<p className="mt-1 line-clamp-2 text-ui-13 leading-relaxed text-ink-2">
																{shortPreview}
															</p>
														</button>
														<button
															type="button"
															onClick={() => fillWenyouPrompt(buildQuotePromptForBulletin(item))}
															className="wy-btn shrink-0"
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
									? "正在本地检索…"
									: searchResult
										? `共命中 ${searchResult.totalMatched} 条`
										: "输入关键词开始检索"}
							</span>
							{searchResult && searchResult.hits.length < searchResult.totalMatched && (
								<span className="text-ui-10 text-ink-faint">展示前 {searchResult.hits.length} 条</span>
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
							<div className="wy-card overflow-hidden">
								{searchResult.hits.map((hit) => {
									const badge = CATEGORY_LABEL[hit.category];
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
													<span className="wy-status shrink-0">{badge}</span>
													<span className="truncate font-medium text-ink">{hit.title}</span>
													{hit.subtitle &&
														hit.subtitle !== hit.artifactId &&
														hit.subtitle !== hit.relPath && (
															<span className="truncate text-ink-faint">{hit.subtitle}</span>
														)}
													{hit.timestamp && (
														<span className="ml-auto shrink-0 tabular-nums text-ui-11 text-ink-dim">
															{formatMessageTime(hit.timestamp)}
														</span>
													)}
												</div>
												<p className="mt-1 line-clamp-3 break-words text-ui-13 leading-relaxed text-ink-2">
													{renderHighlightedSnippet(snippetForReading(hit), trimmedQuery)}
												</p>
											</button>
											<button
												type="button"
												onClick={() => fillWenyouPrompt(buildQuotePromptForHit(hit))}
												className="wy-btn shrink-0"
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
