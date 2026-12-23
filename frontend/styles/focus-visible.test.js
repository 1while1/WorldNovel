// WCAG 2.2 SC 2.4.7 Focus Visible 回归守护：
// 确保阅读页章节标题输入框（.read-chapter-title-input）与人物中枢搜索框（.roster-search）
// 具备明确的键盘焦点指示样式，不因 outline: none / outline: 0 丢失焦点环。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const STYLES_DIR = path.dirname(fileURLToPath(import.meta.url));
const READ_CSS = fs.readFileSync(
	path.join(STYLES_DIR, "pages", "read.css"),
	"utf8",
);
const WORKBENCH_CSS = fs.readFileSync(
	path.join(STYLES_DIR, "pages", "workbench.css"),
	"utf8",
);

describe("Focus-visible 样式守护（WCAG 2.2 SC 2.4.7）", () => {
	it("read.css 为 .read-chapter-title-input:focus-visible 提供共享强调色焦点环", () => {
		const match = READ_CSS.match(
			/\.read-chapter-title-input:focus-visible\s*\{([^}]*)\}/,
		);
		expect(match).not.toBeNull();
		expect(match[1]).toMatch(/outline:\s*2px\s+solid\s+var\(--accent\)/);
		expect(match[1]).toMatch(/outline-offset:\s*2px/);
	});

	it("workbench.css 为 .roster-search:focus-within 提供共享强调色焦点环与边框高亮", () => {
		const match = WORKBENCH_CSS.match(
			/\.roster-search:focus-within\s*\{([^}]*)\}/,
		);
		expect(match).not.toBeNull();
		expect(match[1]).toMatch(/outline:\s*2px\s+solid\s+var\(--accent\)/);
		expect(match[1]).toMatch(/border-color:\s*var\(--accent\)/);
	});
});
