// S4-10（charter §3 末片，范式 A·判定 B 死锚点＋判定 C 旧名桥）：统一 SSE 事件消费器
// （写作台 / AI 助手页 / 阅读页侧边栏共用）——public/legacy/chat-event-hub.js（403 行
// IIFE，零依赖、无 DOM 操作）的移植（IIFE→ES export；纯逻辑语义一个字节都不改，与
// rewrite-curve.js / diff-engine.js 同款「语义逐字、语法现代化」——var→const/let、
// 内层函数声明→const 箭头、字符串拼接→模板字面量，均经 L1~L15 与 Node 侧冻结测试
// 双侧验等值：test/run-frontend.test.js 8 例、test/chat-run-policy.test.js:214-228、
// test/run-status-ui.test.js:738-753）。
// legacy 文件本片起退役为死锚点：index.html :756 标签删、文件零 diff 保留——
// run-frontend/chat-run-policy/handoff-ui/agent-workspace-ui/run-status-ui/
// writing-workspace-state 六测试 vm 无守卫直读（RT-A 实证：移走文件 → 63 fail/23 pass，
// 唯 workspace-navigation 16/16 有 existsSync 守卫不受影响），文件不可退役。
// 旧名 window.ChatEventHub 由 bridges/legacy-bridge.jsx 旧名桥供给（16 API 逐名赋值，
// 与 legacy :385-402 导出行一一对应）——三消费页 book-chat/agent/book-read 与 app.js:30
// 守卫调用零改动；消费方全在 P4 切片外、结构性不可触碰（S4-5 window.StyleHealth 同款动因）。
// 设计对齐 pi（docs/report/20260911_pi借鉴改造/01-pi-ref精读/H-协议与客户端.md）：
//   1) 「权威快照 + 瞬态增量」：SSE 事件是瞬态提示，折叠(fold)为一份可渲染的 transcript 状态；
//      done 事件携带的全文/思考属于权威快照，覆盖此前累计的增量（pi schemas.ts:203 注释公理）。
//   2) 结构化错误封闭枚举：Error 附 code/details（对齐 pi ProtocolError{code,message,details} /
//      PiServerError），message 保持纯字符串以兼容只读 e.message 的旧调用方——永不压平、永不正则猜。
//   3) run 级单 AbortController（pi agent.ts:313-321）：一次流一个 controller，stop() 扇出到
//      fetch 与 reader；中止不是异常终结——部分输出保留在 transcript 状态里（state.aborted）。
//   4) 监听器异常隔离（pi client/state.ts:115-132）：页面回调抛错只 console 上报，不打断流解析。
// 装载序契约（legacy 头注 :10「必须在 app.js 之前加载」）：本模块经 entry.jsx 模块供给
// （经典脚本全部执行完之后、DOMContentLoaded 与用户交互之前）；Brain 花括号深度冒烟实证
// 4 个消费文件 32 处引用 depth 全部 ≥2（函数体内）、0 处顶层/解析期引用，唯一加载序敏感
// 消费 app.js:30 自带 `window.ChatEventHub ?` 守卫——装载序变更对运行时行为零影响。

// ---------- 结构化错误 ----------

// 造一个带 code/details 的 Error。message 始终是可读字符串（兼容 toast(e.message)）。
export function error(message, code, details, status) {
	const err = new Error(message || "请求失败");
	if (code !== undefined && code !== null) err.code = code;
	if (details !== undefined) err.details = details;
	if (status !== undefined) err.status = status;
	return err;
}

// 服务端 JSON 错误体 → {message, code?, details?}。兼容线上三种形态：
//   {error: '文案'}                        字符串错误（历史形态，多数路由）
//   {error: {code, message, details}}      结构化错误（chat 409 CHAT_BUSY / agent confirm）
//   {error: '文案', code: 'X', 其余字段}    code 与附加字段在顶层（chapters 409 CHAPTER_CONFLICT）
export function parseErrorBody(data) {
	if (!data || typeof data !== "object") return null;
	const e = data.error;
	if (e && typeof e === "object") {
		return {
			message: e.message || JSON.stringify(e),
			code: e.code,
			details: e.details !== undefined ? e.details : undefined,
		};
	}
	if (typeof e === "string" || typeof data.message === "string") {
		let details;
		if (data.details !== undefined) details = data.details;
		else if (
			data.current_updated_at !== undefined ||
			data.expected_updated_at !== undefined
		) {
			// 乐观锁 409：把当前/期望版本放进 details，前端可结构化展示而不用解析文案
			details = {};
			if (data.current_updated_at !== undefined)
				details.current_updated_at = data.current_updated_at;
			if (data.expected_updated_at !== undefined)
				details.expected_updated_at = data.expected_updated_at;
		}
		return {
			message: typeof e === "string" ? e : data.message,
			code: data.code,
			details: details,
		};
	}
	return null;
}

