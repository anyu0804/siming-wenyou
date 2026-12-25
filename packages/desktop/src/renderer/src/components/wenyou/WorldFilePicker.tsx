import type { PiApi } from "@percho/shared";
import { useState } from "react";
import { FileTextIcon } from "../icons";

export type ChatExport = NonNullable<Awaited<ReturnType<PiApi["wenyouPickChatExport"]>>>;

function LocalOnly() {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5 text-ui-15 text-ink-2">
			<svg
				width="16"
				height="16"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				aria-hidden="true"
			>
				<rect x="4.5" y="10" width="15" height="11" rx="3" />
				<path d="M7.5 10V7a4.5 4.5 0 1 1 9 0v3M12 14v3" strokeLinecap="round" />
			</svg>
			仅本机
		</span>
	);
}

export function WorldFileCard({ file, title }: { file: ChatExport; title: string }) {
	return (
		<div className="flex items-center gap-4 rounded-2xl bg-canvas p-5">
			<FileTextIcon size={34} className="shrink-0 text-accent" />
			<div className="min-w-0 flex-1">
				<h3 className="break-all text-ui-18 font-semibold">{file.name}</h3>
				{title && <p className="mt-1 break-words text-ui-15">{title}</p>}
			</div>
			<LocalOnly />
		</div>
	);
}

export function WorldFilePicker({
	file,
	picking,
	onPick,
}: {
	file: ChatExport | null;
	picking: boolean;
	onPick: (files?: File[]) => void;
}) {
	const [dragging, setDragging] = useState(false);
	const messages = file?.messages ?? [];
	return (
		<div
			className={`rounded-2xl border transition-colors ${
				dragging
					? "border-accent bg-accent/5 ring-1 ring-inset ring-accent"
					: file
						? "border-border bg-canvas/70"
						: "border-dashed border-border-strong bg-canvas/60 hover:border-accent"
			}`}
			onDragOver={(event) => {
				event.preventDefault();
				if (!picking && event.dataTransfer.types.includes("Files")) {
					event.dataTransfer.dropEffect = "copy";
					setDragging(true);
				}
			}}
			onDragLeave={(event) => {
				if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
					setDragging(false);
				}
			}}
			onDrop={(event) => {
				event.preventDefault();
				event.stopPropagation();
				setDragging(false);
				const files = Array.from(event.dataTransfer.files);
				if (files.length && !picking) onPick(files);
			}}
		>
			{file ? (
				<>
					<div className="flex flex-wrap items-center gap-2.5 px-5 pt-3 pb-2">
						<FileTextIcon size={21} className="shrink-0 text-accent" />
						<span className="min-w-0 truncate font-medium" title={file.name}>
							{file.name}
						</span>
						<span className="shrink-0 text-ui-13 text-ink-dim">
							{file.totalCount !== undefined
								? `共 ${file.totalCount} 条`
								: messages.length
									? `预览 ${messages.length} 条`
									: "原文片段"}
						</span>
						<button
							type="button"
							className="ml-auto shrink-0 text-ui-15 text-accent hover:underline"
							onClick={() => onPick()}
						>
							{picking ? "读取中…" : "更换文件"}
						</button>
						<LocalOnly />
					</div>
					<div className="max-h-72 space-y-2 overflow-y-auto px-5 pb-3" aria-label="聊天记录预览">
						{messages.length ? (
							messages.map((message, index) => (
								<div key={`${index}-${message.timestamp}`}>
									<div className="mb-0.5 flex items-baseline gap-2.5">
										<span className="min-w-0 truncate text-ui-15 font-medium">{message.sender}</span>
										<time className="shrink-0 text-ui-13 tabular-nums text-ink-dim">{message.timestamp}</time>
									</div>
									<p className="w-fit max-w-[90%] rounded-xl rounded-tl-sm bg-surface px-3.5 py-1.5 text-ui-15 whitespace-pre-wrap break-words">
										{message.text}
									</p>
								</div>
							))
						) : (
							<p className="rounded-xl rounded-tl-sm bg-surface px-3.5 py-2 text-ui-15 whitespace-pre-wrap break-all">
								{file.preview}
							</p>
						)}
					</div>
				</>
			) : (
				<button
					type="button"
					aria-label="选择聊天记录文件"
					className="flex min-h-52 w-full flex-col items-center justify-center gap-3 rounded-2xl px-4 py-6"
					onClick={() => onPick()}
				>
					<svg
						width="44"
						height="44"
						viewBox="0 0 48 48"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.6"
						strokeLinejoin="round"
						strokeLinecap="round"
						className="text-accent"
						aria-hidden="true"
					>
						<path d="M7 27v8a6 6 0 0 0 6 6h22a6 6 0 0 0 6-6v-8M24 30V6m-9 9 9-9 9 9" />
					</svg>
					<span className="text-ui-18 font-semibold">{picking ? "读取中…" : "拖进聊天记录"}</span>
					<span className="flex flex-wrap items-center justify-center gap-2">
						{[".txt", ".json", ".jsonl"].map((ext) => (
							<span
								key={ext}
								className="rounded-md border border-border bg-surface px-2.5 py-0.5 text-ui-15 text-ink-2"
							>
								{ext}
							</span>
						))}
						<span className="mx-1 h-4 w-px bg-border-strong" />
						<LocalOnly />
					</span>
				</button>
			)}
		</div>
	);
}
