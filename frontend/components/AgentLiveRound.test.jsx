// @vitest-environment jsdom
// S5-9 红测 T6（Plan §4 T6）：frontend/components/AgentLiveRound.jsx —— 声明式有序时间线实时轮次渲染
// （消息源＝agent-round 的累积器 ops 直接喂组件 applyOp；harness＝jsdom＋React 19 act＋createRoot＋裸 DOM 断言）。
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoundAccumulator } from "../lib/agent-round.js";
import { attachBottomFollow } from "../lib/scroll-follow.js";
import AgentLiveRound, { FLUSH_INTERVAL_MS } from "./AgentLiveRound.jsx";
import {
	FOLLOW_THROTTLE_MS,
	resetFollowMessagesThrottle,
} from "./AgentMessageList.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;
let ref;

beforeEach(() => {
	vi.useFakeTimers();
	resetFollowMessagesThrottle();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	ref = { current: null };
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.useRealTimers();
	resetFollowMessagesThrottle();
	vi.restoreAllMocks();
});

async function render(props) {
	await act(async () => {
		root.render(
			<AgentLiveRound
				ref={ref}
				userText={props && props.userText !== undefined ? props.userText : null}
				typingText={props ? props.typingText : null}
				cardDeps={props?.cardDeps || undefined}
			/>,
		);
	});
}

function apply(acc, name, ...args) {
	act(() => {
		ref.current.applyOp(acc[name](...args));
	});
}

function flushBatch() {
	act(() => {
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
	});
}

function shell() {
	return container.querySelector(".msg.assistant");
}

function contentNodes() {
	return [...shell().children].filter((n) => !n.classList.contains("msg-role"));
}

