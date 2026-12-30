import { Component, type FunctionComponent, lazy, type ReactNode, Suspense, useState } from "react";

interface BoundaryProps {
	children: ReactNode;
	onDismiss: () => void;
	dialog?: boolean;
}

export class LazyPanelErrorBoundary extends Component<BoundaryProps, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	render() {
		if (!this.state.failed) return this.props.children;
		return (
			<div role="alert" className={this.props.dialog ? "fixed inset-x-0 top-12 z-50 mx-auto w-fit" : "p-4"}>
				<div className="flex flex-wrap items-center gap-3 rounded-xl bg-canvas p-4 text-ui-14 text-ink shadow-sm">
					<span>暂时无法打开此面板。</span>
					<button type="button" className="text-accent" onClick={() => this.setState({ failed: false })}>
						重试
					</button>
					<button type="button" className="text-ink-dim" onClick={this.props.onDismiss}>
						关闭
					</button>
				</div>
			</div>
		);
	}
}

// React.lazy 会缓存拒绝的 Promise。把 lazy 实例放在边界内、Suspense 外，
// 让普通重渲染复用实例，失败后点重试则重新挂载并调用加载器。
export function LazyPanel<P extends object>({
	load,
	panelProps,
	label = "面板",
}: {
	load: () => Promise<{ default: FunctionComponent<P> }>;
	panelProps: P;
	label?: string;
}) {
	const [Content] = useState(() => lazy(load));
	return (
		<Suspense fallback={<output className="block p-4 text-ui-15 text-ink-dim">正在加载{label}…</output>}>
			<Content {...panelProps} />
		</Suspense>
	);
}
