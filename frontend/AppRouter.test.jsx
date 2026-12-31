// @vitest-environment jsdom
// 统一单根 React 路由树与守卫门测试：
// - 全部 11 条 hash 路由在单一 React 根内声明式渲染（无命令式 #page-* hidden 类切换）
// - 保留全部兜底重定向（push 语义）、WorkspaceState.beforeNavigate() 脏表单守卫与竞态令牌
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
	calls: null,
	bookRuntimeImpl: null,
}));
vi.mock("./lib/shell-events.js", () => ({
	bindShellEvents: () => {},
}));
vi.mock("./bridges/legacy-bridge.jsx", () => ({
	ensureBookRuntime: () => {
		rec.calls?.bookRuntime.push("ensure");
		if (rec.bookRuntimeImpl) return rec.bookRuntimeImpl();
		return Promise.resolve();
	},
}));
vi.mock("./pages/WorkbenchPage.jsx", () => ({
	default: ({ hash }) => {
		rec.calls.workbench.push(hash);
		return <div data-testid="view-workbench">{hash}</div>;
	},
	mountWorkbenchPage: (h) => rec.calls.workbench.push(h),
}));
vi.mock("./components/CharacterTimelinePanel.jsx", () => ({
	TimelineFullPageView: ({ bookId, characterId }) => {
		rec.calls.timeline.push([bookId, characterId]);
		return <div data-testid="view-timeline">{`${bookId}:${characterId}`}</div>;
	},
	mountTimelineFullPage: (b, c) => rec.calls.timeline.push([b, c]),
}));
vi.mock("./pages/CardsPage.jsx", () => ({
	default: ({ bookId }) => {
		rec.calls.cards.push(bookId);
		return <div data-testid="view-cards">{bookId}</div>;
	},
	mount: (b) => rec.calls.cards.push(b),
}));
vi.mock("./pages/StyleLabPage.jsx", () => ({
	default: ({ bookId }) => {
		rec.calls.stylelab.push(bookId);
		return <div data-testid="view-stylelab">{bookId}</div>;
	},
	mount: (b) => rec.calls.stylelab.push(b),
}));
vi.mock("./pages/ReadPage.jsx", () => ({
	default: ({ bookId, chapterId }) => {
		rec.calls.read.push([bookId, chapterId]);
		return <div data-testid="view-read">{`${bookId}:${chapterId ?? ""}`}</div>;
	},
	mount: (b, c) => rec.calls.read.push([b, c]),
}));
vi.mock("./pages/BookShell.jsx", () => ({
	mount: (b) => rec.calls.bookShell.push(b),
	bindShellEvents: () => {},
}));
vi.mock("./pages/ProfilePage.jsx", () => ({
	default: () => {
		rec.calls.profile += 1;
		return <div data-testid="view-profile">profile</div>;
	},
	mount: () => {
		rec.calls.profile += 1;
	},
}));
vi.mock("./pages/SettingsPage.jsx", () => ({
	default: () => {
		rec.calls.settings += 1;
		return <div data-testid="view-settings">settings</div>;
	},
	mount: () => {
		rec.calls.settings += 1;
	},
}));
vi.mock("./pages/ShelfPage.jsx", () => ({
	default: () => {
		rec.calls.shelf += 1;
		return <div data-testid="view-shelf">shelf</div>;
	},
	mount: () => {
		rec.calls.shelf += 1;
	},
}));
vi.mock("./components/AgentWorkspace.jsx", () => ({
	AgentWorkspaceView: () => {
		rec.calls.agent += 1;
		return <div data-testid="view-agent">agent</div>;
	},
	showAgentWorkspace: () => {
		rec.calls.agent += 1;
	},
}));
vi.mock("./pages/StartPage.jsx", () => ({
	StartPage: () => {
		rec.calls.start += 1;
		return <div data-testid="view-start">start</div>;
	},
	mount: () => {
		rec.calls.start += 1;
	},
	unmount: () => {},
}));

import AppRouter from "./AppRouter.jsx";
import { getWorkspaceState } from "./lib/workspace-state.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const INDEX_HTML = fs.readFileSync(
	path.join(REPO_ROOT, "frontend", "index.html"),
	"utf8",
);
const APP_PAGES_CSS = fs
	.readFileSync(
		path.join(REPO_ROOT, "frontend", "styles", "app-pages.css"),
		"utf8",
	)
	.replace(/^@import\s+[^;]+;\s*$/gm, "");
