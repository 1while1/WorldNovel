// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { cn } from "../../lib/cn.js";
import Select from "../Select.jsx";
import { Button } from "./button.jsx";
import { FormField, Label } from "./field.jsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root = null;
function mount(node) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	act(() => root.render(node));
	return host;
}

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("ui 基础组件", () => {
	it("cn：自定义字体族与字重并存，同组冲突后者胜", () => {
		expect(cn("font-read font-bold")).toBe("font-read font-bold");
		expect(cn("px-2", "px-4")).toBe("px-4");
		expect(cn("bg-primary", false && "bg-surface")).toBe("bg-primary");
	});

	it("Button：带 data-slot、默认 type=button、变体类生效、外部 class 可覆盖", () => {
		const host = mount(
			<Button variant="primary" className="px-6">
				定稿
			</Button>,
		);
		const btn = host.querySelector("button");
		expect(btn.dataset.slot).toBe("button");
		expect(btn.type).toBe("button");
		expect(btn.className).toContain("bg-primary");
		expect(btn.className).toContain("px-6");
		expect(btn.className).not.toContain("px-3");
	});

	it("Button asChild：把样式交给子元素（链接按钮）", () => {
		const host = mount(
			<Button asChild variant="outline">
				<a href="#/settings">设置</a>
			</Button>,
		);
		const link = host.querySelector("a");
		expect(link.dataset.slot).toBe("button");
		expect(link.className).toContain("border");
		expect(link.hasAttribute("type")).toBe(false);
	});

	it("Tabs：默认值对应面板可见，其余面板不渲染内容", () => {
		const host = mount(
			<Tabs defaultValue="chat">
				<TabsList>
					<TabsTrigger value="chat">对话</TabsTrigger>
					<TabsTrigger value="consult">参谋</TabsTrigger>
				</TabsList>
				<TabsContent value="chat">对话面板</TabsContent>
				<TabsContent value="consult">参谋面板</TabsContent>
			</Tabs>,
		);
		const triggers = host.querySelectorAll('[data-slot="tabs-trigger"]');
		expect(triggers[0].dataset.state).toBe("active");
		expect(triggers[1].dataset.state).toBe("inactive");
		expect(host.textContent).toContain("对话面板");
		expect(host.textContent).not.toContain("参谋面板");
	});

	it("Label：渲染原生 label、带 data-slot、支持 visuallyHidden 切 sr-only", () => {
		const host = mount(
			<>
				<Label htmlFor="demo-input" className="pane-title">
					全书总纲
				</Label>
				<Label htmlFor="hidden-input" visuallyHidden>
					章节标题
				</Label>
			</>,
		);
		const labels = host.querySelectorAll('label[data-slot="label"]');
		expect(labels).toHaveLength(2);
		expect(labels[0].getAttribute("for")).toBe("demo-input");
		expect(labels[0].className).toContain("pane-title");
		expect(labels[0].className).not.toContain("sr-only");
		expect(labels[1].getAttribute("for")).toBe("hidden-input");
		expect(labels[1].className).toContain("sr-only");
	});

	it("FormField：自动用 useId 生成唯一 id 并绑定 label htmlFor，多个实例不冲突", () => {
		const host = mount(
			<>
				<FormField label="规则分类">
					<input type="text" />
				</FormField>
				<FormField label="规则标题">
					<input type="text" />
				</FormField>
			</>,
		);
		const fields = host.querySelectorAll('[data-slot="form-field"]');
		expect(fields).toHaveLength(2);
		const [labelA, labelB] = host.querySelectorAll("label");
		const [inputA, inputB] = host.querySelectorAll("input");
		expect(inputA.id).toBeTruthy();
		expect(inputB.id).toBeTruthy();
		expect(inputA.id).not.toBe(inputB.id);
		expect(labelA.htmlFor).toBe(inputA.id);
		expect(labelB.htmlFor).toBe(inputB.id);
	});

	it("FormField：保留显式 id、支持 visuallyHidden/bare/hint 及与 Select 配对", () => {
		const host = mount(
			<>
				<FormField
					id="cards-main-select"
					label="主卡"
					labelClassName="binding-role"
					hint="选择这本书的风格本体"
				>
					<Select
						value="a"
						onChange={() => {}}
						options={[{ value: "a", label: "古龙" }]}
					/>
				</FormField>
				<FormField bare visuallyHidden label="章节正文">
					<textarea id="chapter-content" />
				</FormField>
			</>,
		);
		const select = host.querySelector("#cards-main-select");
		const selectLabel = host.querySelector('label[for="cards-main-select"]');
		const hint = host.querySelector('[data-slot="form-field-hint"]');
		expect(select.tagName).toBe("SELECT");
		expect(selectLabel.textContent).toBe("主卡");
		expect(selectLabel.className).toContain("binding-role");
		expect(select.getAttribute("aria-describedby")).toBe(hint.id);

		const textarea = host.querySelector("#chapter-content");
		const textareaLabel = host.querySelector('label[for="chapter-content"]');
		expect(textareaLabel.className).toContain("sr-only");
		expect(textareaLabel.textContent).toBe("章节正文");
		expect(textarea.closest('[data-slot="form-field"]')).toBeNull();
	});
});
