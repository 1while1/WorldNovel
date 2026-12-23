// @vitest-environment jsdom
// T2（P6-2 Plan §4-T2）统一单根 React 路由视图树（零窗口名）：`window.*` 全部删除后
// 10 条 hash 仍逐条命中对应页面组件、实参逐字；WorkspaceState 守卫经 `getWorkspaceState()` 单例（非 window）。
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	WorkbenchPage: vi.fn(({ initialHash }) => (
		<div data-mock="workbench" data-hash={initialHash} />
	)),
	TimelineFullPageView: vi.fn(({ bookId, charId }) => (
		<div data-mock="timeline" data-book={bookId} data-char={charId} />
	)),
	CardsPage: vi.fn(({ bookId }) => (
		<div data-mock="cards" data-book={bookId} />
	)),
	StyleLabPage: vi.fn(({ bookId }) => (
		<div data-mock="stylelab" data-book={bookId} />
	)),
	ReadPage: vi.fn(({ bookId, chapterId }) => (
		<div data-mock="read" data-book={bookId} data-chapter={chapterId} />
	)),
	mountBookShell: vi.fn(),
	ProfilePage: vi.fn(() => <div data-mock="profile" />),
	SettingsPage: vi.fn(() => <div data-mock="settings" />),
	ShelfPage: vi.fn(() => <div data-mock="shelf" />),
	AgentWorkspaceView: vi.fn(() => <div data-mock="agent" />),
	bindShellEvents: vi.fn(),
	ensureBookRuntime: vi.fn(() => Promise.resolve()),
	renderWritingStatus: vi.fn(),
	withWritingStatusRefresh: vi.fn((fn) => fn),
}));

vi.mock("../lib/shell-events.js", () => ({
	bindShellEvents: mocks.bindShellEvents,
}));
vi.mock("../bridges/legacy-bridge.jsx", () => ({
	ensureBookRuntime: mocks.ensureBookRuntime,
}));