const STATIC_DOC = new JSDOM(INDEX_HTML).window.document;

const PAGE_IDS = [
	"page-shelf",
	"page-book",
	"page-workbench",
	"page-settings",
	"page-agent",
	"page-timeline",
	"page-read",
	"page-stylelab",
	"page-cards",
	"page-profile",
	"page-start",
];

function buildShellHtml() {
	const pages = PAGE_IDS.map(
		(id) => STATIC_DOC.getElementById(id).outerHTML,
	).join("");
	const modal = STATIC_DOC.getElementById("modal-mask").outerHTML;
	const toast = STATIC_DOC.getElementById("toast").outerHTML;
	return `${pages}${modal}${toast}`;
}

const byId = (id) => document.getElementById(id);
const activeRouteKind = () =>
	document.querySelector(".studio-route-view")?.getAttribute("data-route-kind");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let calls;
let ws;
let roots;

function installBridgeMocks() {
	calls = {
		workbench: [],
		timeline: [],
		cards: [],
		stylelab: [],
		read: [],
		profile: 0,
		agent: 0,
		shelf: 0,
		settings: 0,
		start: 0,
		bookShell: [],
		bookRuntime: [],
		noteDeparture: [],
		beforeNavigate: [],
	};
	rec.calls = calls;
	rec.bookRuntimeImpl = null;
}

function installWorkspaceState() {
	const singleton = getWorkspaceState();
	singleton.clearGuards();
	ws = {
		nextResult: true,
		deferred: null,
		beforeNavigate: vi
			.spyOn(singleton, "beforeNavigate")
			.mockImplementation((arg) => {
				calls.beforeNavigate.push(arg);
				if (ws.deferred) return ws.deferred;
				return Promise.resolve(ws.nextResult);
			}),
		noteDeparture: vi
			.spyOn(singleton, "noteDeparture")
			.mockImplementation((from, to) => {
				calls.noteDeparture.push([from, to]);
			}),
	};
}

async function mountRouter(hash) {
	window.location.hash = hash;
	await sleep(5);
	const container = document.createElement("div");
	container.id = "test-router-root";
	document.body.appendChild(container);
	const root = createRoot(container);
	roots.push(root);
	await act(async () => {
		root.render(<AppRouter />);
	});
	await sleep(60);
	return container;
}

async function waitFor(cond, timeout = 1500) {
	const t0 = Date.now();
	for (;;) {
		if (cond()) return true;
		if (Date.now() - t0 > timeout) return false;
		await act(async () => {
			await sleep(10);
		});
	}
}

async function navigate(hash) {
	await act(async () => {
		window.location.hash = hash;
		await sleep(200);
	});
}

beforeEach(() => {
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	document.body.innerHTML = buildShellHtml();
	delete document.body.dataset.activeRoute;
	window.location.hash = "#/";
	installBridgeMocks();
	installWorkspaceState();
	vi.spyOn(console, "error").mockImplementation(() => {});
	roots = [];
});

afterEach(async () => {
	for (const root of roots) {
		await act(async () => {
			root.unmount();
		});
	}
	vi.restoreAllMocks();
});

