// 写作页壳的轻量事件、布局折叠与返回锚辅助——独立于 BookShell.jsx，
// 使 AppRouter.jsx（入口 chunk）与 AgentWorkspace.jsx 不必静态拉入 BookShell 及其编辑器依赖。
import { getApp } from "./app-runtime.js";
import { isDrawer, syncDrawerToggles, toggleDrawer } from "./narrow-layout.js";

const LAYOUT_PREFIX = "writing_layout_v1:";
const CHAT_LAYOUT_PREFIX = "writing_chat_layout_v1:";
const RETURN_KEY = "novel-writing-return";

function $(id) {
	return document.getElementById(id);
}

// ---------- 布局折叠（book.js :18-42） ----------
function readFlag(key) {
	try {
		return localStorage.getItem(key) === "collapsed";
	} catch (_e) {
		return false;
	}
}

function saveFlag(key, collapsed) {
	try {
		localStorage.setItem(key, collapsed ? "collapsed" : "full");
	} catch (_e) {
		/* 忽略 */
	}
}

export function readLayoutCollapsed(bookId) {
	return readFlag(LAYOUT_PREFIX + String(bookId));
}

export function saveLayoutCollapsed(bookId, collapsed) {
	saveFlag(LAYOUT_PREFIX + String(bookId), collapsed);
}

export function readChatLayoutCollapsed(bookId) {
	return readFlag(CHAT_LAYOUT_PREFIX + String(bookId));
}

// 顶栏两个折叠按钮是纯图标按钮：状态只写 aria-label/aria-expanded/mode-on，不改 textContent（会冲掉图标）
function applyPanelToggle(benchClass, btnId, labels, collapsed) {
	const bench = $("book-workbench");
	if (bench) bench.classList.toggle(benchClass, !!collapsed);
	const btn = $(btnId);
	if (btn) {
		btn.setAttribute("aria-label", collapsed ? labels[0] : labels[1]);
		btn.classList.toggle("mode-on", !!collapsed);
		btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
	}
	syncDrawerToggles();
	return !!collapsed;
}

export function applyLeftPanelLayout(collapsed) {
	return applyPanelToggle(
		"left-collapsed",
		"btn-toggle-left-panel",
		["展开侧栏", "收起侧栏"],
		collapsed,
	);
}

// 窄屏下左栏/写作助手是抽屉：按钮只开合抽屉，不改按书记住的收起偏好
export function toggleLeftPanel() {
	if (isDrawer("nav")) return !toggleDrawer("nav");
	const book = getApp().state.currentBook;
	const next = !(book && readLayoutCollapsed(book.id));
	if (book) saveLayoutCollapsed(book.id, next);
	return applyLeftPanelLayout(next);
}

export function isLeftPanelCollapsed() {
	const bench = $("book-workbench");
	return !!bench && bench.classList.contains("left-collapsed");
}

export function applyChatPanelLayout(collapsed) {
	return applyPanelToggle(
		"chat-collapsed",
		"btn-toggle-chat-panel",
		["展开写作助手", "收起写作助手"],
		collapsed,
	);
}

export function toggleChatPanel() {
	if (isDrawer("chat")) return !toggleDrawer("chat");
	const book = getApp().state.currentBook;
	const next = !(book && readChatLayoutCollapsed(book.id));
	if (book) saveFlag(CHAT_LAYOUT_PREFIX + String(book.id), next);
	return applyChatPanelLayout(next);
}

// ---------- 返回锚（book.js :85-118） ----------
function readReturnTarget() {
	try {
		const raw = sessionStorage.getItem(RETURN_KEY);
		if (!raw) return null;
		const t = JSON.parse(raw);
		// biome-ignore lint/complexity/useOptionalChain: 逐字等值 book.js:91（t 可为原始值；保值移植）
		return t && t.bookId ? t : null;
	} catch (_e) {
		return null;
	}
}

export function updateAgentReturnLink() {
	const link = $("agent-return-writing");
	if (!link) return;
	const t = readReturnTarget();
	link.classList.toggle("hidden", !t);
	if (t) link.href = `#/book/${t.bookId}`;
}

export function saveWritingReturn(target) {
	try {
		sessionStorage.setItem(RETURN_KEY, JSON.stringify(target || {}));
	} catch (_e) {
		/* 忽略 */
	}
	updateAgentReturnLink();
}

export function readWritingReturn() {
	return readReturnTarget();
}

export function clearWritingReturn() {
	try {
		sessionStorage.removeItem(RETURN_KEY);
	} catch (_e) {
		/* 忽略 */
	}
	updateAgentReturnLink();
}

// ---------- 加载期绑定（book.js :120-137） ----------
export function bindShellEvents() {
	const btn = $("btn-toggle-left-panel");
	if (btn && !btn.dataset.shellBound) {
		btn.dataset.shellBound = "1";
		btn.onclick = () => {
			toggleLeftPanel();
		};
	}
	const chatBtn = $("btn-toggle-chat-panel");
	if (chatBtn && !chatBtn.dataset.shellBound) {
		chatBtn.dataset.shellBound = "1";
		chatBtn.onclick = () => {
			toggleChatPanel();
		};
	}
	const link = $("agent-return-writing");
	if (link && !link.dataset.shellBound) {
		link.dataset.shellBound = "1";
		link.onclick = (ev) => {
			const t = readReturnTarget();
			if (!t) return; // 没有来源就不拦默认跳转
			// biome-ignore lint/complexity/useOptionalChain: 逐字等值 book.js:132（保值移植）
			if (ev && ev.preventDefault) ev.preventDefault();
			window.location.hash = `#/book/${t.bookId}`; // 路由 → React 壳消费返回锚
		};
	}
	updateAgentReturnLink();
}
