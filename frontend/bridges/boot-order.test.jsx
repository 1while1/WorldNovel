// @vitest-environment jsdom
// T6（P6-2 Plan §4-T6）模块装载序契约：
//   ① 源 `frontend/index.html` 零内联段（唯一 script＝Vite entry 声明 `/entry.jsx`；产物面 script 由 Vite 注入）；
//   ② `frontend/entry.jsx` 源码序＝取得 App 单例 → `runStatus.observeApi()`/运行时初始化 → 自挂载件 → `createRoot`；
//   ③ 导入 `entry.jsx` 模块图（jsdom 壳）后：App 单例可用、`#toast` 文案路径可用、
//      编辑器 8 名与聊天 11 名命令面齐备（T3 的端到端版）。
//
// 红态成因（HEAD `1d8e0af`）：entry.jsx 序为 `registerLegacyBridges()/registerAppBridges()`；
// index.html 三段内联在盘；`getApp`／`bindChatEvents` 未落地。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 模块装载测试也创建真实 React root；在 jsdom 关闭前刷新并释放全部 root。
const { mountedRoots } = vi.hoisted(() => ({ mountedRoots: [] }));
vi.mock("react-dom/client", async (importOriginal) => {
	const original = await importOriginal();
	return {
		...original,
		createRoot(...args) {
			const root = original.createRoot(...args);
			mountedRoots.push(root);
			return root;
		},
	};
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const INDEX_HTML = fs.readFileSync(
	path.join(REPO_ROOT, "frontend", "index.html"),
	"utf8",
);
const ENTRY = fs.readFileSync(
	path.join(REPO_ROOT, "frontend", "entry.jsx"),
	"utf8",
);
const STATIC_DOC = new JSDOM(INDEX_HTML).window.document;

const CHAT_API_NAMES = [
	"openAgentDiscussion",
	"setStatusPollingVisible",
	"refreshRunStatus",
	"renderRunCard",
	"loadChat",
	"loadWorld",
	"loadCharacters",
	"bindChatEvents",
	"currentWritingConversationId",
	"renderActionCard",
	"renderToolEvent",
];
const EDITOR_METHODS = [
	"loadChapters",
	"selectChapter",
	"saveChapter",
	"_doSaveChapter",
	"hasUnsavedChanges",
	"clearUnsaved",
	"leaveGuard",
	"bindChapterEvents",
];

function buildShellHtml() {
	const appRoot = '<div id="app-root"></div>';
	const book = STATIC_DOC.getElementById("page-book").outerHTML;
	const modal = STATIC_DOC.getElementById("modal-mask").outerHTML;
	const toast = STATIC_DOC.getElementById("toast").outerHTML;
	return `${appRoot}${book}${modal}${toast}`;
}

function cleanup() {
	act(() => {
		for (const root of mountedRoots.splice(0)) root.unmount();
	});
	document.body.innerHTML = "";
	delete window.App;
	delete window.BookPage;
	delete window.MozhenApp;
	delete window.MozhenBookChat;
	delete window.MozhenChapterEditor;
	delete window.MozhenBookShell;
	delete window.MozhenBookOutline;
	delete window.MozhenStateBook;
	delete window.MozhenSidebarConfig;
	delete window.MozhenShelf;
	delete window.MozhenSettings;
	delete window.StyleHealth;
	delete window.ChapterConflict;
	delete window.ChatEventHub;
	delete window.RunStatus;
	delete globalThis.fetch;
}

beforeEach(() => {
	cleanup();
	document.body.innerHTML = buildShellHtml();
	localStorage.clear();
	sessionStorage.clear();
	globalThis.fetch = async () => ({
		ok: true,
		status: 200,
		headers: { get: () => "application/json" },
		json: async () => ({}),
		body: null,
	});
	window.App = {
		state: { currentBook: null, currentChapterId: null, currentVolumeId: null },
		async api() {
			return {};
		},
		toast() {},
		escapeHtml: (s) => String(s ?? ""),
		openModal() {},
		closeModal() {},
	};
});

afterEach(cleanup);

describe("T6 模块装载序契约（桥/桩退役后的唯一样式）", () => {
	it("T6-1 源 frontend/index.html 零内联段：唯一 script＝Vite entry 声明 /entry.jsx（P6-3 转写）", () => {
		const tags = INDEX_HTML.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) || [];
		const inline = tags.filter(
			(t) =>
				t
					.replace(/^<script\b[^>]*>/, "")
					.replace(/<\/script>$/, "")
					.trim() !== "",
		);
		expect(inline.length).toBe(0);
		expect(tags.length).toBe(1);
		expect(tags[0]).toMatch(/src\s*=\s*["']\/entry\.jsx["']/);
	});

	it("T6-2 entry.jsx 源码序：同步核心启动（getApp/observeApi）→ createRoot；5 件写作页挂件延后至 ensureBookRuntime 动态装载", () => {
		const iCreate = ENTRY.indexOf("createRoot(");
		expect(iCreate).toBeGreaterThan(-1);
		const iInit = ENTRY.indexOf("initFrontendRuntime(");
		expect(iInit, "entry.jsx 未调 initFrontendRuntime").toBeGreaterThan(-1);
		expect(iInit).toBeLessThan(iCreate);
		const bridge = fs.readFileSync(
			path.join(REPO_ROOT, "frontend", "bridges", "legacy-bridge.jsx"),
			"utf8",
		);
		// 两阶段导出均在位
		expect(bridge).toMatch(/export function initFrontendRuntime/);
		expect(bridge).toMatch(/export function ensureBookRuntime/);
		// 核心启动：getApp + observeApi；5 件写作页挂件不得静态 import
		expect(bridge).not.toMatch(
			/^import\s+.*from\s+["']\.\.\/components\/(ChapterEditorPanel|ChatJumpBottom|FocusModeOverlay|StyleHealthPanel|WorkbenchResizer)\.jsx["']/m,
		);
		const iObserve = bridge.indexOf("observeApi()");
		const iEnsure = bridge.indexOf("export function ensureBookRuntime");
		const iMountChat = bridge.indexOf("chatJumpBottom.mount()");
		expect(iObserve).toBeGreaterThan(-1);
		expect(iEnsure).toBeGreaterThan(iObserve);
		expect(iMountChat).toBeGreaterThan(iEnsure);
		for (const mod of [
			"ChatJumpBottom.jsx",
			"WorkbenchResizer.jsx",
			"StyleHealthPanel.jsx",
			"ChapterEditorPanel.jsx",
			"FocusModeOverlay.jsx",
		]) {
			expect(bridge, `ensureBookRuntime 应动态 import ${mod}`).toContain(
				`import("../components/${mod}")`,
			);
		}
	});

	it("T6-3 两阶段模块图见证：导入 entry.jsx 完成核心启动，ensureBookRuntime() 后编辑器与聊天命令面齐备，且全程零窗口名", async () => {
		vi.resetModules();
		window.location.hash = "#/start";
		const runtime = await import("../lib/app-runtime.js");
		const bridge = await import("./legacy-bridge.jsx");
		await act(async () => {
			await import("../entry.jsx");
		});
		expect(mountedRoots.length).toBeGreaterThan(0);
		// Phase 1：App 单例与 #toast 路径已就绪
		const app = runtime.getApp();
		expect(app).toBeTruthy();
		for (const m of ["api", "toast", "escapeHtml", "openModal", "closeModal"])
			expect(typeof app[m], m).toBe("function");
		app.toast("装载序见证");
		expect(document.getElementById("toast").textContent).toBe("装载序见证");
		// Phase 2：按需启动写作页 5 件挂件后，编辑器 8 名与聊天 11 名命令面齐备
		await act(async () => {
			await bridge.ensureBookRuntime();
		});
		const editor = await import("../components/ChapterEditorPanel.jsx");
		const chat = await import("../components/ChatWorkspace.jsx");
		for (const n of EDITOR_METHODS)
			expect(typeof editor.chapterEditorApi()[n], `editor.${n}`).toBe(
				"function",
			);
		expect(typeof chat.chatApi()).toBe("object");
		for (const n of CHAT_API_NAMES)
			expect(typeof chat.chatApi()[n], `chat.${n}`).toBe("function");
		expect(typeof chat.bindChatEvents).toBe("function");
		// 零窗口名（两阶段装载后也不得回填）
		expect(window.BookPage).toBe(undefined);
		expect(window.MozhenChapterEditor).toBe(undefined);
		expect(window.MozhenBookChat).toBe(undefined);
	});

	it("T6-4 幂等回归：并发与重复调用 ensureBookRuntime() 时 5 件写作页挂件各最多挂载一次", async () => {
		vi.resetModules();
		const counts = {
			chatJumpBottom: 0,
			workbenchResizer: 0,
			styleHealth: 0,
			chapterEditor: 0,
			focusMode: 0,
		};
		vi.doMock("../components/ChatJumpBottom.jsx", () => ({
			mount: () => {
				counts.chatJumpBottom += 1;
			},
		}));
		vi.doMock("../components/WorkbenchResizer.jsx", () => ({
			mount: () => {
				counts.workbenchResizer += 1;
			},
		}));
		vi.doMock("../components/StyleHealthPanel.jsx", () => ({
			mountStyleHealth: () => {
				counts.styleHealth += 1;
			},
		}));
		vi.doMock("../components/ChapterEditorPanel.jsx", () => ({
			mountChapterEditor: () => {
				counts.chapterEditor += 1;
			},
		}));
		vi.doMock("../components/FocusModeOverlay.jsx", () => ({
			mountFocusMode: () => {
				counts.focusMode += 1;
			},
		}));
		try {
			const bridge = await import("./legacy-bridge.jsx");
			bridge.resetBookRuntimeForTests();
			await Promise.all([
				bridge.ensureBookRuntime(),
				bridge.ensureBookRuntime(),
				bridge.ensureBookRuntime(),
			]);
			await bridge.ensureBookRuntime();
			expect(counts).toEqual({
				chatJumpBottom: 1,
				workbenchResizer: 1,
				styleHealth: 1,
				chapterEditor: 1,
				focusMode: 1,
			});
		} finally {
			vi.doUnmock("../components/ChatJumpBottom.jsx");
			vi.doUnmock("../components/WorkbenchResizer.jsx");
			vi.doUnmock("../components/StyleHealthPanel.jsx");
			vi.doUnmock("../components/ChapterEditorPanel.jsx");
			vi.doUnmock("../components/FocusModeOverlay.jsx");
		}
	});
});