describe("AppRouter A 组：单根 React 路由树 / 11 条路由 / 重定向", () => {
	it("R2-1 初始 '#/'：在单一 React 根内渲染 ShelfPage，不再命令式切换 #page-* 的 hidden 类；不调守卫", async () => {
		const hiddenOps = [];
		for (const id of PAGE_IDS) {
			const cl = byId(id).classList;
			const origAdd = cl.add.bind(cl);
			const origRemove = cl.remove.bind(cl);
			cl.add = (...cls) => {
				if (cls.includes("hidden")) hiddenOps.push(`${id}:hide`);
				return origAdd(...cls);
			};
			cl.remove = (...cls) => {
				if (cls.includes("hidden")) hiddenOps.push(`${id}:show`);
				return origRemove(...cls);
			};
		}
		const container = await mountRouter("#/");
		expect(activeRouteKind()).toBe("shelf");
		expect(document.body.dataset.activeRoute).toBe("shelf");
		expect(
			container.querySelector('[data-testid="view-shelf"]'),
		).not.toBeNull();
		expect(hiddenOps).toEqual([]);
		expect(calls.shelf).toBe(1);
		expect(calls.beforeNavigate.length).toBe(0);
	});

	it("R2-2 全部 11 条路由在单一 React 根内切换并传入正确参数", async () => {
		const container = await mountRouter("#/book/7/workbench/outline");
		expect(calls.workbench).toEqual(["#/book/7/workbench/outline"]);
		expect(activeRouteKind()).toBe("workbench");
		expect(
			container.querySelector('[data-testid="view-workbench"]')?.textContent,
		).toBe("#/book/7/workbench/outline");

		await navigate("#/book/7/characters/5/timeline");
		expect(calls.timeline.at(-1)).toEqual(["7", "5"]);
		expect(activeRouteKind()).toBe("timeline");
		expect(
			container.querySelector('[data-testid="view-timeline"]')?.textContent,
		).toBe("7:5");

		await navigate("#/book/7/cards");
		expect(calls.cards.at(-1)).toBe("7");
		expect(activeRouteKind()).toBe("cards");

		await navigate("#/book/7/stylelab");
		expect(calls.stylelab.at(-1)).toBe("7");
		expect(activeRouteKind()).toBe("stylelab");

		await navigate("#/book/7/read/12");
		expect(calls.read.at(-1)).toEqual(["7", 12]);
		expect(activeRouteKind()).toBe("read");

		await navigate("#/book/7/read");
		expect(calls.read.at(-1)).toEqual(["7", null]);

		await navigate("#/profile");
		expect(calls.profile).toBe(1);
		expect(activeRouteKind()).toBe("profile");

		await navigate("#/agent");
		expect(calls.agent).toBe(1);
		expect(activeRouteKind()).toBe("agent");

		await navigate("#/settings");
		expect(calls.settings).toBe(1);
		expect(activeRouteKind()).toBe("settings");

		await navigate("#/start");
		expect(calls.start).toBe(1);
		expect(activeRouteKind()).toBe("start");
		expect(
			container.querySelector('[data-testid="view-start"]'),
		).not.toBeNull();

		await navigate("#/book/7");
		expect(calls.bookShell.at(-1)).toBe("7");
		expect(activeRouteKind()).toBe("book");
		expect(document.body.dataset.activeRoute).toBe("book");
		expect(byId("page-book").classList.contains("hidden")).toBe(false);
	});

	it("R2-3 同 hash 重复事件不重复渲染/不重复调守卫", async () => {
		await mountRouter("#/book/7");
		expect(calls.bookShell).toEqual(["7"]);
		expect(activeRouteKind()).toBe("book");
		await act(async () => {
			window.dispatchEvent(new window.HashChangeEvent("hashchange"));
			await sleep(30);
		});
		expect(calls.bookShell).toEqual(["7"]);
		expect(calls.beforeNavigate.length).toBe(0);
	});

	it("R2-4 兜底重定向 push 语义：'#/unknown' → '#/' 且 history 长度 +2", async () => {
		await mountRouter("#/");
		const len0 = window.history.length;
		await navigate("#/unknown");
		expect(
			await waitFor(
				() => window.location.hash === "#/" && activeRouteKind() === "shelf",
			),
		).toBe(true);
		expect(window.location.hash).toBe("#/");
		expect(activeRouteKind()).toBe("shelf");
		expect(window.history.length).toBe(len0 + 2);
	});

	it("R2-5 '#foo'（无前导斜杠）→ 重定向 '#/'；'#/book' 边界 → 重定向", async () => {
		await mountRouter("#foo");
		expect(
			await waitFor(
				() => window.location.hash === "#/" && activeRouteKind() === "shelf",
			),
		).toBe(true);
		expect(window.location.hash).toBe("#/");
		await navigate("#/book");
		expect(
			await waitFor(
				() => window.location.hash === "#/" && activeRouteKind() === "shelf",
			),
		).toBe(true);
	});

	it("R2-6 book 本体前缀形态 '#/book/7/x' 与 readxyz：仍渲染对应视图", async () => {
		await mountRouter("#/book/7/x");
		expect(calls.bookShell.at(-1)).toBe("7");
		await navigate("#/book/7/readxyz");
		expect(calls.read.at(-1)).toEqual(["7", null]);
		expect(activeRouteKind()).toBe("read");
	});

	it("R2-7 切页时旧视图在单根内卸载、新视图挂载", async () => {
		const container = await mountRouter("#/start");
		expect(
			container.querySelector('[data-testid="view-start"]'),
		).not.toBeNull();
		await navigate("#/settings");
		expect(container.querySelector('[data-testid="view-start"]')).toBeNull();
		expect(
			container.querySelector('[data-testid="view-settings"]'),
		).not.toBeNull();
		expect(document.body.dataset.activeRoute).toBe("settings");
	});

	it("R2-8 写作页显隐回归：从书架打开、刷新直达、返回书架隐藏及再次进入", async () => {
		const style = document.createElement("style");
		style.textContent = APP_PAGES_CSS;
		document.head.appendChild(style);
		try {
			// 未挂载路由前，#page-book 不带 .hidden，由 app-pages.css 默认隐藏
			expect(byId("page-book").classList.contains("hidden")).toBe(false);
			expect(window.getComputedStyle(byId("page-book")).display).toBe("none");

			// 1. 从书架打开作品
			const container = await mountRouter("#/");
			// 此测试直接挂载 AppRouter，补上 App.jsx 外层的布局类。
			container.classList.add("app-shell");
			expect(document.body.dataset.activeRoute).toBe("shelf");
			expect(window.getComputedStyle(byId("page-book")).display).toBe("none");

			await navigate("#/book/7");
			expect(calls.bookShell.at(-1)).toBe("7");
			expect(activeRouteKind()).toBe("book");
			expect(window.getComputedStyle(container).minHeight).toMatch(/^0(px)?$/);
			expect(document.body.dataset.activeRoute).toBe("book");
			expect(byId("page-book").classList.contains("hidden")).toBe(false);
			expect(window.getComputedStyle(byId("page-book")).display).toBe("flex");

			// 2. 返回书架后写作页被 CSS 规则隐藏，再进入作品恢复可见
			await navigate("#/");
			expect(window.getComputedStyle(container).minHeight).toBe("100vh");
			expect(activeRouteKind()).toBe("shelf");
			expect(document.body.dataset.activeRoute).toBe("shelf");
			expect(
				container.querySelector('[data-testid="view-shelf"]'),
			).not.toBeNull();
			expect(byId("page-book").classList.contains("hidden")).toBe(false);
			expect(window.getComputedStyle(byId("page-book")).display).toBe("none");

			await navigate("#/book/7");
			expect(calls.bookShell.filter((id) => id === "7").length).toBe(2);
			expect(activeRouteKind()).toBe("book");
			expect(document.body.dataset.activeRoute).toBe("book");
			expect(byId("page-book").classList.contains("hidden")).toBe(false);
			expect(window.getComputedStyle(byId("page-book")).display).toBe("flex");
		} finally {
			style.remove();
		}
	});

	it("R2-9 刷新直达 '#/book/:id'：直接进入 book 路由且 #page-book 可见", async () => {
		const style = document.createElement("style");
		style.textContent = APP_PAGES_CSS;
		document.head.appendChild(style);
		try {
			await mountRouter("#/book/9");
			expect(calls.bookShell).toEqual(["9"]);
			expect(activeRouteKind()).toBe("book");
			expect(document.body.dataset.activeRoute).toBe("book");
			expect(byId("page-book").classList.contains("hidden")).toBe(false);
			expect(window.getComputedStyle(byId("page-book")).display).toBe("flex");
		} finally {
			style.remove();
		}
	});
});