// 非 2xx 响应 → 结构化 Error（吞掉 JSON 解析失败，保留兜底文案）
export async function parseResponseError(res, fallback) {
	let msg = fallback || `请求失败 ${res.status}`;
	let code;
	let details;
	try {
		const data = await res.json();
		const parsed = parseErrorBody(data);
		if (parsed) {
			msg = parsed.message;
			code = parsed.code;
			details = parsed.details;
		}
	} catch {
		/* 非 JSON 响应：保留默认文案 */
	}
	return error(msg, code, details, res.status);
}

// SDK 的 UI-Stream 把工具失败放在 tool-output-error / tool-input-error / tool-output-denied
// 三个分片里（Vercel AI SDK：tool-error → tool-output-error）。服务端错误文案统一格式
// `[CODE] 说明`（见 server/tools/adapters/ai-sdk.js 的 toolErrorText），这里把码与说明拆开，
// 不靠猜：解析不到码就只给说明文本。此前这些分片被整段忽略，工具被拒绝的原因传不到页面。
const CODE_PREFIX = /^\[([A-Z0-9_]{3,64})\]\s*(.*)$/;

function parseErrorCodePrefix(text) {
	if (typeof text !== "string") return null;
	const m = CODE_PREFIX.exec(text.trim());
	if (!m) return null;
	return { code: m[1], message: m[2] || m[1] };
}

// 任意错误载荷（Error 实例 / SSE error 事件的 error 字段 / 字符串）→ {message, code?, details?}
export function normalizeError(err) {
	if (err == null) return { message: "未知错误" };
	if (typeof err === "string") {
		const parsed = parseErrorCodePrefix(err);
		if (parsed) return { message: parsed.message, code: parsed.code };
		return { message: err };
	}
	if (err instanceof Error) {
		const out = { message: err.message || String(err) };
		if (err.code !== undefined) {
			out.code = err.code;
		} else {
			const parsed = parseErrorCodePrefix(out.message);
			if (parsed) {
				out.code = parsed.code;
				out.message = parsed.message;
			}
		}
		if (err.details !== undefined) out.details = err.details;
		return out;
	}
	if (typeof err === "object") {
		let message =
			err.message || err.errorText || err.msg || JSON.stringify(err);
		let code = err.code;
		if (code == null || code === "") {
			const parsed = parseErrorCodePrefix(message);
			if (parsed) {
				code = parsed.code;
				message = parsed.message;
			}
		}
		return {
			message,
			code,
			details: err.details,
		};
	}
	return { message: String(err) };
}

export function parseToolErrorText(text) {
	const raw = String(text == null ? "" : text);
	const m = CODE_PREFIX.exec(raw.trim());
	if (!m) return { code: null, message: raw || "工具调用失败" };
	return { code: m[1], message: m[2] || m[1] };
}

// ---------- AbortController 管理 ----------
// 一次流一个句柄：signal 传给 fetch；stop() 由「停止生成」按钮调用；
// stopped()/reason() 供收尾时区分「用户停止」与「被新请求顶掉」。
export function createAbort() {
	const ctl =
		typeof AbortController !== "undefined" ? new AbortController() : null;
	let reason = null;
	return {
		signal: ctl ? ctl.signal : undefined,
		stop(why) {
			if (reason) return;
			reason = why || "user";
			if (ctl) {
				try {
					ctl.abort(reason);
				} catch {
					/* ignore */
				}
			}
		},
		stopped() {
			return reason !== null;
		},
		reason() {
			return reason;
		},
	};
}

export function isAbortError(e) {
	if (!e) return false;
	if (e.name === "AbortError") return true;
	return e.code === "ABORT_ERR" || e.code === 20; // DOMException AbortError 的 code
}

// ---------- 统一 SSE 解析 ----------
// 两套后端协议（书聊自定义事件 / Vercel AI SDK UI Message Stream）都是 `data: {...}\n\n` 线格式。
// 按行切分天然兼容任意分帧/半包/粘包：单换行切分是双换行切分的子集（分隔行是空行，被跳过）。
// event:/id:/retry: 字段行与注释行（:开头）跳过；JSON 解析失败的行（跨包半行、[DONE]）静默跳过。
export async function readSSE(response, onData) {
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buf = "";
	const processLine = (rawLine) => {
		const line = rawLine.trim();
		if (line.indexOf("data:") !== 0) return;
		const payload = line.slice(5).trim();
		if (!payload || payload === "[DONE]") return;
		let ev = null;
		try {
			ev = JSON.parse(payload);
		} catch {
			return;
		}
		if (ev) onData(ev);
	};
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		buf += decoder.decode(chunk.value, { stream: true });
		const lines = buf.split("\n");
		buf = lines.pop(); // 半行留到下一片
		for (let i = 0; i < lines.length; i++) {
			processLine(lines[i]);
		}
	}
	// 流读取结束时 flush TextDecoder 及剩余未处理的 buf，避免丢失无尾随换行的末行数据帧
	buf += decoder.decode();
	if (buf) {
		const tailLines = buf.split("\n");
		for (let i = 0; i < tailLines.length; i++) {
			processLine(tailLines[i]);
		}
	}
}

