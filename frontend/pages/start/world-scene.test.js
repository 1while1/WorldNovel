// @vitest-environment jsdom
// 验证开始界面三维场景中浮空岛按钮的可访问名称：
// 不设置与可见文案不一致的 aria-label，由 .start-island-name 与 .start-island-meta
// 之间以单个空格分隔后自然计算可访问名称（WCAG 2.2 SC 2.5.3 Label in Name），
// 同时保持装饰性细节标签为 <span aria-hidden="true"> 及既有交互行为。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("three", async () => {
	const actual = await vi.importActual("three");
	class MockWebGLRenderer {
		constructor() {
			this.domElement = document.createElement("canvas");
			this.shadowMap = { enabled: false, type: 0 };
			this.outputColorSpace = "";
			this.toneMapping = 0;
			this.toneMappingExposure = 1;
		}
		getContext() {
			return {
				RENDERER: 0,
				getExtension: () => null,
				getParameter: () => "SwiftShader",
			};
		}
		setPixelRatio() {}
		setSize() {}
		dispose() {}
	}
	return {
		...actual,
		WebGLRenderer: MockWebGLRenderer,
	};
});

vi.mock("three/addons/controls/OrbitControls.js", () => ({
	OrbitControls: class MockOrbitControls {
		constructor(_camera, _dom) {
			this.target = {
				x: 0,
				y: 0,
				z: 0,
				copy(v) {
					this.x = v.x;
					this.y = v.y;
					this.z = v.z;
					return this;
				},
				lerp() {
					return this;
				},
			};
		}
		addEventListener() {}
		removeEventListener() {}
		update() {}
		dispose() {}
	},
}));

vi.mock("./scene/island.js", async () => {
	const { Group, Vector3 } = await vi.importActual("three");
	return {
		createMaterials: () => ({
			window: { emissiveIntensity: 0 },
			crystal: { emissiveIntensity: 0 },
		}),
		createFallMaterial: () => ({ uniforms: { time: { value: 0 } } }),
		buildArchipelago: (plan, _materials, opts) => {
			const group = new Group();
			const islandMesh = new Group();
			group.add(islandMesh);
			return {
				group,
				islands: [islandMesh],
				falls: [],
				regions: plan.islands.map((isl, idx) => ({
					title: isl.title || "",
					tier: isl.tier || 0,
					anchor: new Vector3(idx, 1, 0),
				})),
				landmarks:
					opts.worldId === 18
						? [{ name: "潮汐灯塔", anchor: new Vector3(0, 2, 0) }]
						: [],
				hits: [],
				crystals: [],
				movers: [],
				flags: [],
				chimneys: [],
				labelHeight: 2,
			};
		},
	};
});

vi.mock("./scene/life.js", async () => {
	const { Group } = await vi.importActual("three");
	return {
		softTexture: () => ({ dispose() {} }),
		createWalkerShared: () => ({}),
		createWalkers: (_plan, _built) => [
			{ tier: "lead", name: "林雾", group: new Group(), update() {} },
			{ tier: "folk", name: "路人", group: new Group(), update() {} },
		],
		createSmoke: () => ({ group: new Group(), spawn() {}, update() {} }),
		createSplash: () => ({ group: new Group(), add() {}, update() {} }),
		createClouds: () => ({
			group: new Group(),
			material: {
				color: {
					copy() {
						return this;
					},
					lerp() {
						return this;
					},
				},
				emissive: {
					copy() {
						return this;
					},
				},
				emissiveIntensity: 0,
			},
			update() {},
			dispose() {},
		}),
		createRain: () => ({ lines: new Group(), update() {} }),
		createBirds: () => ({ group: new Group(), update() {} }),
		createFireflies: () => ({ points: new Group(), update() {} }),
	};
});

vi.mock("./scene/post.js", () => ({
	createPost: () => ({
		setBloom() {},
		setSize() {},
		render() {},
		dispose() {},
	}),
}));

vi.mock("./scene/robot.js", async () => {
	const { Group } = await vi.importActual("three");
	return {
		buildRobot: () => ({
			robot: new Group(),
			hit: new Group(),
			drop: new Group(),
			head: new Group(),
			eyeMat: { emissiveIntensity: 0 },
			eyes: [],
			halo: { material: { opacity: 0 }, scale: { setScalar() {} } },
			arms: [],
		}),
	};
});

vi.mock("./scene/sky.js", async () => {
	const { Color, Group, Vector3 } = await vi.importActual("three");
	return {
		createSky: () => ({ mesh: new Group(), apply() {}, tick() {} }),
		keyLightDir: () => ({ dir: new Vector3(0, 1, 0) }),
		paletteAt: () => ({
			hemiSky: new Color(0xffffff),
			hemiGround: new Color(0x333333),
			hemiI: 1,
			key: new Color(0xffffff),
			keyI: 1,
			water: new Color(0x224466),
			horizon: new Color(0x88aacc),
			fog: new Color(0xcccccc),
			fogK: 1,
			exposure: 1,
			lit: 0,
			glow: 0,
			rain: 0,
		}),
	};
});

