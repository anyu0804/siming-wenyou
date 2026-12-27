import { existsSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const directory = dirname(fileURLToPath(import.meta.url));
const source = join(directory, "reader-worker.ts");
const bundled = join(
	basename(directory) === "chunks" ? dirname(directory) : directory,
	"document-reader-worker.mjs",
);
const workerPath = existsSync(source) ? source : bundled;
const legacy = new Set([".doc", ".xls", ".ppt"]);

export function isDocument(path: string): boolean {
	const ext = extname(path).toLowerCase();
	return [".docx", ".xlsx", ".pptx", ".pdf"].includes(ext) || legacy.has(ext);
}

/** Called only after the caller's normal permission and path checks. Never modifies the supplied file. */
export async function readDocument(path: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const extension = extname(path).toLowerCase();
	if (legacy.has(extension))
		throw new Error("旧版 Office 文件请先用 Word、Excel 或 PowerPoint 另存为 " + extension + "x 格式。");
	if (!isDocument(path)) throw new Error("不支持该文档格式。");
	const worker = new Worker(workerPath, {
		workerData: { path, extension },
		execArgv: workerPath === source ? ["--experimental-strip-types"] : [],
		resourceLimits: { maxOldGenerationSizeMb: 384 },
	});
	const timeout = AbortSignal.timeout(45_000);
	const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const abort = () => {
		void worker.terminate();
	};
	stop.addEventListener("abort", abort, { once: true });
	try {
		return await new Promise<string>((resolve, reject) => {
			worker.once("message", (message: { text?: string; error?: string }) => {
				if (typeof message.text === "string") resolve(message.text);
				else reject(new Error(message.error ?? "文档解析失败。"));
			});
			worker.once("error", reject);
			worker.once("exit", () =>
				reject(
					signal?.aborted
						? signal.reason
						: new Error(
								timeout.aborted
									? "文档解析超时，请拆分文档后重试。"
									: "文档解析进程提前退出，请检查文件大小或格式。",
							),
				),
			);
		});
	} finally {
		stop.removeEventListener("abort", abort);
		await worker.terminate();
	}
}