// ---------- 轻量 transcript 状态折叠（纯函数 reducer 思想，对齐 pi client/transcript.ts） ----------
// state 只由事件驱动；页面渲染只读 state，不再各自散装解析事件。
// aborted 不来自事件，由消费器在用户停止时直接置位（终态，见 consumeBookStream）。
export function createTranscript() {
	return {
		content: "", // 正文增量累计（瞬态）
		reasoning: "", // 思考增量累计（瞬态）
		retrieval: null, // 语义召回旧文 [{chapter, score, text}]
		tools: [], // 只读工具调用 [{name, args, result}]
		actions: [], // 写操作确认卡 [{id, name, args}]
		errors: [], // 流内错误（已归一为 {message, code?, details?}）
		recovering: 0, // 断流无缝续写次数
		autoCompact: 0, // 自动压缩掉的对话条数
		run: null,
		done: false, // 是否收到 done（权威快照）
		finalContent: null, // done 携带的全文（权威，覆盖增量累计）
		usage: null, // done 携带的 usage
		aborted: false, // 用户停止（部分输出保留在 content 里）
	};
}

export function foldEvent(state, ev) {
	if (!ev?.type) return state;
	switch (ev.type) {
		case "retrieval":
			state.retrieval = ev.hits || [];
			break;
		case "tool":
			state.tools.push({ name: ev.name, args: ev.args, result: ev.result });
			break;
		case "action":
			state.actions.push({ id: ev.id, name: ev.name, args: ev.args });
			break;
		case "reasoning":
			state.reasoning += ev.text || "";
			break;
		case "content":
			state.content += ev.text || "";
			break;
		case "recovering":
			state.recovering += 1;
			break;
		case "auto_compact":
			state.autoCompact += ev.archived || 0;
			break;
		case "done":
			state.done = true;
			if (ev.run) state.run = ev.run;
			if (typeof ev.content === "string") state.finalContent = ev.content; // 权威快照
			if (typeof ev.reasoning === "string" && ev.reasoning)
				state.reasoning = ev.reasoning;
			if (ev.usage) state.usage = ev.usage;
			break;
		case "error":
			state.errors.push(normalizeError(ev.error));
			break;
	}
	return state;
}

// 回调异常隔离：一个回调抛错不传染其他回调、不打断流解析
const call = (fn, args, name) => {
	if (typeof fn !== "function") return;
	try {
		fn.apply(null, args);
	} catch (e) {
		console.error(
			`[chat-event-hub] 回调异常（已隔离）：${name || "onEvent"}`,
			e,
		);
	}
};

// ---------- 书聊流消费（POST /api/books/:id/chat/stream 协议） ----------
// handlers（全部可选）：
//   onDelta(text)          正文增量
//   onReasoning(text)      思考增量
//   onTool(t)              只读工具调用 {name, args, result}
//   onAction(a)            写操作确认卡 {id, name, args}
//   onRetrieval(hits)      语义召回旧文
//   onRecovering()         断流无缝续写提示（每流至多回调一次）
//   onAutoCompact(n)       自动压缩发生
//   onError(info)          流内错误（{message, code?, details?}）
//   onDone(ev, state)      done 事件；ev=null 表示流结束但没等到 done（异常断流）
//   onEvent(ev)            原始事件（向后兼容/扩展）
// 返回折叠后的 transcript 终态（含 aborted 标志与部分输出）。
export async function consumeBookStream(response, handlers) {
	const h = handlers || {};
	const state = createTranscript();
	let recoveringFired = false;
	try {
		await readSSE(response, (ev) => {
			foldEvent(state, ev);
			switch (ev.type) {
				case "retrieval":
					call(h.onRetrieval, [ev.hits || []], "onRetrieval");
					break;
				case "tool":
					call(
						h.onTool,
						[{ name: ev.name, args: ev.args, result: ev.result }],
						"onTool",
					);
					break;
				case "action":
					call(
						h.onAction,
						[{ id: ev.id, name: ev.name, args: ev.args }],
						"onAction",
					);
					break;
				case "reasoning":
					call(h.onReasoning, [ev.text || ""], "onReasoning");
					break;
				case "recovering":
					if (!recoveringFired) {
						recoveringFired = true;
						call(h.onRecovering, [], "onRecovering");
					}
					break;
				case "content":
					call(h.onDelta, [ev.text || ""], "onDelta");
					break;
				case "auto_compact":
					call(h.onAutoCompact, [ev.archived || 0], "onAutoCompact");
					break;
				case "error":
					call(h.onError, [normalizeError(ev.error)], "onError");
					break;
				case "done":
					call(h.onDone, [ev, state], "onDone");
					break;
			}
			call(h.onEvent, [ev], "onEvent");
		});
	} catch (e) {
		if (isAbortError(e)) {
			// 用户停止不是错误：部分输出保留在 state 里，由页面决定如何渲染（pi「中止三定律」之二）
			state.aborted = true;
		} else {
			throw e;
		}
	}
	if (!state.done) call(h.onDone, [null, state], "onDone");
	return state;
}