describe("T6 AgentLiveRound（实时轮次）", () => {
	// :1401-1424 —— 思考块按时间线追加，120ms 合并 delta，end 前即时 flush，end 后丢弃
	it("T6-1 思考块：details.msg-reasoning 在 role 之后；120ms 合并 delta；end 后丢弃", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onReasoningStart");
		const details = container.querySelector("details.msg-reasoning");
		expect(details).not.toBeNull();
		expect(shell().children[0].classList.contains("msg-role")).toBe(true);
		expect(shell().children[1]).toBe(details);
		expect(details.querySelector("summary").textContent).toBe("思考过程");
		const body = details.querySelector(".reasoning-body");
		expect(body).not.toBeNull();
		apply(acc, "onReasoningDelta", "先想");
		apply(acc, "onReasoningDelta", "一下");
		expect(body.textContent).toBe(""); // 120ms 窗口内合并缓冲，不逐 token 重渲
		flushBatch();
		expect(body.textContent).toBe("先想一下");
		apply(acc, "onReasoningDelta", "再补");
		// 结构性 op（reasoning-end）前立即 flush
		apply(acc, "onReasoningEnd");
		expect(body.textContent).toBe("先想一下再补");
		apply(acc, "onReasoningDelta", "丢弃");
		flushBatch();
		expect(body.textContent).toBe("先想一下再补");
	});

	// :1402-1405／:1425-1431 —— 文本段：120ms 批处理段内合并、onTextEnd 立即 flush 且新段新气泡
	it("T6-2 文本：onDelta 按 120ms 合并到同一 .msg-bubble；onTextEnd 立即 flush 并新段新气泡", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onDelta", "甲");
		apply(acc, "onDelta", "乙");
		expect(container.querySelectorAll(".msg-bubble").length).toBe(0);
		flushBatch();
		expect(container.querySelectorAll(".msg-bubble").length).toBe(1);
		expect(container.querySelector(".msg-bubble").textContent).toBe("甲乙");
		apply(acc, "onDelta", "续");
		apply(acc, "onTextEnd");
		expect(container.querySelector(".msg-bubble").textContent).toBe("甲乙续");
		apply(acc, "onDelta", "丙");
		flushBatch();
		expect(container.querySelectorAll(".msg-bubble").length).toBe(2);
		expect(
			[...container.querySelectorAll(".msg-bubble")].map((b) => b.textContent),
		).toEqual(["甲乙续", "丙"]);
	});

	// :1432-1458 —— 工具块结构
	it("T6-3 工具块：tool-call／name／status 执行中…／入参 pre（{} →（无））／结果 pre 初始 hidden", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onToolCall", {
			toolCallId: "t1",
			toolName: "list_chapters",
			input: { bookId: 7 },
		});
		apply(acc, "onToolCall", {
			toolCallId: "t2",
			toolName: "read",
			input: {},
		});
		const blocks = container.querySelectorAll("details.tool-call");
		expect(blocks.length).toBe(2);
		const first = blocks[0];
		// 阶段 4c：助手页对用户隐藏内部工具名，经 agentToolLabel 映射为中文标签
		expect(first.querySelector(".tool-call-name").textContent).toBe(
			"调用工具 · 列出章节",
		);
		expect(first.querySelector(".tool-call-status").textContent).toBe(
			"执行中…",
		);
		expect(first.querySelector("pre.tool-call-io").textContent).toBe(
			'入参：{\n  "bookId": 7\n}',
		);
		const resultPre = first.querySelector("pre.tool-call-result");
		expect(resultPre.classList.contains("hidden")).toBe(true);
		expect(resultPre.textContent).toBe("");
		expect(blocks[1].querySelector("pre.tool-call-io").textContent).toBe(
			"入参：（无）",
		);
	});

	// :1466-1484 —— 工具输出两分支＋确认卡内联挂槽
	it("T6-4 工具输出：确认信封→待作者确认＋卡；普通→完成（done 类）/未执行或失败；结果 2000 截断", async () => {
		const rememberPending = vi.fn();
		await render({ cardDeps: { rememberPending } });
		const acc = createRoundAccumulator();
		apply(acc, "onToolCall", {
			toolCallId: "c1",
			toolName: "update_chapter",
			input: { chapterId: 3 },
		});
		apply(acc, "onToolCall", { toolCallId: "c2", toolName: "read", input: {} });
		const conf = { id: "a-9", summary: "改标题" };
		apply(acc, "onToolOutput", {
			toolCallId: "c1",
			output: {
				ok: true,
				data: { status: "confirmation_required", confirmation: conf },
			},
		});
		const blocks = () => container.querySelectorAll("details.tool-call");
		expect(blocks()[0].querySelector(".tool-call-status").textContent).toBe(
			"待作者确认",
		);
		const card = shell().querySelector(".msg-action");
		expect(card).not.toBeNull();
		expect(card.parentElement).toBe(shell());
		expect(card.getAttribute("data-action-status")).toBe("pending");
		expect(card.querySelector(".action-head").textContent).toBe(
			"AI 请求写操作：改标题",
		);
		expect(rememberPending).toHaveBeenCalledTimes(1);
		// 普通结果
		apply(acc, "onToolOutput", { toolCallId: "c2", output: { ok: true } });
		expect(blocks()[1].querySelector(".tool-call-status").textContent).toBe(
			"完成",
		);
		expect(
			blocks()[1].querySelector(".tool-call-status").classList.contains("done"),
		).toBe(true);
		const resultPre = blocks()[1].querySelector("pre.tool-call-result");
		expect(resultPre.classList.contains("hidden")).toBe(false);
		expect(resultPre.textContent).toBe('结果：{\n  "ok": true\n}');
		// 失败分支
		apply(acc, "onToolCall", { toolCallId: "c3", toolName: "read", input: {} });
		apply(acc, "onToolOutput", {
			toolCallId: "c3",
			output: { ok: false, error: { code: "X" } },
		});
		const third = blocks()[2];
		expect(third.querySelector(".tool-call-status").textContent).toBe(
			"未执行或失败",
		);
		expect(
			third.querySelector(".tool-call-status").classList.contains("done"),
		).toBe(false);
		// 长结果截断
		apply(acc, "onToolCall", { toolCallId: "c4", toolName: "read", input: {} });
		apply(acc, "onToolOutput", {
			toolCallId: "c4",
			output: "x".repeat(3000),
		});
		const longPre = blocks()[3].querySelector("pre.tool-call-result");
		expect(longPre.textContent.startsWith("结果：")).toBe(true);
		expect(longPre.textContent.endsWith("\n…（结果过长，已截断）")).toBe(true);
		// :1480-1481 截断的是 JSON 串本身（2000），「结果：」前缀在截断后拼上
		expect(longPre.textContent.length).toBe(
			"结果：".length + 2000 + "\n…（结果过长，已截断）".length,
		);
	});

	// :1499-1508 —— 工具错误行
	it("T6-5 onToolError → div.msg-tool-error 文案逐字（含 [CODE] 变体）", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onToolError", {
			toolCallId: "e1",
			toolName: "delete_event",
			code: "TOOL_NOT_ALLOWED",
			message: "只读讨论不能执行写操作",
		});
		apply(acc, "onToolError", { toolCallId: "e2", toolName: "read" });
		const rows = [...container.querySelectorAll(".msg-tool-error")].map(
			(n) => n.textContent,
		);
		expect(rows).toEqual([
			"工具未执行：[TOOL_NOT_ALLOWED] delete_event — 只读讨论不能执行写操作",
			"工具未执行：read",
		]);
	});

	// :1486-1492 —— 纯文本轮次 onDone 全文替换
	it("T6-6 onDone 全文替换（纯文本轮次）：就地合并重写为新文本（恰 1 个）", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onDelta", "流式片段一");
		apply(acc, "onTextEnd");
		apply(acc, "onDelta", "片段二");
		flushBatch();
		expect(container.querySelectorAll(".msg-bubble").length).toBe(2);
		apply(acc, "onDone", { text: "服务端定稿全文" });
		const bubbles = [...container.querySelectorAll(".msg-bubble")];
		expect(bubbles.length).toBe(1);
		expect(bubbles[0].textContent).toBe("服务端定稿全文");
		// 相等 → no-op
		apply(acc, "onDone", { text: "服务端定稿全文" });
		expect(container.querySelectorAll(".msg-bubble").length).toBe(1);
	});

	// :1815-1819／:1865／:1915-1918 —— typing 与停止气泡
	it("T6-7 typing 节点（思考/继续）＋（已停止生成）气泡＋用户消息壳", async () => {
		await render({
			typingText: "助手正在思考…",
			userText: "整本书埋了哪些伏笔？",
		});
		const user = container.querySelector(".msg.user");
		expect(user).not.toBeNull();
		expect(user.querySelector(".msg-role").textContent).toContain("我");
		expect(user.querySelector(".msg-bubble").textContent).toBe(
			"整本书埋了哪些伏笔？",
		);
		const typing = shell().querySelector(".typing");
		expect(typing).not.toBeNull();
		expect(typing.textContent).toBe("助手正在思考…");
		expect(shell().children[1]).toBe(typing);
		// typing 由 props 驱动：流开始前由调用方清掉（等价 legacy typing.remove()）
		await act(async () => {
			root.render(
				<AgentLiveRound
					ref={ref}
					userText="整本书埋了哪些伏笔？"
					typingText={null}
				/>,
			);
		});
		expect(shell().querySelector(".typing")).toBeNull();
		const acc = createRoundAccumulator();
		apply(acc, "onDelta", "半个回答");
		// bubble 属于结构性 op，触发缓冲 flush 后追加独立气泡
		act(() => {
			ref.current.applyOp({ kind: "bubble", text: "（已停止生成）" });
		});
		// 用户壳同样用 .msg-bubble（:1912 addBubble(userShell)），助手气泡须在助手壳内取
		const bubbles = [...shell().querySelectorAll(".msg-bubble")].map(
			(b) => b.textContent,
		);
		expect(bubbles).toEqual(["半个回答", "（已停止生成）"]);
		// role 行含来源标签（等值 addMsgShell :1350-1367）
		expect(
			shell().querySelector(".msg-role .msg-source.msg-source-agent"),
		).not.toBeNull();
		// 未给 userText 时无用户壳（续跑路径）
		await render({ typingText: "助手正在继续…" });
		expect(container.querySelector(".msg.user")).toBeNull();
		expect(shell().querySelector(".typing").textContent).toBe("助手正在继续…");
	});

	it("P0-4 onToolError 同步更新对应 details.tool-call 状态，不再永久停留在「执行中…」", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onToolCall", {
			toolCallId: "err-call-1",
			toolName: "create_character",
			input: { name: "甲" },
		});
		const block = container.querySelector("details.tool-call");
		expect(block.querySelector(".tool-call-status").textContent).toBe(
			"执行中…",
		);

		apply(acc, "onToolError", {
			toolCallId: "err-call-1",
			toolName: "create_character",
			code: "TOOL_NOT_ALLOWED",
			message: "只读模式禁止写入",
		});
		const statusEl = block.querySelector(".tool-call-status");
		const resultPre = block.querySelector("pre.tool-call-result");
		expect(statusEl.textContent).toBe("未执行或失败");
		expect(statusEl.classList.contains("done")).toBe(false);
		expect(statusEl.classList.contains("error")).toBe(true);
		expect(resultPre.classList.contains("hidden")).toBe(false);
		expect(resultPre.textContent).toContain("TOOL_NOT_ALLOWED");
		expect(container.querySelector(".msg-tool-error").textContent).toContain(
			"TOOL_NOT_ALLOWED",
		);
	});

	it("T6-8 多步时间线保序：reasoning→text→tool→确认卡→text 在流式期间及 onDone 后保持到达顺序", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onReasoningStart");
		apply(acc, "onReasoningDelta", "先分析需求");
		apply(acc, "onReasoningEnd");
		apply(acc, "onDelta", "我先检查章节。");
		apply(acc, "onToolCall", {
			toolCallId: "tc-1",
			toolName: "update_chapter",
			input: { chapterId: 1 },
		});
		apply(acc, "onToolOutput", {
			toolCallId: "tc-1",
			output: {
				ok: true,
				data: {
					status: "confirmation_required",
					confirmation: { id: "conf-1", summary: "修改第一章" },
				},
			},
		});
		apply(acc, "onDelta", "请确认上方修改。");
		flushBatch();

		const nodeKinds = () =>
			contentNodes().map((n) => {
				if (n.classList.contains("msg-reasoning")) return "reasoning";
				if (n.classList.contains("msg-bubble")) return `text:${n.textContent}`;
				if (n.classList.contains("tool-call")) return "tool";
				if (n.classList.contains("msg-action")) return "card";
				return n.className;
			});

		expect(nodeKinds()).toEqual([
			"reasoning",
			"text:我先检查章节。",
			"tool",
			"card",
			"text:请确认上方修改。",
		]);

		// onDone 下发定稿全文时：不删除工具前文本、不把文本挪到工具/确认卡下面
		apply(acc, "onDone", { text: "我先检查章节。请确认上方修改（已定稿）。" });
		expect(nodeKinds()).toEqual([
			"reasoning",
			"text:我先检查章节。",
			"tool",
			"card",
			"text:请确认上方修改（已定稿）。",
		]);
	});

	it("T6-9 工具调用后的第二次 reasoning-open 追加到工具块之后，不跳回顶部", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onReasoningStart");
		apply(acc, "onReasoningDelta", "第一段思考");
		apply(acc, "onReasoningEnd");
		apply(acc, "onToolCall", {
			toolCallId: "tc-2",
			toolName: "list_chapters",
			input: {},
		});
		apply(acc, "onToolOutput", {
			toolCallId: "tc-2",
			output: { ok: true },
		});
		apply(acc, "onReasoningStart");
		apply(acc, "onReasoningDelta", "第二段思考");
		apply(acc, "onReasoningEnd");

		expect(
			contentNodes().map((n) => {
				if (n.classList.contains("msg-reasoning"))
					return `reasoning:${n.querySelector(".reasoning-body").textContent}`;
				if (n.classList.contains("tool-call")) return "tool";
				return n.className;
			}),
		).toEqual(["reasoning:第一段思考", "tool", "reasoning:第二段思考"]);
	});

	it("T6-10 text-replace 在仅有工具前文本时不把文本移到工具块和确认卡之下", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onDelta", "准备写入");
		apply(acc, "onToolCall", {
			toolCallId: "tc-3",
			toolName: "update_chapter",
			input: { chapterId: 2 },
		});
		apply(acc, "onToolOutput", {
			toolCallId: "tc-3",
			output: {
				ok: true,
				data: {
					status: "confirmation_required",
					confirmation: { id: "conf-2", summary: "修改第二章" },
				},
			},
		});
		apply(acc, "onDone", { text: "准备写入（已更新）" });

		expect(
			contentNodes().map((n) => {
				if (n.classList.contains("msg-bubble")) return `text:${n.textContent}`;
				if (n.classList.contains("tool-call")) return "tool";
				if (n.classList.contains("msg-action")) return "card";
				return n.className;
			}),
		).toEqual(["text:准备写入（已更新）", "tool", "card"]);
	});

	it("P0-4 流式滚动：贴底时按 200ms 节流跟随；用户上滑脱离底部后所有流式 op 不再强抢滚动条", async () => {
		const scroller = document.createElement("div");
		scroller.id = "agent-messages";
		let height = 1000;
		Object.defineProperty(scroller, "scrollHeight", {
			get: () => height,
			configurable: true,
		});
		Object.defineProperty(scroller, "clientHeight", {
			value: 400,
			configurable: true,
		});
		scroller.scrollTop = 600;
		document.body.appendChild(scroller);
		const dispose = attachBottomFollow(scroller);
		try {
			await render({});
			const acc = createRoundAccumulator();
			// 贴底时：delta flush 后跟到底部
			apply(acc, "onDelta", "第一段");
			flushBatch();
			expect(scroller.scrollTop).toBe(1000);

			// 200ms 节流窗口内再次输出不重复改 scrollTop
			height = 1200;
			apply(acc, "onDelta", "补充");
			flushBatch(); // 120ms < 200ms
			expect(scroller.scrollTop).toBe(1000);

			// 超过 200ms 后恢复贴底跟随
			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onDelta", "再补");
			flushBatch();
			expect(scroller.scrollTop).toBe(1200);

			// 模拟用户主动上滑离开底部
			scroller.dispatchEvent(new Event("wheel"));
			scroller.scrollTop = 120;
			scroller.dispatchEvent(new Event("scroll"));
			height = 1600;

			// 上滑后继续经历各类流式 op：全部不得强抢回底部
			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onDelta", "第二段");
			flushBatch();
			expect(scroller.scrollTop).toBe(120);

			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onToolCall", {
				toolCallId: "s1",
				toolName: "read",
				input: {},
			});
			expect(scroller.scrollTop).toBe(120);

			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onToolOutput", { toolCallId: "s1", output: { ok: true } });
			expect(scroller.scrollTop).toBe(120);

			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onToolError", {
				toolCallId: "s2",
				toolName: "read",
				message: "失败",
			});
			expect(scroller.scrollTop).toBe(120);

			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			apply(acc, "onDone", { text: "最终定稿" });
			expect(scroller.scrollTop).toBe(120);

			act(() => {
				vi.advanceTimersByTime(FOLLOW_THROTTLE_MS);
			});
			act(() => {
				ref.current.applyOp({ kind: "bubble", text: "（已停止生成）" });
			});
			expect(scroller.scrollTop).toBe(120);
		} finally {
			dispose();
			scroller.remove();
		}
	});

	it("T6-11 卸载时清理未触发的 120ms 批处理定时器且不抛错", async () => {
		await render({});
		const acc = createRoundAccumulator();
		apply(acc, "onDelta", "未落盘文本");
		await act(async () => {
			root.unmount();
		});
		expect(() => {
			vi.advanceTimersByTime(FLUSH_INTERVAL_MS * 2);
		}).not.toThrow();
		// 重新挂空 root 避免 afterEach 二次 unmount 告警
		root = createRoot(container);
	});
});
