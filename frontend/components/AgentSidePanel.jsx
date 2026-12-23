// S5-8（Plan §1.1 G5）：Agent 台左侧「会话 / 资源」双 tab 面板 props 驱动叶组件
// （≙ legacy :203-233 会话列表／:283-395 资源视图）。DOM 契约唯一事实源＝frontend/index.html:618-642。
// props 契约＝本片冻结件（Plan §5）；conversations 项另带 scope（'book'|'global'，≙ legacy :226 的
// 「书籍 / 全局」meta，Plan §5 括注外的最小扩展，已在自检登记）。S5-9 只填实现/传参，不改语义。
// 纪律：零 fetch、零全局写入；空态文案由 props.emptyHint（会话）与 lib RES_EMPTY_HINT（资源）供给。
// S5-9（切换笔）非冒泡 change 承接：#agent-res-type 在 legacy :2073 是直挂元素监听，系统脚本直写
// value 后派发的非冒泡 change 也要命中（ChatPanel.jsx:48-64 同配方；两路按 e.bubbles 分流恰一次）。
import { useEffect, useRef } from "react";
import { RES_EMPTY_HINT } from "../lib/agent-resources.js";
import { agentToolLabel } from "../lib/agent-tool-labels.js";
import { ScrollRegion } from "./ui/scroll-region.jsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.jsx";

function call(fn, ...args) {
	if (typeof fn === "function") fn(...args);
}