// ---------- 助手流消费（POST /api/agent/chat，Vercel AI SDK UI Message Stream 协议） ----------
// 把细粒度 UI-Stream 事件归一为与书聊一致的回调形态，助手页不再自写分帧解析器：
//   onReasoningStart() / onReasoningDelta(text) / onReasoningEnd()
//   onDelta(text) / onTextEnd()
//   onToolCall({toolCallId, toolName, input})
//   onToolOutput({toolCallId, output})
//   onToolError({toolCallId, toolName, code, message})  工具被拒绝/失败（含 TOOL_NOT_ALLOWED）
//   onError(info) / onEvent(part)
// 返回 {text, aborted, run, toolErrors}：toolErrors 是本轮工具错误（页面据此显示「被拒绝的工具」，
// 不再靠聊天话术猜为什么没执行）。
export async function consumeAgentStream(response, handlers) {
	const h = handlers || {};
	let text = "";
	let run = null;
	let aborted = false;
	let finished = false;
	let streamError = null;
	const toolErrors = [];
	const toolNames = {}; // toolCallId -> toolName（SDK 的 tool-output-error 分片不带工具名，靠入参分片补上）
	const toolError = (part, kind) => {
		const parsed = parseToolErrorText(part.errorText || part.error);
		const info = {
			toolCallId: part.toolCallId || null,
			toolName:
				part.toolName ||
				(part.toolCallId ? toolNames[part.toolCallId] : null) ||
				null,
			code: parsed.code,
			message: parsed.message,
			kind: kind,
		};
		toolErrors.push(info);
		call(h.onToolError, [info], "onToolError");
		return info;
	};
	try {
		await readSSE(response, (part) => {
			if (!part?.type) return;
			switch (part.type) {
				case "reasoning-start":
					call(h.onReasoningStart, [part], "onReasoningStart");
					break;
				case "reasoning-delta":
					call(h.onReasoningDelta, [part.delta || ""], "onReasoningDelta");
					break;
				case "reasoning-end":
					call(h.onReasoningEnd, [part], "onReasoningEnd");
					break;
				case "text-delta":
					text += part.delta || "";
					call(h.onDelta, [part.delta || ""], "onDelta");
					break;
				case "text-end":
					call(h.onTextEnd, [part], "onTextEnd");
					break;
				case "tool-input-available":
					if (part.toolCallId)
						toolNames[part.toolCallId] = part.toolName || null;
					call(
						h.onToolCall,
						[
							{
								toolCallId: part.toolCallId,
								toolName: part.toolName,
								input: part.input,
							},
						],
						"onToolCall",
					);
					break;
				case "tool-input-error":
					toolError(part, "invalid_input");
					break;
				case "tool-output-available":
					call(
						h.onToolOutput,
						[{ toolCallId: part.toolCallId, output: part.output }],
						"onToolOutput",
					);
					break;
				case "tool-output-error":
					toolError(part, "tool_error");
					break;
				case "tool-output-denied":
					toolError(part, "denied");
					break;
				case "finish":
					finished = true;
					run = part.messageMetadata?.run || null;
					if (
						part.messageMetadata &&
						typeof part.messageMetadata.finalContent === "string"
					)
						text = part.messageMetadata.finalContent;
					call(h.onDone, [{ text: text, run: run }], "onDone");
					break;
				case "error": {
					let errInfo;
					if (part.error && typeof part.error === "object") {
						const structured = normalizeError(part.error);
						if (typeof part.errorText === "string" && part.errorText) {
							const fromText = normalizeError(part.errorText);
							errInfo = {
								message: structured.message || fromText.message,
								code: structured.code ?? fromText.code,
								details: structured.details,
							};
						} else {
							errInfo = structured;
						}
					} else {
						errInfo = normalizeError(part.errorText || part.error);
					}
					streamError = errInfo;
					call(h.onError, [errInfo], "onError");
					break;
				}
			}
			call(h.onEvent, [part], "onEvent");
		});
	} catch (e) {
		if (isAbortError(e)) aborted = true;
		else throw e;
	}
	if (!aborted && !finished) {
		if (streamError) {
			throw error(
				streamError.message || "流式响应异常中断",
				streamError.code || "STREAM_INTERRUPTED",
				streamError.details,
			);
		}
		const err = error(
			"流式响应异常中断（连接在完成前关闭）",
			"STREAM_INTERRUPTED",
		);
		call(h.onError, [normalizeError(err)], "onError");
		throw err;
	}
	return { text: text, aborted: aborted, run: run, toolErrors: toolErrors };
}

