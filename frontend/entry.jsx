import "./styles/app.css";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { initFrontendRuntime } from "./bridges/legacy-bridge.jsx";
import { initAppearance } from "./lib/appearance.js";

// 外观偏好须在任何挂件渲染前写上 <html> 的 data-*，避免首帧闪回默认主色
initAppearance();

// 两阶段启动契约（boot-order.test.jsx T6-2 静态见证）：
// Phase 1（同步）：initFrontendRuntime() 取得运行时单例 ＋ runStatus.observeApi() → createRoot；
// Phase 2（按需）：进入 #/book/:id 时由 AppRouter 调用 ensureBookRuntime() 动态装载并挂载 5 件写作页自挂载件。
initFrontendRuntime();

// D6 挂载点逻辑：优先 #app-root（宿主页面自带则复用）；无则动态建 div append 到 body。
// P6-3（HTML 源迁入 Vite entry）：新壳 frontend/index.html 无静态 #app-root ⇒ 生产与 dev
// 统一走动态创建这一条路径；旧「5173/app/ 开发壳（内置 #app-root）」形态随 dev 壳退役消失。
function resolveMountPoint() {
	const existing = document.getElementById("app-root");
	if (existing) return existing;
	const created = document.createElement("div");
	created.id = "app-root";
	document.body.appendChild(created);
	return created;
}

// 打开项目（地址不带 hash）默认落到开始界面；#/ 仍是书架，已有链接与书签不受影响。
// replaceState 不产生历史记录，从开始界面按后退会直接离开本站而不是回到空 hash。
if (!window.location.hash) {
	window.history.replaceState(null, "", "#/start");
}

createRoot(resolveMountPoint()).render(<App />);
