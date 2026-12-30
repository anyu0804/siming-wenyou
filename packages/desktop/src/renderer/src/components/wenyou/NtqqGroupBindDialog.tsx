import { LazyPanel, LazyPanelErrorBoundary } from "./LazyPanelErrorBoundary";

const loadGroupBindForm = () =>
	import("./NtqqGroupBindForm").then((module) => ({ default: module.NtqqGroupBindForm }));

/**
 * 为当前战役绑定本机 NTQQ 群并一键增量拉取消息的对话框。
 * 支持按开局日期抽取与实时 Token 预估；绑定配置仅写入战役私有目录 `.wenyou/ntqq-groups.json`（对外导出自动隔离）。
 */
export function NtqqGroupBindDialog({ onClose }: { onClose: () => void }) {
	return (
		<LazyPanelErrorBoundary dialog onDismiss={onClose}>
			<LazyPanel load={loadGroupBindForm} panelProps={{ onClose }} label="群聊绑定" />
		</LazyPanelErrorBoundary>
	);
}