describe("AppRouter B 组：守卫门（WorkspaceState.beforeNavigate）", () => {
	it("R3-1 守卫放行：beforeNavigate({from,to,retry,discard}) → noteDeparture＋提交＋渲染", async () => {
		await mountRouter("#/");
		ws.nextResult = true;
		await navigate("#/book/8");
		expect(calls.beforeNavigate.length).toBe(1);
		const arg = calls.beforeNavigate[0];
		expect(arg.from).toBe("#/");
		expect(arg.to).toBe("#/book/8");
		expect(typeof arg.retry).toBe("function");
		expect(typeof arg.discard).toBe("function");
		expect(calls.noteDeparture.at(-1)).toEqual(["#/", "#/book/8"]);
		expect(calls.bookShell.at(-1)).toBe("8");
		expect(activeRouteKind()).toBe("book");
	});

	it("R3-2 守卫拒绝：location.hash 回退 from，目标路由从不渲染", async () => {
		await mountRouter("#/book/7");
		await act(async () => {
			window.dispatchEvent(new window.HashChangeEvent("hashchange"));
		});
		ws.nextResult = false;
		await navigate("#/book/8");
		expect(calls.bookShell).toEqual(["7"]);
		expect(window.location.hash).toBe("#/book/7");
		expect(activeRouteKind()).toBe("book");
		expect(calls.noteDeparture.length).toBe(0);
	});

	it("R3-3 from===to 短路：不跑守卫", async () => {
		await mountRouter("#/book/7");
		await act(async () => {
			window.dispatchEvent(new window.HashChangeEvent("hashchange"));
			await sleep(20);
		});
		expect(calls.beforeNavigate.length).toBe(0);
	});

	it("R3-4 单例直取：守卫恒经 getWorkspaceState() 咨询", async () => {
		await mountRouter("#/");
		await navigate("#/book/9");
		expect(calls.beforeNavigate.length).toBe(1);
		expect(calls.bookShell.at(-1)).toBe("9");
		expect(activeRouteKind()).toBe("book");
	});

	it("R3-5 异步竞态令牌：守卫 pending 期间 hash 再变，迟到放行不得回切旧目标", async () => {
		await mountRouter("#/");
		let release;
		let first = true;
		ws.deferred = null;
		ws.beforeNavigate.mockImplementation((arg) => {
			calls.beforeNavigate.push(arg);
			if (first) {
				first = false;
				return new Promise((resolve) => {
					release = resolve;
				});
			}
			return Promise.resolve(true);
		});
		await act(async () => {
			window.location.hash = "#/book/8";
		});
		await waitFor(() => calls.beforeNavigate.length === 1);
		await navigate("#/book/9");
		expect(calls.bookShell).toEqual(["9"]);
		await act(async () => {
			release(true);
			await sleep(50);
		});
		expect(calls.bookShell).toEqual(["9"]);
		expect(window.location.hash).toBe("#/book/9");
	});

	it("R3-6 守卫失败回退后再次导航可正常放行（回退动作不循环）", async () => {
		await mountRouter("#/");
		ws.nextResult = false;
		await navigate("#/book/8");
		expect(window.location.hash).toBe("#/");
		ws.nextResult = true;
		await navigate("#/settings");
		expect(calls.settings).toBe(1);
		expect(activeRouteKind()).toBe("settings");
	});

	it("R3-7 守卫 pending 中 hash 回退到 from：迟到放行不得提交旧目标", async () => {
		await mountRouter("#/book/7");
		expect(calls.bookShell).toEqual(["7"]);
		let release;
		ws.beforeNavigate.mockImplementation((arg) => {
			calls.beforeNavigate.push(arg);
			return new Promise((resolve) => {
				release = resolve;
			});
		});
		await act(async () => {
			window.location.hash = "#/settings";
		});
		expect(await waitFor(() => calls.beforeNavigate.length === 1)).toBe(true);
		await act(async () => {
			window.location.hash = "#/book/7";
			window.dispatchEvent(new window.HashChangeEvent("hashchange"));
			await sleep(30);
		});
		await act(async () => {
			release(true);
			await sleep(80);
		});
		expect(window.location.hash).toBe("#/book/7");
		expect(activeRouteKind()).toBe("book");
		expect(calls.settings).toBe(0);
		expect(calls.bookShell).toEqual(["7"]);
		expect(calls.noteDeparture).toEqual([]);
	});

	it("R3-8 快速切页丢弃迟到的动态路由装载，且进入写作页时 ensureBookRuntime 先于 BookShell.mount", async () => {
		const order = [];
		let releaseFirstBook;
		rec.bookRuntimeImpl = () =>
			new Promise((resolve) => {
				order.push("ensureBookRuntime:start");
				releaseFirstBook = () => {
					order.push("ensureBookRuntime:resolved");
					resolve();
				};
			});
		await mountRouter("#/book/8");
		expect(calls.bookRuntime).toHaveLength(1);
		expect(calls.bookShell).toEqual([]);

		await navigate("#/settings");
		expect(calls.settings).toBe(1);
		expect(activeRouteKind()).toBe("settings");

		await act(async () => {
			releaseFirstBook();
			await sleep(50);
		});
		expect(calls.bookShell).toEqual([]);
		expect(activeRouteKind()).toBe("settings");

		rec.bookRuntimeImpl = async () => {
			order.push("ensureBookRuntime:9");
		};
		await navigate("#/book/9");
		expect(calls.bookShell).toEqual(["9"]);
		expect(order.at(-1)).toBe("ensureBookRuntime:9");
		expect(activeRouteKind()).toBe("book");
	});
});