vi.mock("./scene/water.js", async () => {
	const { Group } = await vi.importActual("three");
	return {
		createInkstone: () => new Group(),
		createPool: () => ({
			mesh: new Group(),
			apply() {},
			tick() {},
			dispose() {},
		}),
	};
});

import { createWorldScene } from "./world-scene.js";

describe("world-scene 浮空岛按钮可访问名称", () => {
	let container;
	let sceneHandle;

	beforeEach(() => {
		container = document.createElement("div");
		Object.defineProperty(container, "clientWidth", { value: 800 });
		Object.defineProperty(container, "clientHeight", { value: 600 });
		document.body.appendChild(container);
		vi.stubGlobal("requestAnimationFrame", () => 1);
		vi.stubGlobal("cancelAnimationFrame", () => {});
	});

	afterEach(() => {
		sceneHandle?.dispose();
		sceneHandle = null;
		container.remove();
		vi.unstubAllGlobals();
	});

	it("多章节与零章节浮空岛按钮均不设 aria-label，由可见文本以空格分隔计算可访问名称", () => {
		sceneHandle = createWorldScene(container, {
			worlds: [
				{
					id: 18,
					title: "长夜灯",
					chapters: 36,
					words: 120000,
					characters: 5,
					worldEntries: 4,
					volumes: 1,
				},
				{
					id: 5,
					title: "空山",
					chapters: 0,
					words: 0,
					characters: 0,
					worldEntries: 0,
					volumes: 0,
				},
				{
					id: 9,
					title: "",
					chapters: 0,
					words: 0,
					characters: 0,
					worldEntries: 0,
					volumes: 0,
				},
			],
			reducedMotion: true,
		});

		const buttons = [...container.querySelectorAll(".start-island-label")];
		expect(buttons).toHaveLength(3);

		const [multiBtn, zeroBtn, untitledBtn] = buttons;

		for (const btn of buttons) {
			expect(btn.tagName).toBe("BUTTON");
			expect(btn.type).toBe("button");
			expect(btn.hasAttribute("aria-label")).toBe(false);
			expect(btn.hasAttribute("aria-hidden")).toBe(false);
		}

		// 多章节岛：标题与章节数以单个空格分隔
		expect(multiBtn.dataset.worldId).toBe("18");
		expect(multiBtn.querySelector(".start-island-name").textContent).toBe(
			"长夜灯",
		);
		expect(multiBtn.querySelector(".start-island-meta").textContent).toBe(
			"36 章",
		);
		expect(multiBtn.childNodes).toHaveLength(3);
		expect(multiBtn.childNodes[1].nodeType).toBe(Node.TEXT_NODE);
		expect(multiBtn.childNodes[1].nodeValue).toBe(" ");
		expect(multiBtn.textContent).toBe("长夜灯 36 章");

		// 零章节岛：保留「空白之岛」，可见文案与可访问名称一致
		expect(zeroBtn.dataset.worldId).toBe("5");
		expect(zeroBtn.querySelector(".start-island-name").textContent).toBe(
			"空山",
		);
		expect(zeroBtn.querySelector(".start-island-meta").textContent).toBe(
			"空白之岛",
		);
		expect(zeroBtn.textContent).toBe("空山 空白之岛");

		// 无标题兜底：保留「未命名」与「空白之岛」
		expect(untitledBtn.dataset.worldId).toBe("9");
		expect(untitledBtn.querySelector(".start-island-name").textContent).toBe(
			"未命名",
		);
		expect(untitledBtn.querySelector(".start-island-meta").textContent).toBe(
			"空白之岛",
		);
		expect(untitledBtn.textContent).toBe("未命名 空白之岛");
	});

	it('装饰性细节标签保持 <span aria-hidden="true">，且岛按钮选中与交互不变', () => {
		const onSelect = vi.fn();
		const onEnter = vi.fn();
		sceneHandle = createWorldScene(container, {
			worlds: [
				{
					id: 18,
					title: "长夜灯",
					chapters: 36,
					words: 120000,
					characters: 5,
					worldEntries: 4,
					volumes: 2,
					regions: [
						{ title: "第一卷", chapters: 18, words: 60000 },
						{ title: "第二卷", chapters: 18, words: 60000 },
					],
				},
			],
			onSelect,
			onEnter,
			reducedMotion: true,
		});

		const details = [...container.querySelectorAll(".start-detail-label")];
		expect(details.length).toBeGreaterThan(0);
		for (const el of details) {
			expect(el.tagName).toBe("SPAN");
			expect(el.getAttribute("aria-hidden")).toBe("true");
			expect(el.hasAttribute("aria-label")).toBe(false);
		}

		const btn = container.querySelector(".start-island-label");
		sceneHandle.setSelected(18);
		expect(btn.classList.contains("is-selected")).toBe(true);
		expect(btn.getAttribute("aria-pressed")).toBe("true");

		btn.click();
		expect(onSelect).toHaveBeenCalledWith(18);

		btn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(onEnter).toHaveBeenCalledWith(18);

		btn.dispatchEvent(new FocusEvent("focus"));
		expect(onSelect).toHaveBeenCalledTimes(2);
	});
});
