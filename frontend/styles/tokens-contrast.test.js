// WCAG 2.2 SC 1.4.3 / Technique G18 对比度守护：
// 直接解析 frontend/styles/tokens.css，确保亮/暗主题下所有文字与背景令牌组合
// 满足普通正文最小对比度 >= 4.5:1。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const STYLES_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS = fs.readFileSync(path.join(STYLES_DIR, "tokens.css"), "utf8");
const CARDS_CSS = fs.readFileSync(
	path.join(STYLES_DIR, "pages", "cards.css"),
	"utf8",
);

const WCAG_AA_NORMAL_TEXT = 4.5;

/**
 * 解析 tokens.css 中指定选择器块内的所有 `--mz-*` 自定义属性。
 * @param {string} css
 * @param {string} selector
 * @returns {Record<string, string>}
 */
function parseTokenBlock(css, selector) {
	const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = cleaned.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
	if (!match) {
		throw new Error(`Selector block not found in tokens.css: ${selector}`);
	}
	const vars = {};
	for (const m of match[1].matchAll(/(--mz-[\w-]+)\s*:\s*([^;]+);/g)) {
		vars[m[1]] = m[2].trim();
	}
	return vars;
}

/**
 * 将 #rgb / #rrggbb / rgb() / rgba() 解析为 0..255 通道与 alpha。
 * @param {string} raw
 * @returns {{ r: number, g: number, b: number, a: number }}
 */
function parseColor(raw) {
	const value = raw.trim();
	if (value.startsWith("#")) {
		let hex = value.slice(1);
		if (hex.length === 3) {
			hex = hex
				.split("")
				.map((c) => c + c)
				.join("");
		}
		if (hex.length !== 6) {
			throw new Error(`Unsupported hex color: ${value}`);
		}
		return {
			r: Number.parseInt(hex.slice(0, 2), 16),
			g: Number.parseInt(hex.slice(2, 4), 16),
			b: Number.parseInt(hex.slice(4, 6), 16),
			a: 1,
		};
	}
	const rgba = value.match(
		/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/,
	);
	if (rgba) {
		return {
			r: Number(rgba[1]),
			g: Number(rgba[2]),
			b: Number(rgba[3]),
			a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
		};
	}
	throw new Error(`Unsupported color syntax: ${value}`);
}

/**
 * 将半透明前景色合成到不透明底色上（标准 sRGB source-over）。
 */
function compositeOver(fg, bg) {
	if (fg.a >= 1) return fg;
	const a = fg.a;
	return {
		r: fg.r * a + bg.r * (1 - a),
		g: fg.g * a + bg.g * (1 - a),
		b: fg.b * a + bg.b * (1 - a),
		a: 1,
	};
}

/**
 * WCAG 2.2 相对亮度（Relative Luminance）。
 */