export default function AgentSidePanel({
	tab,
	onTabChange,
	conversations,
	onSelectConversation,
	emptyHint,
	tools,
	resources,
}) {
	const r = resources || {};
	const activeTab = tab === "resources" ? "resources" : "conversations";
	const convOn = activeTab === "conversations";
	const conversationsList = conversations || [];
	const typeSelRef = useRef(null);
	const onTypeChangeRef = useRef(r.onTypeChange);
	onTypeChangeRef.current = r.onTypeChange;
	// Radix TabsTrigger 在真实浏览器 mousedown 时已触发 onValueChange；
	// 保留 onClick 兜底让仅派发 click 的脚本/测试也能切换，同时用 ref 避免 mousedown+click 双触发。
	const tabChangedByRadixRef = useRef(false);
	const handleTabValueChange = (next) => {
		tabChangedByRadixRef.current = true;
		call(onTabChange, next);
	};
	const handleTabClickFallback = (target) => {
		if (tabChangedByRadixRef.current) {
			tabChangedByRadixRef.current = false;
			return;
		}
		if (activeTab !== target) call(onTabChange, target);
	};
	useEffect(() => {
		const el = typeSelRef.current;
		if (!el) return;
		const onNativeChange = (e) => {
			if (e.bubbles) return;
			onTypeChangeRef.current?.(el.value);
		};
		el.addEventListener("change", onNativeChange);
		return () => el.removeEventListener("change", onNativeChange);
	}, []);
	return (
		<aside className="agent-tools-panel">
			<Tabs
				value={activeTab}
				onValueChange={handleTabValueChange}
				className="agent-side-tabs-root"
			>
				<TabsList className="tabs agent-side-tabs" aria-label="助手侧栏">
					<TabsTrigger
						id="btn-agent-tab-conversations"
						value="conversations"
						aria-controls="agent-pane-conversations"
						className={convOn ? "tab active" : "tab"}
						data-agent-tab="conversations"
						onClick={() => handleTabClickFallback("conversations")}
					>
						会话
					</TabsTrigger>
					<TabsTrigger
						id="btn-agent-tab-resources"
						value="resources"
						aria-controls="agent-pane-resources"
						className={convOn ? "tab" : "tab active"}
						data-agent-tab="resources"
						onClick={() => handleTabClickFallback("resources")}
					>
						资源
					</TabsTrigger>
				</TabsList>
				<TabsContent
					id="agent-pane-conversations"
					value="conversations"
					aria-labelledby="btn-agent-tab-conversations"
					forceMount
					asChild
				>
					<ScrollRegion
						aria-label="会话列表"
						className={convOn ? "tab-pane" : "tab-pane hidden"}
					>
						<div className="pane-head">
							<span className="pane-title">本范围会话</span>
						</div>
						<ul
							id="agent-conversation-list"
							className="item-list agent-conversation-list"
						>
							{conversationsList.length ? (
								conversationsList.map((c) => (
									<li key={c.id} className="agent-list-li">
										<button
											type="button"
											className={
												c.active
													? "item-row agent-conversation-item active"
													: "item-row agent-conversation-item"
											}
											data-conversation-id={c.id}
											aria-current={c.active ? "true" : undefined}
											onClick={() => call(onSelectConversation, c.id)}
										>
											<span className="agent-conv-title">
												{c.title}
												{c.archived ? "（已归档）" : ""}
											</span>
											<span className="agent-conv-meta">
												{c.scope === "book" ? "书籍" : "全局"}
											</span>
										</button>
									</li>
								))
							) : (
								<li className="agent-tools-hint">{emptyHint}</li>
							)}
						</ul>
						<div className="pane-head" style={{ marginTop: 14 }}>
							<span className="pane-title">助手能力</span>
						</div>
						<p className="agent-tools-hint">助手会按需自动调用以下工具</p>
						<ul id="agent-tool-list" className="agent-tool-list">
							{(tools || []).map((t) => (
								<li key={t.name} className="agent-tool-item">
									<span className="agent-tool-name">
										{agentToolLabel(t.name)}
									</span>
									<span className="agent-tool-desc">{t.description}</span>
								</li>
							))}
						</ul>
					</ScrollRegion>
				</TabsContent>
				<TabsContent
					id="agent-pane-resources"
					value="resources"
					aria-labelledby="btn-agent-tab-resources"
					forceMount
					asChild
				>
					<ScrollRegion
						aria-label="资源列表"
						className={convOn ? "tab-pane hidden" : "tab-pane"}
					>
						<div className="pane-head">
							<span className="pane-title">资源</span>
							<span className="pane-head-btns">
								<select
									id="agent-res-type"
									className="agent-res-type"
									title="资源类型（与助手只读工具的同一份受控目录）"
									ref={typeSelRef}
									value={r.typeValue || ""}
									onChange={(e) => call(r.onTypeChange, e.target.value)}
								>
									{(r.typeOptions || []).map((o) => (
										<option key={o.value} value={o.value}>
											{o.label}
										</option>
									))}
								</select>
								<button
									id="btn-agent-res-refresh"
									className="btn btn-ghost btn-small"
									type="button"
									title="重新读取当前类型的资源列表"
									onClick={() => call(r.onRefresh)}
								>
									刷新
								</button>
							</span>
						</div>
						<p id="agent-res-hint" className="agent-tools-hint">
							{r.hint}
						</p>
						<ul id="agent-res-list" className="item-list agent-res-list">
							{(r.items || []).length ? (
								(r.items || []).map((it) => (
									<li key={`${it.type}:${it.id}`} className="agent-list-li">
										<button
											type="button"
											className="item-row agent-res-item"
											data-resource-type={it.type}
											data-resource-id={String(it.id)}
											onClick={() => call(r.onOpen, it)}
										>
											<span className="agent-res-title">{it.title}</span>
											<span className="agent-res-meta">{it.metaText}</span>
										</button>
									</li>
								))
							) : (
								<li className="agent-tools-hint">{RES_EMPTY_HINT}</li>
							)}
						</ul>
						<button
							id="btn-agent-res-more"
							className={
								r.hasMore
									? "btn btn-ghost btn-small"
									: "btn btn-ghost btn-small hidden"
							}
							type="button"
							onClick={() => call(r.onMore)}
						>
							加载更多
						</button>
					</ScrollRegion>
				</TabsContent>
			</Tabs>
		</aside>
	);
}
