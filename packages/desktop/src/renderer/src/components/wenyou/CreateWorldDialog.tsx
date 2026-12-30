import { createPortal } from "react-dom";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CreateWorldImportStep } from "./CreateWorldImportStep";
import { CreateWorldSyncStep } from "./CreateWorldSyncStep";
import { useCreateWorldForm } from "./use-create-world-form";
/**
 * 「新建空白文游世界」统一弹窗：
 * 世界默认完全留空（不塞任何演示模板），支持选群、按开局日期抽取与三种建档档位切换。
 */
export function CreateWorldDialog() {
	const open = useWenyouCanvasStore((s) => s.createWorldDialogOpen);
	const setOpen = useWenyouCanvasStore((s) => s.setCreateWorldDialogOpen);

	if (!open) return null;
	return <CreateWorldDialogBody onClose={() => setOpen(false)} />;
}

function CreateWorldDialogBody({ onClose }: { onClose: () => void }) {
	const form = useCreateWorldForm(onClose);
	const {
		step,
		setStep,
		chatExport,
		setError,
		fromFile,
		fromLocal,
		effectiveGroupCount,
		busy,
		visibleError,
		next,
		handleSubmit,
		submitLabel,
	} = form;
	return createPortal(
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 px-4"
			role="dialog"
			aria-modal="true"
			aria-label="新建文游世界"
			onDragOver={(event) => {
				event.preventDefault();
				event.stopPropagation();
			}}
			onDrop={(event) => {
				// Keep file drops out of the composer’s window-level attachment handler.
				event.preventDefault();
				event.stopPropagation();
			}}
		>
			<div className="flex max-h-[min(94vh,800px)] w-[680px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface text-ui-15 text-ink shadow-dialog">
				<div className="flex shrink-0 items-center justify-between gap-3 px-7 pt-6">
					<h2 className="wy-title text-ui-28 font-semibold">
						{step === 2 && fromFile ? "确认导入" : "新建世界"}
					</h2>
					<output className="text-ui-13 tabular-nums text-ink-dim" aria-label={`第 ${step} 步，共 2 步`}>
						{step} / 2
					</output>
				</div>
				<div key={step} className="min-h-0 min-w-0 overflow-y-auto">
					<fieldset disabled={busy} className="min-w-0 space-y-4 px-7 py-4">
						{step === 1 ? <CreateWorldImportStep {...form} /> : <CreateWorldSyncStep {...form} />}
					</fieldset>
				</div>
				{visibleError && (
					<p role="alert" className="shrink-0 px-6 pb-3 text-ui-15 text-err">
						{visibleError}
					</p>
				)}
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-7 py-4">
					<div className="flex items-center gap-2">
						<button type="button" disabled={busy} onClick={onClose} className="wy-btn">
							取消
						</button>
						{step === 1 && fromLocal && effectiveGroupCount > 0 && (
							<span className="text-ui-13 tabular-nums text-ink-dim">已选 {effectiveGroupCount} 个群</span>
						)}
					</div>
					<div className="flex items-center gap-2">
						{step === 2 && (
							<button
								type="button"
								disabled={busy}
								onClick={() => {
									setStep(1);
									setError(null);
								}}
								className="wy-btn"
							>
								上一步
							</button>
						)}
						<button
							type="button"
							disabled={busy || (fromFile && !chatExport)}
							onClick={() => (step === 1 ? next() : void handleSubmit())}
							className="wy-primary min-h-10 min-w-28 text-ui-15"
						>
							{step === 1 ? "下一步" : submitLabel}
						</button>
					</div>
				</div>
			</div>
		</div>,
		document.body,
	);
}