function relativeLuminance({ r, g, b }) {
	const [rs, gs, bs] = [r, g, b].map((channel) => {
		const s = channel / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

/**
 * WCAG 2.2 对比度（Technique G18）。
 */
function contrastRatio(fgRaw, bgRaw, baseBgRaw) {
	const bgParsed = parseColor(bgRaw);
	const resolvedBg =
		bgParsed.a < 1 ? compositeOver(bgParsed, parseColor(baseBgRaw)) : bgParsed;
	const fgParsed = compositeOver(parseColor(fgRaw), resolvedBg);
	const l1 = relativeLuminance(fgParsed);
	const l2 = relativeLuminance(resolvedBg);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const LIGHT_TOKENS = parseTokenBlock(TOKENS_CSS, ":root");
const DARK_TOKENS = {
	...LIGHT_TOKENS,
	...parseTokenBlock(TOKENS_CSS, ':root[data-theme="dark"]'),
};

const FOREGROUND_TOKENS = [
	"--mz-text",
	"--mz-text-2",
	"--mz-text-3",
	"--mz-accent",
	"--mz-success",
	"--mz-warn",
	"--mz-danger",
];

const SURFACE_TOKENS = [
	"--mz-bg",
	"--mz-surface",
	"--mz-surface-2",
	"--mz-hover",
];

const SOFT_PAIRS = [
	["--mz-accent", "--mz-accent-soft"],
	["--mz-success", "--mz-success-soft"],
	["--mz-warn", "--mz-warn-soft"],
];

const RAIL_SURFACES = ["--mz-rail", "--mz-rail-hover", "--mz-rail-active"];
const ACCENT_VARIANTS = ["indigo", "plum", "ochre"];

describe("设计令牌 WCAG 2.2 AA 对比度（Technique G18 >= 4.5:1）", () => {
	for (const [themeName, tokens] of [
		["亮色主题 (:root)", LIGHT_TOKENS],
		['暗色主题 (:root[data-theme="dark"])', DARK_TOKENS],
	]) {
		describe(themeName, () => {
			it("所有前景色在主背景/表面/悬停底色上均达到 >= 4.5:1", () => {
				for (const fg of FOREGROUND_TOKENS) {
					for (const bg of SURFACE_TOKENS) {
						const ratio = contrastRatio(tokens[fg], tokens[bg]);
						expect(
							ratio,
							`${themeName} ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) = ${ratio.toFixed(2)}:1`,
						).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
					}
				}
			});

			it("语义色在对应柔色底（含半透明合成）上均达到 >= 4.5:1", () => {
				for (const [fg, softBg] of SOFT_PAIRS) {
					expect(tokens[softBg], `缺少 ${softBg}`).toBeTruthy();
					for (const baseSurface of [
						"--mz-bg",
						"--mz-surface",
						"--mz-surface-2",
					]) {
						const ratio = contrastRatio(
							tokens[fg],
							tokens[softBg],
							tokens[baseSurface],
						);
						expect(
							ratio,
							`${themeName} ${fg} (${tokens[fg]}) on ${softBg} (${tokens[softBg]}) over ${baseSurface} = ${ratio.toFixed(2)}:1`,
						).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
					}
				}
			});

			it("主按钮前景 --mz-accent-fg 在 --mz-accent 上达到 >= 4.5:1", () => {
				const ratio = contrastRatio(
					tokens["--mz-accent-fg"],
					tokens["--mz-accent"],
				);
				expect(
					ratio,
					`${themeName} --mz-accent-fg on --mz-accent = ${ratio.toFixed(2)}:1`,
				).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
			});

			it("侧栏文字 --mz-rail-text 在侧栏底色上达到 >= 4.5:1", () => {
				for (const bg of RAIL_SURFACES) {
					const ratio = contrastRatio(tokens["--mz-rail-text"], tokens[bg]);
					expect(
						ratio,
						`${themeName} --mz-rail-text on ${bg} = ${ratio.toFixed(2)}:1`,
					).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
				}
			});

			it("保持视觉层级：--mz-text-2 对比度高于 --mz-text-3", () => {
				const text2Ratio = contrastRatio(
					tokens["--mz-text-2"],
					tokens["--mz-surface"],
				);
				const text3Ratio = contrastRatio(
					tokens["--mz-text-3"],
					tokens["--mz-surface"],
				);
				expect(text2Ratio).toBeGreaterThan(text3Ratio + 1.0);
			});
		});
	}

	it("所有主色变体（indigo / plum / ochre）在亮暗主题下均达到 >= 4.5:1", () => {
		for (const accent of ACCENT_VARIANTS) {
			const lightAccent = {
				...LIGHT_TOKENS,
				...parseTokenBlock(TOKENS_CSS, `:root[data-accent="${accent}"]`),
			};
			const darkAccent = {
				...DARK_TOKENS,
				...parseTokenBlock(
					TOKENS_CSS,
					`:root[data-theme="dark"][data-accent="${accent}"]`,
				),
			};

			for (const [label, tokens] of [
				[`light/${accent}`, lightAccent],
				[`dark/${accent}`, darkAccent],
			]) {
				for (const bg of ["--mz-bg", "--mz-surface", "--mz-surface-2"]) {
					const ratio = contrastRatio(tokens["--mz-accent"], tokens[bg]);
					expect(
						ratio,
						`${label} --mz-accent on ${bg} = ${ratio.toFixed(2)}:1`,
					).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
				}
				const softRatio = contrastRatio(
					tokens["--mz-accent"],
					tokens["--mz-accent-soft"],
					tokens["--mz-surface-2"],
				);
				expect(
					softRatio,
					`${label} --mz-accent on --mz-accent-soft = ${softRatio.toFixed(2)}:1`,
				).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);

				const fgRatio = contrastRatio(
					tokens["--mz-accent-fg"],
					tokens["--mz-accent"],
				);
				expect(
					fgRatio,
					`${label} --mz-accent-fg on --mz-accent = ${fgRatio.toFixed(2)}:1`,
				).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
			}
		}
	});

	it(".card-tag.on 使用显式 --mz-success-soft 令牌而非 color-mix()", () => {
		const cleaned = CARDS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
		const block = cleaned.match(/\.card-tag\.on\s*\{([^}]*)\}/);
		expect(block, "未找到 .card-tag.on 规则").toBeTruthy();
		expect(block[1]).toContain("var(--mz-success-soft)");
		expect(block[1]).not.toContain("color-mix(");
	});
});
