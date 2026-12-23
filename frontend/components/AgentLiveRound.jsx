// S5-9（Plan §4 T6／charter §3 S5-9）：实时轮次渲染——声明式有序时间线组件
// （消息源＝lib/agent-round.js 的 createRoundAccumulator ops，组件只做 applyOp）。
// 形态：单条有序 timeline 数组驱动渲染（reasoning / text / tool / card / tool-error / bubble），
// AgentActionCard 直接作为时间线项内联渲染（无 createPortal、无命令式 DOM 拼装）；
// 高频 text-append / reasoning-append 增量按 120ms 定时器合并提交（同 ChatLiveBubble 性能契约），
// 结构性 op 与卸载前立即 flush；流式滚动走 AgentMessageList.followMessagesBottom（200ms 节流 followTick）。
// 零 fetch、零 window.* 写入、零 localStorage、零 innerHTML（pending 快照经 cardDeps.rememberPending 交回 hook）。
import {
	forwardRef,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { agentToolLabel } from "../lib/agent-tool-labels.js";
import AgentActionCard from "./AgentActionCard.jsx";
import { followMessagesBottom } from "./AgentMessageList.jsx";

export const FLUSH_INTERVAL_MS = 120;

const BARRIER_KINDS = new Set(["tool", "card", "tool-error"]);

function reconcileTextReplace(items, nextText, nextId) {
	let lastBarrierIdx = -1;
	for (let i = items.length - 1; i >= 0; i--) {
		if (BARRIER_KINDS.has(items[i].kind)) {
			lastBarrierIdx = i;
			break;
		}
	}

	if (lastBarrierIdx === -1) {
		const firstTextIdx = items.findIndex((it) => it.kind === "text");
		if (firstTextIdx === -1) {
			return [...items, { id: nextId("text"), kind: "text", text: nextText }];
		}
		const out = [];
		for (let i = 0; i < items.length; i++) {
			if (i === firstTextIdx) {
				out.push({ ...items[i], text: nextText });
			} else if (items[i].kind !== "text") {
				out.push(items[i]);
			}
		}
		return out;
	}

	const earlierTextIndices = [];
	const trailingTextIndices = [];
	for (let i = 0; i < items.length; i++) {
		if (items[i].kind !== "text") continue;
		if (i < lastBarrierIdx) earlierTextIndices.push(i);
		else trailingTextIndices.push(i);
	}

	const prefixText = earlierTextIndices.map((idx) => items[idx].text).join("");

	if (trailingTextIndices.length > 0) {
		const hasPrefixMatch =
			prefixText.length > 0 && nextText.startsWith(prefixText);
		const trailingValue = hasPrefixMatch
			? nextText.slice(prefixText.length)
			: nextText;
		const firstTrailingIdx = trailingTextIndices[0];
		const trailingSet = new Set(trailingTextIndices);
		const out = [];
		for (let i = 0; i < items.length; i++) {
			if (!trailingSet.has(i)) {
				out.push(items[i]);
			} else if (i === firstTrailingIdx) {
				if (!(hasPrefixMatch && trailingValue === "")) {
					out.push({ ...items[i], text: trailingValue });
				}
			}
		}
		return out;
	}

	if (earlierTextIndices.length > 0) {
		const targetIdx = earlierTextIndices[earlierTextIndices.length - 1];
		const earlierPrefixExceptLast = earlierTextIndices
			.slice(0, -1)
			.map((idx) => items[idx].text)
			.join("");
		const updatedText =
			earlierPrefixExceptLast.length > 0 &&
			nextText.startsWith(earlierPrefixExceptLast)
				? nextText.slice(earlierPrefixExceptLast.length)
				: nextText;
		return items.map((item, i) =>
			i === targetIdx ? { ...item, text: updatedText } : item,
		);
	}

	return [...items, { id: nextId("text"), kind: "text", text: nextText }];
}

function renderTimelineItem(item, cardDeps) {
	switch (item.kind) {
		case "reasoning":
			return (
				<details className="msg-reasoning" key={item.id}>
					<summary>思考过程</summary>
					<div className="reasoning-body">{item.text}</div>
				</details>
			);
		case "text":
		case "bubble":
			return (
				<div className="msg-bubble" key={item.id}>
					{item.text}
				</div>
			);
		case "tool": {
			const statusClass = `tool-call-status${item.done ? " done" : ""}${
				item.error ? " error" : ""
			}`;
			const resultClass = `tool-call-io tool-call-result${
				item.resultText == null ? " hidden" : ""
			}`;
			return (
				<details className="tool-call" key={item.id}>
					<summary>
						<span className="tool-call-name">
							{`调用工具 · ${agentToolLabel(item.toolName)}`}
						</span>
						<span className={statusClass}>{item.statusText}</span>
					</summary>
					<pre className="tool-call-io">{item.inputText}</pre>
					<pre className={resultClass}>{item.resultText ?? ""}</pre>
				</details>
			);
		}
		case "card":
			return (
				<AgentActionCard
					key={item.id}
					conf={item.conf}
					toolName={item.toolName}
					args={item.args}
					deps={cardDeps}
				/>
			);
		case "tool-error":
			return (
				<div className="msg-tool-error" key={item.id}>
					{item.text}
				</div>
			);
		default:
			return null;
	}
}

const AgentLiveRound = forwardRef(function AgentLiveRound(
	{ userText, typingText, cardDeps },
	ref,
) {
	const [timeline, setTimeline] = useState([]);
	const cardDepsRef = useRef(cardDeps);
	cardDepsRef.current = cardDeps;
	const mountedRef = useRef(true);
	const flushTimerRef = useRef(null);
	const modelRef = useRef({
		items: [],
		activeTextId: null,
		activeReasoningId: null,
		pendingText: "",
		pendingReasoning: "",
		seq: 0,
	});

	// 句柄只建一次：applyOp 读写稳定 ref 与 setter，跨重渲身份不变
	const handleRef = useRef(null);
	if (!handleRef.current) {
		const nextId = (prefix) => {
			modelRef.current.seq += 1;
			return `live-${prefix}-${modelRef.current.seq}`;
		};

		const clearFlushTimer = () => {
			if (flushTimerRef.current !== null) {
				clearTimeout(flushTimerRef.current);
				flushTimerRef.current = null;
			}
		};

		const commit = (shouldFollow) => {
			if (!mountedRef.current) return;
			setTimeline(modelRef.current.items.slice());
			if (shouldFollow) followMessagesBottom();
		};

		const flushPending = (opts) => {
			clearFlushTimer();
			const m = modelRef.current;
			let changed = false;
			let hadTextOrReasoning = false;

			if (m.pendingReasoning) {
				const delta = m.pendingReasoning;
				m.pendingReasoning = "";
				if (m.activeReasoningId) {
					const idx = m.items.findIndex((it) => it.id === m.activeReasoningId);
					if (idx !== -1) {
						const next = m.items.slice();
						next[idx] = { ...next[idx], text: next[idx].text + delta };
						m.items = next;
						changed = true;
						hadTextOrReasoning = true;
					}
				}
			}

			if (m.pendingText) {
				const delta = m.pendingText;
				m.pendingText = "";
				if (m.activeTextId) {
					const idx = m.items.findIndex((it) => it.id === m.activeTextId);
					if (idx !== -1) {
						const next = m.items.slice();
						next[idx] = { ...next[idx], text: next[idx].text + delta };
						m.items = next;
						changed = true;
						hadTextOrReasoning = true;
					} else {
						const id = nextId("text");
						m.items = [...m.items, { id, kind: "text", text: delta }];
						m.activeTextId = id;
						changed = true;
						hadTextOrReasoning = true;
					}
				} else {
					const id = nextId("text");
					m.items = [...m.items, { id, kind: "text", text: delta }];
					m.activeTextId = id;
					changed = true;
					hadTextOrReasoning = true;
				}
			}

			const shouldCommit = opts?.commit !== false;
			if (changed && shouldCommit) {
				commit(hadTextOrReasoning);
			}
			return changed;
		};

		const scheduleFlush = () => {
			if (flushTimerRef.current !== null) return;
			flushTimerRef.current = setTimeout(() => {
				flushTimerRef.current = null;
				if (!mountedRef.current) return;
				flushPending({ commit: true });
			}, FLUSH_INTERVAL_MS);
		};

		const applyOp = (op) => {
			if (!op) return;
			const m = modelRef.current;
			switch (op.kind) {
				case "reasoning-open": {
					flushPending({ commit: false });
					const id = nextId("reasoning");
					m.activeTextId = null;
					m.activeReasoningId = id;
					m.items = [...m.items, { id, kind: "reasoning", text: "" }];
					commit(true);
					break;
				}
				case "reasoning-append": {
					if (!m.activeReasoningId || !op.delta) break;
					m.pendingReasoning += op.delta;
					scheduleFlush();
					break;
				}
				case "reasoning-end": {
					flushPending({ commit: true });
					m.activeReasoningId = null;
					break;
				}
				case "text-append": {
					if (!op.delta) break;
					m.pendingText += op.delta;
					scheduleFlush();
					break;
				}
				case "text-end": {
					flushPending({ commit: true });
					m.activeTextId = null;
					break;
				}
				case "tool-block": {
					flushPending({ commit: false });
					const id = nextId("tool");
					m.activeTextId = null;
					m.items = [
						...m.items,
						{
							id,
							kind: "tool",
							toolCallId: op.toolCallId,
							toolName: op.toolName,
							inputText: op.inputText,
							statusText: "执行中…",
							done: false,
							error: false,
							resultText: null,
						},
					];
					commit(true);
					break;
				}
				case "tool-output": {
					const flushed = flushPending({ commit: false });
					const idx = m.items.findIndex(
						(it) => it.kind === "tool" && it.toolCallId === op.toolCallId,
					);
					if (idx === -1) {
						if (flushed) commit(true);
						break;
					}
					const next = m.items.slice();
					if (op.pendingEntry) {
						next[idx] = {
							...next[idx],
							statusText: op.statusText,
							done: false,
							error: false,
						};
						next.push({
							id: nextId("card"),
							kind: "card",
							conf: op.pendingEntry.conf,
							toolName: op.pendingEntry.toolName,
							args: op.pendingEntry.input,
						});
						m.activeTextId = null;
						m.items = next;
						commit(true);
						if (typeof cardDepsRef.current?.rememberPending === "function") {
							cardDepsRef.current.rememberPending(op.pendingEntry);
						}
					} else {
						next[idx] = {
							...next[idx],
							statusText: op.statusText,
							done: Boolean(op.done),
							error: false,
							resultText: `结果：${op.resultText}`,
						};
						m.items = next;
						commit(true);
					}
					break;
				}
				case "tool-error": {
					flushPending({ commit: false });
					const toolCallId = op.toolCallId ?? op.info?.toolCallId ?? null;
					const next = m.items.slice();
					if (toolCallId != null) {
						const idx = next.findIndex(
							(it) => it.kind === "tool" && it.toolCallId === toolCallId,
						);
						if (idx !== -1) {
							next[idx] = {
								...next[idx],
								statusText: "未执行或失败",
								done: false,
								error: true,
								resultText: `错误：${op.text}`,
							};
						}
					}
					next.push({
						id: nextId("tool-error"),
						kind: "tool-error",
						text: op.text,
					});
					m.activeTextId = null;
					m.items = next;
					commit(true);
					break;
				}
				case "text-replace": {
					flushPending({ commit: false });
					m.activeTextId = null;
					m.items = reconcileTextReplace(m.items, op.text, nextId);
					commit(true);
					break;
				}
				case "bubble": {
					flushPending({ commit: false });
					m.items = [
						...m.items,
						{ id: nextId("bubble"), kind: "bubble", text: op.text },
					];
					commit(true);
					break;
				}
				case "noop": {
					flushPending({ commit: true });
					break;
				}
				default:
					break;
			}
		};

		handleRef.current = { applyOp, flushPending };
	}

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			handleRef.current.flushPending({ commit: false });
		};
	}, []);

	useImperativeHandle(
		ref,
		() => ({
			applyOp: handleRef.current.applyOp,
		}),
		[],
	);

	return (
		<>
			{/* :1350-1367 用户消息壳（续跑路径没有 userText → 不渲染） */}
			{userText ? (
				<div className="msg user">
					<div className="msg-role">
						我<span className="msg-source msg-source-agent">助手</span>
					</div>
					<div className="msg-bubble">{userText}</div>
				</div>
			) : null}
			<div className="msg assistant">
				{/* :1355-1362 角色行与来源标注 */}
				<div className="msg-role">
					助手
					<span className="msg-source msg-source-agent">助手</span>
				</div>
				{/* :1858／:1975 typing 节点（流开始前由调用方置空） */}
				{typingText ? <div className="typing">{typingText}</div> : null}
				{timeline.map((item) => renderTimelineItem(item, cardDeps))}
			</div>
		</>
	);
});

export default AgentLiveRound;
