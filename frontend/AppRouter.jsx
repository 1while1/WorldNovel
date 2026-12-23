// 统一单根 React 路由树（移除命令式 #page-* 显隐切换与多 createRoot 挂载）：
// - 保留 resolve-route.js 全部 11 条 hash 路由与兜底重定向（push 语义）
// - 保留 WorkspaceState.beforeNavigate() 脏表单守卫、noteDeparture 与竞态令牌（tokenRef + applySeq）
// - 全部 11 条路由在同一个 React 根内按路由动态 import() 并声明式渲染，切离 #/start 自动卸载释放 WebGL
import { useEffect, useMemo, useRef, useState } from "react";
import { HashRouter, Route, Routes } from "react-router";
import { ensureBookRuntime } from "./bridges/legacy-bridge.jsx";
import { resolveRoute } from "./lib/resolve-route.js";
import { bindShellEvents } from "./lib/shell-events.js";
import { getWorkspaceState } from "./lib/workspace-state.js";

function currentHash() {
	return window.location.hash || "#/";
}

// 单调递增路由应用令牌：异步 chunk 迟到返回时若用户已切走（或路由卸载），丢弃旧装载。
let applySeq = 0;

async function loadRouteElement(route, seq) {
	switch (route.kind) {
		case "workbench": {
			const mod = await import("./pages/WorkbenchPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key={route.rawHash} hash={route.rawHash} />;
			}
			mod.mountWorkbenchPage?.(route.rawHash);
			return null;
		}
		case "timeline": {
			const mod = await import("./components/CharacterTimelinePanel.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.TimelineFullPageView;
			if (typeof Comp === "function") {
				return (
					<Comp
						key={`${route.bookId}:${route.characterId}`}
						bookId={route.bookId}
						characterId={route.characterId}
					/>
				);
			}
			mod.mountTimelineFullPage?.(route.bookId, route.characterId);
			return null;
		}
		case "cards": {
			const mod = await import("./pages/CardsPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key={route.bookId} bookId={route.bookId} />;
			}
			mod.mount?.(route.bookId);
			return null;
		}
		case "stylelab": {
			const mod = await import("./pages/StyleLabPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key={route.bookId} bookId={route.bookId} />;
			}
			mod.mount?.(route.bookId);
			return null;
		}
		case "read": {
			const mod = await import("./pages/ReadPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return (
					<Comp
						key={`${route.bookId}:${route.chapterId ?? ""}`}
						bookId={route.bookId}
						chapterId={route.chapterId}
					/>
				);
			}
			mod.mount?.(route.bookId, route.chapterId);
			return null;
		}
		case "book": {
			const [, mod] = await Promise.all([
				ensureBookRuntime(),
				import("./pages/BookShell.jsx"),
			]);
			if (seq !== applySeq) return null;
			mod.mount?.(route.bookId);
			return null;
		}
		case "profile": {
			const mod = await import("./pages/ProfilePage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key="profile" />;
			}
			mod.mount?.();
			return null;
		}
		case "settings": {
			const mod = await import("./pages/SettingsPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key="settings" />;
			}
			mod.mount?.();
			return null;
		}
		case "agent": {
			const mod = await import("./components/AgentWorkspace.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.AgentWorkspaceView;
			if (typeof Comp === "function") {
				return <Comp key="agent" />;
			}
			const { showAgentWorkspace } = await import(
				"./components/AgentWorkspace.jsx"
			);
			if (seq !== applySeq) return null;
			showAgentWorkspace?.();
			return null;
		}
		case "shelf": {
			const mod = await import("./pages/ShelfPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.default;
			if (typeof Comp === "function") {
				return <Comp key="shelf" />;
			}
			mod.mount?.();
			return null;
		}
		case "start": {
			const mod = await import("./pages/StartPage.jsx");
			if (seq !== applySeq) return null;
			const Comp = mod.StartPage || mod.default;
			if (typeof Comp === "function") {
				return <Comp key="start" />;
			}
			mod.mount?.();
			return null;
		}
		default:
			return null;
	}
}

// committed hash → 受控 location 对象
function hashToLocation(hash) {
	const h = hash || "#/";
	const body = h.startsWith("#") ? h.slice(1) : h;
	const qIdx = body.indexOf("?");
	const pathPart = qIdx === -1 ? body : body.slice(0, qIdx);
	const search = qIdx === -1 ? "" : body.slice(qIdx);
	let pathname = pathPart === "" ? "/" : pathPart;
	if (!pathname.startsWith("/")) pathname = `/${pathname}`;
	return { pathname, search, hash: "", state: null, key: "studio-committed" };
}

function guardNavigation(to, from) {
	return getWorkspaceState().beforeNavigate({
		from,
		to,
		retry: () => {
			window.location.hash = to;
		},
		discard: () => {
			window.location.hash = to;
		},
	});
}

function StudioRouteView({ rawHash: h }) {
	const route = useMemo(() => resolveRoute(h), [h]);
	const [view, setView] = useState({ hash: null, element: null });

	useEffect(() => {
		const seq = ++applySeq;
		if (route.redirect) {
			delete document.body.dataset.activeRoute;
			setView({ hash: h, element: null });
			window.location.hash = route.redirect;
			return () => {
				if (applySeq === seq) applySeq += 1;
			};
		}
		document.body.dataset.activeRoute = route.kind;
		let alive = true;
		loadRouteElement(route, seq)
			.then((element) => {
				if (!alive || seq !== applySeq) return;
				setView({ hash: h, element });
			})
			.catch((err) => {
				if (!alive || seq !== applySeq) return;
				console.error("[AppRouter] 路由装载失败", route.kind, err);
			});
		return () => {
			alive = false;
			if (applySeq === seq) applySeq += 1;
		};
	}, [h, route]);

	useEffect(
		() => () => {
			delete document.body.dataset.activeRoute;
		},
		[],
	);

	if (route.redirect) return null;

	return (
		<div
			className="studio-route-view page"
			data-route-kind={route.kind}
			data-page-id={route.pageId || ""}
		>
			{view.hash === h ? view.element : null}
		</div>
	);
}

export default function AppRouter() {
	const [committed, setCommitted] = useState(currentHash);
	const committedRef = useRef(committed);
	const tokenRef = useRef(0);
	const pendingRef = useRef(null);

	useEffect(() => {
		const onChange = () => {
			const to = currentHash();
			const from = committedRef.current;
			if (from === to) {
				pendingRef.current = null;
				tokenRef.current += 1;
				return;
			}
			if (pendingRef.current === to) return;
			pendingRef.current = to;
			const token = tokenRef.current + 1;
			tokenRef.current = token;
			guardNavigation(to, from).then((canLeave) => {
				if (token !== tokenRef.current) return;
				pendingRef.current = null;
				if (canLeave) {
					getWorkspaceState().noteDeparture(from, to);
					committedRef.current = to;
					setCommitted(to);
					return;
				}
				window.location.hash = from;
			});
		};
		window.addEventListener("hashchange", onChange);
		window.addEventListener("popstate", onChange);
		bindShellEvents();
		return () => {
			window.removeEventListener("hashchange", onChange);
			window.removeEventListener("popstate", onChange);
		};
	}, []);

	const location = useMemo(() => hashToLocation(committed), [committed]);

	return (
		<HashRouter>
			<Routes location={location}>
				<Route path="/" element={<StudioRouteView rawHash={committed} />} />
				<Route
					path="/profile"
					element={<StudioRouteView rawHash={committed} />}
				/>
				<Route
					path="/settings"
					element={<StudioRouteView rawHash={committed} />}
				/>
				<Route
					path="/agent"
					element={<StudioRouteView rawHash={committed} />}
				/>
				<Route
					path="/start"
					element={<StudioRouteView rawHash={committed} />}
				/>
				<Route
					path="/book/*"
					element={<StudioRouteView rawHash={committed} />}
				/>
				<Route path="*" element={<StudioRouteView rawHash={committed} />} />
			</Routes>
		</HashRouter>
	);
}