// ---------- S2-01：重复请求的 JSON 结果通道 ----------
// 服务端幂等语义：同 session+requestId 的重试不再给 SSE，而是 JSON
// { runId, status, duplicate:true, sessionKey }（运行中 202 / 已终结 200）。
// 消费方先查 Content-Type 再决定走 SSE 还是这条轮询通道——绝不把 JSON 当新 SSE 解析，
// 更不重发业务请求；原结果从 GET /api/runs/:id/events 回读（事件由服务端顺序编号）。
export function isJsonResponse(res) {
	const ct = res.headers?.get("content-type") || "";
	return ct.indexOf("application/json") >= 0;
}

export function isActiveStatus(status) {
	return status === "running" || status === "awaiting_confirmation";
}

export function newRequestId(prefix) {
	return `${prefix || "req"}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

// 轮询运行事件直到终态。onEvent 收 { runId, seq, type, payload, createdAt }；
// 网络抖动重试而非失败；用户 abort 以 AbortError 形态抛出（与 SSE 一致）。
export async function waitRunEvents(opts) {
	const o = opts || {};
	let after = o.afterSeq || 0;
	const interval = o.intervalMs || 1500;
	for (;;) {
		if (o.signal?.aborted) {
			const ae = new Error("等待运行结果时已停止");
			ae.name = "AbortError";
			throw ae;
		}
		let res = null;
		try {
			res = await fetch(
				`/api/runs/${encodeURIComponent(o.runId)}/events?afterSeq=${after}`,
				{
					headers: { "x-session-key": o.sessionKey || "" },
					signal: o.signal,
				},
			);
		} catch (e) {
			if (isAbortError(e)) throw e;
			await new Promise((r) => {
				setTimeout(r, interval);
			});
			continue; // 轮询通道的网络抖动重试
		}
		if (res.ok) {
			let data = null;
			try {
				data = await res.json();
			} catch {
				data = null;
			}
			if (data) {
				const evs = data.events || [];
				for (let i = 0; i < evs.length; i++)
					call(o.onEvent, [evs[i]], "onEvent");
				if (data.nextAfterSeq != null) after = data.nextAfterSeq;
				if (data.status && !isActiveStatus(data.status))
					return { status: data.status };
			}
		} else if (res.status === 404 || res.status === 403) {
			throw await parseResponseError(res, "无法读取运行结果");
		}
		await new Promise((r) => {
			setTimeout(r, interval);
		});
	}
}

// ---------- 多路复用 SSE 信封与多流订阅存储（versioned envelope + per-(runId, actorId) store） ----------
export const ENVELOPE_VERSION = 1;

export function streamKey(runId, actorId) {
	return `${String(runId == null || runId === "" ? "default" : runId)}::${String(actorId == null || actorId === "" ? "default" : actorId)}`;
}

export function createEnvelope(input) {
	const src = input || {};
	const env = {
		version: src.version ?? ENVELOPE_VERSION,
		runId: String(
			src.runId == null || src.runId === "" ? "default" : src.runId,
		),
		seq:
			typeof src.seq === "number" && Number.isFinite(src.seq) ? src.seq : null,
		actorId: String(
			src.actorId == null || src.actorId === "" ? "default" : src.actorId,
		),
		type: String(src.type || ""),
		payload: src.payload !== undefined ? src.payload : {},
		ts: typeof src.ts === "number" ? src.ts : Date.now(),
	};
	if (src.ephemeral === true) env.ephemeral = true;
	return env;
}

function resolveActorId(raw, payloadObj, d) {
	if (raw.actorId != null && raw.actorId !== "") return raw.actorId;
	if (raw.actor_id != null && raw.actor_id !== "") return raw.actor_id;
	if (payloadObj && typeof payloadObj === "object") {
		if (payloadObj.actorId != null && payloadObj.actorId !== "")
			return payloadObj.actorId;
		if (payloadObj.actor_id != null && payloadObj.actor_id !== "")
			return payloadObj.actor_id;
		if (payloadObj.actor != null && payloadObj.actor !== "")
			return payloadObj.actor;
		if (payloadObj.characterId != null && payloadObj.characterId !== "")
			return payloadObj.characterId;
		if (payloadObj.character_id != null && payloadObj.character_id !== "")
			return payloadObj.character_id;
		if (payloadObj.role != null && payloadObj.role !== "")
			return payloadObj.role;
	}
	return d.actorId ?? "default";
}

export function normalizeEnvelope(raw, defaults) {
	const d = defaults || {};
	if (!raw || typeof raw !== "object") {
		return createEnvelope({
			runId: d.runId,
			seq: d.seq,
			actorId: d.actorId,
			type: "unknown",
			payload: { raw },
		});
	}
	const hasEnvelopePayload =
		Object.hasOwn(raw, "payload") &&
		(Object.hasOwn(raw, "runId") ||
			Object.hasOwn(raw, "simId") ||
			Object.hasOwn(raw, "sim_id") ||
			Object.hasOwn(raw, "actorId") ||
			Object.hasOwn(raw, "seq") ||
			Object.hasOwn(raw, "version"));
	if (hasEnvelopePayload) {
		const payloadObj =
			raw.payload && typeof raw.payload === "object" ? raw.payload : null;
		const ephemeral = Boolean(raw.ephemeral || payloadObj?.ephemeral);
		return createEnvelope({
			version: raw.version ?? ENVELOPE_VERSION,
			runId: raw.runId ?? raw.run_id ?? raw.simId ?? raw.sim_id ?? d.runId,
			seq: raw.seq ?? d.seq,
			actorId: resolveActorId(raw, payloadObj, d),
			type: raw.type,
			payload: raw.payload,
			ts: raw.ts,
			...(ephemeral ? { ephemeral: true } : {}),
		});
	}
	return createEnvelope({
		version: ENVELOPE_VERSION,
		runId:
			raw.runId ??
			raw.run_id ??
			raw.simId ??
			raw.sim_id ??
			d.runId ??
			"default",
		seq: typeof raw.seq === "number" ? raw.seq : (d.seq ?? null),
		actorId: resolveActorId(raw, raw, d),
		type: raw.type || "event",
		payload: raw,
		ts: raw.ts,
		...(raw.ephemeral ? { ephemeral: true } : {}),
	});
}

function appendTranscriptBlock(state, text) {
	if (typeof text !== "string" || !text) return;
	if (!state.content) {
		state.content = text;
	} else if (!state.content.endsWith(text)) {
		state.content += state.content.endsWith("\n") ? text : `\n${text}`;
	}
}

function foldEnvelopeIntoTranscript(state, env) {
	const p = env.payload && typeof env.payload === "object" ? env.payload : {};
	switch (env.type) {
		case "content":
		case "delta":
		case "text-delta":
			state.content += p.text ?? p.delta ?? "";
			break;
		case "reasoning":
		case "reasoning-delta":
			state.reasoning += p.text ?? p.delta ?? "";
			break;
		case "retrieval":
			state.retrieval = p.hits || [];
			break;
		case "tool":
			state.tools.push({ name: p.name, args: p.args, result: p.result });
			break;
		case "tool-input-available":
			state.tools.push({
				toolCallId: p.toolCallId,
				name: p.toolName,
				args: p.input,
				result: null,
			});
			break;
		case "tool-output-available": {
			const hit = state.tools.find((t) => t.toolCallId === p.toolCallId);
			if (hit) hit.result = p.output;
			break;
		}
		case "action":
			state.actions.push({ id: p.id, name: p.name, args: p.args });
			break;
		case "recovering":
			state.recovering += 1;
			break;
		case "auto_compact":
			state.autoCompact += p.archived || 0;
			break;
		case "belief":
			if (!Array.isArray(state.beliefs)) state.beliefs = [];
			if (p.belief !== undefined) state.beliefs.push(p.belief);
			else if (p.text !== undefined) state.beliefs.push(p.text);
			break;
		case "pov":
			state.pov = p.pov ?? p.text ?? null;
			break;
		case "director_cue":
			if (!Array.isArray(state.cues)) state.cues = [];
			state.cues.push(p.cue ?? p.text ?? "");
			break;
		case "status":
		case "tick_status":
			state.status = p.status || state.status;
			break;
		case "phase":
			state.phase = p.label || p.name || p.kind || "";
			break;
		case "simulation_started":
			state.status = "running";
			state.phase = "simulation_started";
			break;
		case "turn_started":
			state.status = "running";
			if (p.turn != null) state.turn = p.turn;
			state.phase = p.turn != null ? `turn:${p.turn}` : "turn_started";
			break;
		case "agent_event":
			if (p.type === "text_delta" || p.type === "text-delta") {
				state.content += p.text ?? p.delta ?? "";
			} else if (
				p.type === "reasoning" ||
				p.type === "reasoning_delta" ||
				p.type === "reasoning-delta"
			) {
				state.reasoning += p.text ?? p.delta ?? "";
			} else if (p.type === "tool" || p.type === "tool_call") {
				state.tools.push({
					name: p.name || p.toolName,
					args: p.args ?? p.input,
					result: p.result ?? p.output ?? null,
				});
			} else if (p.phase) {
				state.phase = p.phase;
			}
			break;
		case "gm_observation":
			state.phase = "observation";
			appendTranscriptBlock(state, p.text ?? "");
			break;
		case "character_action":
			state.phase = "character_action";
			appendTranscriptBlock(state, p.action ?? p.text ?? "");
			break;
		case "gm_resolution":
			state.phase = "resolution";
			appendTranscriptBlock(state, p.text ?? "");
			break;
		case "turn_finished":
			if (p.turn != null) state.turn = p.turn;
			state.phase =
				p.turn != null ? `turn_finished:${p.turn}` : "turn_finished";
			break;
		case "critic_review":
			state.phase = "critic_review";
			if (typeof p.text === "string") {
				state.criticNotes = p.text;
				appendTranscriptBlock(state, p.text);
			}
			break;
		case "simulation_paused":
			state.status = "paused";
			state.phase = "paused";
			if (p.reason) state.reason = p.reason;
			break;
		case "simulation_finished":
			state.done = true;
			state.status = "finished";
			state.phase = "finished";
			break;
		case "simulation_cancelled":
			state.done = true;
			state.status = "cancelled";
			state.phase = "cancelled";
			if (p.reason) state.reason = p.reason;
			break;
		case "simulation_error":
			state.done = true;
			state.status = "error";
			state.phase = "error";
			state.errors.push(normalizeError(p.error || p.message || p));
			break;
		case "proposals_promoted":
			state.phase = "proposals_promoted";
			state.promotedProposals =
				p.proposals || p.proposalIds || p.promoted || [];
			break;
		case "done":
		case "finish":
			state.done = true;
			state.status = "done";
			if (p.run || p.messageMetadata?.run)
				state.run = p.run || p.messageMetadata.run;
			if (typeof p.content === "string") state.finalContent = p.content;
			else if (typeof p.messageMetadata?.finalContent === "string")
				state.finalContent = p.messageMetadata.finalContent;
			if (typeof p.reasoning === "string" && p.reasoning)
				state.reasoning = p.reasoning;
			if (p.usage) state.usage = p.usage;
			break;
		case "error":
			state.errors.push(normalizeError(p.error || p.errorText || p));
			state.status = "error";
			break;
		default:
			foldEvent(state, { ...p, type: env.type });
			break;
	}
	return state;
}

export function createStreamStore() {
	const lanes = new Map();
	const runLastSeq = new Map();
	const listeners = new Set();

	function ensureLane(runId, actorId) {
		const key = streamKey(runId, actorId);
		let lane = lanes.get(key);
		if (!lane) {
			const transcript = createTranscript();
			transcript.beliefs = [];
			transcript.pov = null;
			transcript.cues = [];
			transcript.status = "streaming";
			transcript.phase = "";
			lane = {
				key,
				runId: String(runId == null || runId === "" ? "default" : runId),
				actorId: String(
					actorId == null || actorId === "" ? "default" : actorId,
				),
				transcript,
				lastSeq: -1,
				pending: new Map(),
				events: [],
			};
			lanes.set(key, lane);
		}
		return lane;
	}

	function notify(env, lane) {
		for (const sub of listeners) {
			const f = sub.filter;
			if (f) {
				if (f.runId != null && String(f.runId) !== lane.runId) continue;
				if (f.actorId != null && String(f.actorId) !== lane.actorId) continue;
				if (f.type != null && f.type !== env.type) continue;
			}
			call(sub.listener, [env, lane], "streamStore.subscribe");
		}
	}

	function applyNow(lane, env) {
		if (env.ephemeral) {
			foldEnvelopeIntoTranscript(lane.transcript, env);
			lane.events.push(env);
			notify(env, lane);
			return env;
		}
		if (typeof env.seq === "number" && Number.isFinite(env.seq)) {
			lane.lastSeq = env.seq;
			const prevRunSeq = runLastSeq.has(lane.runId)
				? runLastSeq.get(lane.runId)
				: -1;
			if (lane.lastSeq > prevRunSeq) {
				runLastSeq.set(lane.runId, lane.lastSeq);
			}
		}
		foldEnvelopeIntoTranscript(lane.transcript, env);
		lane.events.push(env);
		notify(env, lane);
		return env;
	}

	function ingest(rawOrEnvelope, defaults) {
		const env = normalizeEnvelope(rawOrEnvelope, defaults);
		const lane = ensureLane(env.runId, env.actorId);
		if (env.ephemeral) {
			const applied = [applyNow(lane, env)];
			return { applied, buffered: false, duplicate: false, lane };
		}
		if (typeof env.seq === "number" && Number.isFinite(env.seq)) {
			if (lane.lastSeq >= 0 && env.seq <= lane.lastSeq) {
				return { applied: [], buffered: false, duplicate: true, lane };
			}
			const expectedRun = runLastSeq.has(lane.runId)
				? runLastSeq.get(lane.runId) + 1
				: null;
			const isImmediate =
				lane.lastSeq < 0
					? env.seq === 0 ||
						env.seq === 1 ||
						(expectedRun !== null && env.seq === expectedRun)
					: env.seq === lane.lastSeq + 1 ||
						(expectedRun !== null && env.seq === expectedRun);
			if (!isImmediate) {
				lane.pending.set(env.seq, env);
				return { applied: [], buffered: true, duplicate: false, lane };
			}
			const applied = [applyNow(lane, env)];
			while (lane.pending.has(lane.lastSeq + 1)) {
				const nextSeq = lane.lastSeq + 1;
				const queued = lane.pending.get(nextSeq);
				lane.pending.delete(nextSeq);
				applied.push(applyNow(lane, queued));
			}
			return { applied, buffered: false, duplicate: false, lane };
		}
		const applied = [applyNow(lane, env)];
		return { applied, buffered: false, duplicate: false, lane };
	}

	function flushPending(runId, actorId) {
		const targets =
			runId != null
				? actorId != null
					? [lanes.get(streamKey(runId, actorId))].filter(Boolean)
					: [...lanes.values()].filter((l) => l.runId === String(runId))
				: [...lanes.values()];
		const flushed = [];
		for (const lane of targets) {
			const seqs = [...lane.pending.keys()].sort((a, b) => a - b);
			for (const seq of seqs) {
				const queued = lane.pending.get(seq);
				lane.pending.delete(seq);
				flushed.push(applyNow(lane, queued));
			}
		}
		return flushed;
	}

	function subscribe(filterOrListener, maybeListener) {
		const filter =
			typeof filterOrListener === "function" ? null : filterOrListener || null;
		const listener =
			typeof filterOrListener === "function" ? filterOrListener : maybeListener;
		if (typeof listener !== "function") return () => {};
		const entry = { filter, listener };
		listeners.add(entry);
		return () => {
			listeners.delete(entry);
		};
	}

	function getStream(runId, actorId) {
		return lanes.get(streamKey(runId, actorId)) || null;
	}

	function getRun(runId) {
		const rid = String(runId == null || runId === "" ? "default" : runId);
		const actors = [...lanes.values()].filter((l) => l.runId === rid);
		return { runId: rid, actors };
	}

	function listStreams() {
		return [...lanes.values()];
	}

	function clearRun(runId) {
		const rid = String(runId == null || runId === "" ? "default" : runId);
		runLastSeq.delete(rid);
		for (const [k, lane] of lanes.entries()) {
			if (lane.runId === rid) lanes.delete(k);
		}
	}

	function reset() {
		lanes.clear();
		runLastSeq.clear();
		listeners.clear();
	}

	return {
		ingest,
		flushPending,
		subscribe,
		getStream,
		getRun,
		listStreams,
		clearRun,
		reset,
	};
}

let defaultStreamStore = null;

export function getDefaultStreamStore() {
	if (!defaultStreamStore) defaultStreamStore = createStreamStore();
	return defaultStreamStore;
}

export async function consumeMultiplexedStream(response, opts) {
	const o = opts || {};
	const store = o.store || getDefaultStreamStore();
	const defaults = {
		runId: o.runId || "default",
		actorId: o.actorId || "default",
	};
	const seenRunIds = new Set();
	let aborted = false;
	try {
		await readSSE(response, (raw) => {
			const res = store.ingest(raw, defaults);
			if (res.lane?.runId) seenRunIds.add(res.lane.runId);
			for (const env of res.applied) {
				call(o.onEnvelope, [env, res.lane], "onEnvelope");
			}
		});
	} catch (e) {
		if (isAbortError(e)) {
			aborted = true;
			const abortRunIds = seenRunIds.size
				? [...seenRunIds]
				: [String(defaults.runId)];
			for (const rid of abortRunIds) {
				const run = store.getRun(rid);
				for (const lane of run.actors) {
					lane.transcript.aborted = true;
					lane.transcript.status = "aborted";
				}
			}
		} else {
			throw e;
		}
	}
	const targetRunIds = seenRunIds.size
		? [...seenRunIds]
		: [String(defaults.runId)];
	for (const rid of targetRunIds) {
		const flushed = store.flushPending(rid);
		for (const env of flushed) {
			const lane = store.getStream(env.runId, env.actorId);
			call(o.onEnvelope, [env, lane], "onEnvelope");
		}
	}
	const primaryRunId =
		o.runId != null && o.runId !== ""
			? String(o.runId)
			: targetRunIds[0] || String(defaults.runId);
	const actors = [];
	const seenLaneKeys = new Set();
	for (const rid of targetRunIds) {
		for (const lane of store.getRun(rid).actors) {
			if (!seenLaneKeys.has(lane.key)) {
				seenLaneKeys.add(lane.key);
				actors.push(lane);
			}
		}
	}
	const snapshot = {
		runId: primaryRunId,
		aborted,
		actors,
	};
	call(o.onDone, [snapshot], "onDone");
	return snapshot;
}

// 旧 IIFE 的 window.ChatEventHub 面（16 API）由本模块 ES 命名导出逐一对应；
// 旧名桥注册见 bridges/legacy-bridge.jsx（legacy :385-402 赋值块逐名对应，零 default 聚合导出）。