vi.mock("../pages/WorkbenchPage.jsx", () => ({
	default: mocks.WorkbenchPage,
	WorkbenchPage: mocks.WorkbenchPage,
}));
vi.mock("../components/CharacterTimelinePanel.jsx", () => ({
	TimelineFullPageView: mocks.TimelineFullPageView,
}));
vi.mock("../pages/CardsPage.jsx", () => ({ default: mocks.CardsPage }));
vi.mock("../pages/StyleLabPage.jsx", () => ({ default: mocks.StyleLabPage }));
vi.mock("../pages/ReadPage.jsx", () => ({ default: mocks.ReadPage }));
vi.mock("../pages/BookShell.jsx", () => ({
	mount: mocks.mountBookShell,
	bindShellEvents: mocks.bindShellEvents,
	renderWritingStatus: mocks.renderWritingStatus,
	withWritingStatusRefresh: mocks.withWritingStatusRefresh,
}));
vi.mock("../pages/ProfilePage.jsx", () => ({ default: mocks.ProfilePage }));
vi.mock("../pages/SettingsPage.jsx", () => ({ default: mocks.SettingsPage }));
vi.mock("../pages/ShelfPage.jsx", () => ({ default: mocks.ShelfPage }));
vi.mock("../components/AgentWorkspace.jsx", () => ({
	AgentWorkspaceView: mocks.AgentWorkspaceView,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

import AppRouter from "../AppRouter.jsx";
import { getWorkspaceState } from "../lib/workspace-state.js";

const PAGE_IDS = [
	"shelf",
	"book",
	"workbench",
	"settings",
	"agent",
	"timeline",
	"read",
	"stylelab",
	"cards",
	"profile",
];

// Plan §2.1-B 全量名单（与 zero-global.test.js 同源口径）
const NAMES = [
	"App",
	"BookPage",
	"WorkspaceState",
	"RunStatus",
	"ChatEventHub",
	"StyleHealth",
	"RewriteCurvePanel",
	"FocusMode",
	"ChapterConflict",
	"MozhenDiffView",
	"MozhenBookShell",
	"WorkbenchShell",
	"AgentPage",
	"MozhenSidebarConfig",
	"MozhenStateBook",
	"MozhenBookOutline",
	"MozhenPager",
	"MozhenCards",
	"MozhenStyleLab",
	"MozhenReadPage",
	"MozhenProfile",
	"MozhenSettings",
	"MozhenShelf",
	"MozhenCharacterTimeline",
	"MozhenCharacterAdvisor",
	"MozhenCharacterRelations",
	"MozhenApp",
	"MozhenChapterEditor",
	"MozhenBookChat",
];

let container;
let root;

function installShell() {
	document.body.innerHTML = PAGE_IDS.map(
		(p) => `<div id="page-${p}" class="page hidden"></div>`,
	).join("");
	delete document.body.dataset.activeRoute;
}

async function renderAt(hash) {
	window.location.hash = hash;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(<AppRouter />);
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

function unmount() {
	if (root) {
		act(() => root.unmount());
		root = null;
	}
	if (container?.parentNode) container.parentNode.removeChild(container);
	container = null;
}

beforeEach(() => {
	installShell();
	delete window.__MOZHEN_BOOK_SHELL_INSTALLED__;
	for (const n of NAMES) delete window[n];
	for (const fn of Object.values(mocks)) fn.mockClear();
});

afterEach(() => {
	unmount();
	vi.restoreAllMocks();
});

describe("T2 路由委托改模块直取（零窗口名）", () => {
	it("T2-0 前置：名单 29 个全局名已全部删除，删除后仍成立（无窗口名依赖）", () => {
		for (const n of NAMES) expect(window[n], n).toBe(undefined);
	});

	it("T2-1 10 条 hash 逐条命中对应页面组件、实参逐字、声明式路由状态正确", async () => {
		const cases = [
			[
				"#/book/7/workbench/outline",
				mocks.WorkbenchPage,
				{ hash: "#/book/7/workbench/outline" },
				"workbench",
			],
			[
				"#/book/7/characters/5/timeline",
				mocks.TimelineFullPageView,
				{ bookId: "7", characterId: "5" },
				"timeline",
			],
			["#/book/7/cards", mocks.CardsPage, { bookId: "7" }, "cards"],
			["#/book/7/stylelab", mocks.StyleLabPage, { bookId: "7" }, "stylelab"],
			[
				"#/book/7/read/9",
				mocks.ReadPage,
				{ bookId: "7", chapterId: 9 },
				"read",
			],
			["#/book/7", mocks.mountBookShell, "book-shell", "book"],
			["#/profile", mocks.ProfilePage, {}, "profile"],
			["#/settings", mocks.SettingsPage, {}, "settings"],
			["#/agent", mocks.AgentWorkspaceView, {}, "agent"],
			["#/", mocks.ShelfPage, {}, "shelf"],
		];
		for (const [hash, fn, expectedProps, pageId] of cases) {
			for (const f of Object.values(mocks)) f.mockClear();
			await renderAt(hash);
			expect(fn.mock.calls.length, `${hash} → 路由命中`).toBeGreaterThanOrEqual(
				1,
			);
			if (expectedProps === "book-shell") {
				expect(fn).toHaveBeenCalledWith("7");
			} else {
				expect(fn.mock.calls[0][0], `${hash} props`).toMatchObject(
					expectedProps,
				);
			}
			expect(document.body.dataset.activeRoute, `${hash} activeRoute`).toBe(
				pageId,
			);
			unmount();
		}
	});

	it("T2-2 导航守卫经 getWorkspaceState() 单例：beforeNavigate/noteDeparture 被调（非 window）", async () => {
		const ws = getWorkspaceState();
		ws.clearGuards();
		const before = vi.spyOn(ws, "beforeNavigate").mockResolvedValue(true);
		const note = vi.spyOn(ws, "noteDeparture");
		await renderAt("#/");
		for (const f of Object.values(mocks)) f.mockClear();
		await act(async () => {
			window.location.hash = "#/book/7/cards";
			window.dispatchEvent(new window.Event("hashchange"));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(before).toHaveBeenCalledTimes(1);
		expect(before.mock.calls[0][0]).toMatchObject({
			from: "#/",
			to: "#/book/7/cards",
		});
		expect(note).toHaveBeenCalledWith("#/", "#/book/7/cards");
		expect(mocks.CardsPage).toHaveBeenCalled();
		expect(mocks.CardsPage.mock.calls[0][0]).toMatchObject({ bookId: "7" });
		expect(document.body.dataset.activeRoute).toBe("cards");
	});

	it("T2-3 守卫拦截时路由不切换、hash 回退（等值 legacy 语义）", async () => {
		const ws = getWorkspaceState();
		ws.clearGuards();
		vi.spyOn(ws, "beforeNavigate").mockResolvedValue(false);
		await renderAt("#/");
		for (const f of Object.values(mocks)) f.mockClear();
		await act(async () => {
			window.location.hash = "#/book/7/cards";
			window.dispatchEvent(new window.Event("hashchange"));
			await Promise.resolve();
		});
		expect(mocks.CardsPage).not.toHaveBeenCalled();
		expect(window.location.hash).toBe("#/");
	});

	it("T2-4 挂载时 bindShellEvents 直取（加载期副作用承接，等值 book.js:168）", async () => {
		await renderAt("#/");
		expect(mocks.bindShellEvents).toHaveBeenCalled();
	});
});
