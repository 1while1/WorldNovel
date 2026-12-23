// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import { createStreamStore } from "../lib/chat-event-hub.js";
import DirectorSimulationPanel from "./DirectorSimulationPanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let store;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	store = createStreamStore();
	setAppForTests({
		api: vi.fn(async (method, path) => {
			if (method === "GET" && path.includes("/characters")) {
				return {
					characters: [
						{ id: 1, name: "沈砚", role: "主角" },
						{ id: 2, name: "林岚", role: "搭档" },
					],
				};
			}
			return {};
		}),
	});
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
});

async function flush() {
	for (let i = 0; i < 6; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function setInputValue(el, val) {
	const desc = Object.getOwnPropertyDescriptor(
		window.HTMLInputElement.prototype,
		"value",
	);
	desc.set.call(el, val);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("DirectorSimulationPanel（导演模拟沙盒）", () => {
	it("支持并发多角色流订阅、暂停、导演指令/信念注入与恢复", async () => {
		await act(async () => {
			root.render(
				<DirectorSimulationPanel
					bookId="7"
					characters={[
						{ id: 1, name: "沈砚", role: "主角" },
						{ id: 2, name: "林岚", role: "搭档" },
					]}
					store={store}
					tickIntervalMs={5000}
				/>,
			);
		});
		await flush();

		const lanes = host.querySelectorAll(".director-actor-lane");
		expect(lanes.length).toBe(2);
		expect(lanes[0].textContent).toContain("沈砚");
		expect(lanes[1].textContent).toContain("林岚");

		// 启动一轮模拟 tick（同步写入首帧多角色并发通道）
		await act(async () => {
			host.querySelector("[data-sim-start]").click();
		});
		await flush();
		expect(host.querySelector(".director-status-pill").textContent).toContain(
			"模拟进行中",
		);
		expect(lanes[0].textContent).toContain("【沈砚】");
		expect(lanes[1].textContent).toContain("【林岚】");

		// 暂停
		await act(async () => {
			host.querySelector("[data-sim-pause]").click();
		});
		expect(host.querySelector(".director-status-pill").textContent).toContain(
			"已暂停",
		);

		// 注入导演指令与角色信念
		await act(async () => {
			setInputValue(
				host.querySelector("[data-director-cue-input]"),
				"雨夜钟声响起",
			);
		});
		await act(async () => {
			host
				.querySelector(".director-cue-form")
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		await act(async () => {
			setInputValue(
				host.querySelector("[data-belief-input]"),
				"怀疑城门已被封锁",
			);
		});
		await act(async () => {
			host
				.querySelector(".director-belief-form")
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		await flush();
		expect(host.textContent).toContain("雨夜钟声响起");
		expect(host.textContent).toContain("怀疑城门已被封锁");

		// 恢复
		await act(async () => {
			host.querySelector("[data-sim-resume]").click();
		});
		expect(host.querySelector(".director-status-pill").textContent).toContain(
			"模拟进行中",
		);

		// 停止清理定时器
		await act(async () => {
			host.querySelector("[data-sim-stop]").click();
		});
	});
});
