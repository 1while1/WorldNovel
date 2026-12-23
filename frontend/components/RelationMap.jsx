// 交互式人物关系图：支持平移/缩放、多跳邻域过滤（1-3 跳）、as_of_chapter 章节时间滑块与边/节点选中联动。
// 默认 1 跳且未缩放时保持与旧版 SVG 逐像素一致（viewBox="0 0 760 460"、g.relation-edge、g.relation-node[.focus]）。
import { useMemo, useRef, useState } from "react";
import { computeRadialLayout } from "../lib/character-relations.js";

function endpointId(ep) {
	return ep && typeof ep === "object" ? Number(ep.id) : Number(ep);
}

function endpointName(ep) {
	return ep && typeof ep === "object" ? ep.name || `#${ep.id}` : `#${ep}`;
}

export function edgeKeyOf(relation, index) {
	const a = endpointId(relation?.endpoint_a);
	const b = endpointId(relation?.endpoint_b);
	const typeId =
		relation?.relation_type?.id ??
		relation?.relation_type?.forward_label ??
		index;
	return `${Math.min(a, b)}-${Math.max(a, b)}-${typeId}`;
}

export function computeMultiHopLayout(
	focus,
	relations,
	maxHops,
	width = 760,
	height = 460,
) {
	if (!focus) return { width, height, nodes: [], hopById: new Map() };
	const focusId = Number(focus.id);
	const adj = new Map();
	const names = new Map([[focusId, focus.name]]);
	for (const rel of relations || []) {
		const a = endpointId(rel.endpoint_a);
		const b = endpointId(rel.endpoint_b);
		if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
		names.set(a, endpointName(rel.endpoint_a));
		names.set(b, endpointName(rel.endpoint_b));
		if (!adj.has(a)) adj.set(a, new Set());
		if (!adj.has(b)) adj.set(b, new Set());
		adj.get(a).add(b);
		adj.get(b).add(a);
	}

	const hopById = new Map([[focusId, 0]]);
	const queue = [focusId];
	while (queue.length > 0) {
		const curr = queue.shift();
		const hop = hopById.get(curr);
		if (hop >= maxHops) continue;
		for (const next of adj.get(curr) || []) {
			if (!hopById.has(next)) {
				hopById.set(next, hop + 1);
				queue.push(next);
			}
		}
	}

	// 1 跳时直接沿用既有径向布局引擎，保持坐标逐字一致
	if (maxHops <= 1) {
		const oneHopRels = (relations || []).filter((r) => {
			const a = endpointId(r.endpoint_a);
			const b = endpointId(r.endpoint_b);
			return a === focusId || b === focusId;
		});
		const base = computeRadialLayout(focus, oneHopRels, width, height);
		return { ...base, hopById };
	}

	const cx = width / 2;
	const cy = height / 2;
	const nodes = [
		{ id: focusId, name: focus.name, x: cx, y: cy, focus: true, hop: 0 },
	];
	for (let hop = 1; hop <= maxHops; hop++) {
		const ids = [...hopById.entries()]
			.filter(([, h]) => h === hop)
			.map(([id]) => id)
			.sort((a, b) => a - b);
		const count = Math.max(1, ids.length);
		const radiusX = Math.min(width * 0.28, 195) + (hop - 1) * 95;
		const radiusY = Math.min(height * 0.28, 125) + (hop - 1) * 72;
		ids.forEach((id, idx) => {
			const angle =
				-Math.PI / 2 +
				(Math.PI * 2 * idx) / count +
				(hop % 2 === 0 ? Math.PI / count : 0);
			nodes.push({
				id,
				name: names.get(id) || `#${id}`,
				x: cx + Math.cos(angle) * radiusX,
				y: cy + Math.sin(angle) * radiusY,
				focus: false,
				hop,
			});
		});
	}
	return { width, height, nodes, hopById };
}

export default function RelationMap({
	focus,
	relations,
	allRelations,
	chapters,
	asOfChapter,
	onAsOfChapterChange,
	selectedEdgeKey,
	onSelectEdge,
	onSelectNode,
	initialHops = 1,
	showControls,
}) {
	const [maxHops, setMaxHops] = useState(initialHops);
	const [zoom, setZoom] = useState(1);
	const [pan, setPan] = useState({ x: 0, y: 0 });
	const [localSelectedEdge, setLocalSelectedEdge] = useState(null);
	const dragRef = useRef(null);

	const sourceRelations = useMemo(
		() =>
			maxHops > 1 && Array.isArray(allRelations) && allRelations.length
				? allRelations
				: relations || [],
		[maxHops, allRelations, relations],
	);

	const layout = useMemo(
		() => computeMultiHopLayout(focus, sourceRelations, maxHops),
		[focus, sourceRelations, maxHops],
	);

	const byId = useMemo(
		() => new Map(layout.nodes.map((node) => [node.id, node])),
		[layout.nodes],
	);

	const activeEdgeKey =
		selectedEdgeKey !== undefined ? selectedEdgeKey : localSelectedEdge;

	const vbW = layout.width / zoom;
	const vbH = layout.height / zoom;
	const vbX = (layout.width - vbW) / 2 - pan.x;
	const vbY = (layout.height - vbH) / 2 - pan.y;
	const viewBox =
		zoom === 1 && pan.x === 0 && pan.y === 0
			? `0 0 ${layout.width} ${layout.height}`
			: `${vbX.toFixed(1)} ${vbY.toFixed(1)} ${vbW.toFixed(1)} ${vbH.toFixed(1)}`;

	function handleWheel(ev) {
		ev.preventDefault();
		const delta = ev.deltaY < 0 ? 0.15 : -0.15;
		setZoom((z) =>
			Math.max(0.5, Math.min(2.5, Number((z + delta).toFixed(2)))),
		);
	}

	function handlePointerDown(ev) {
		if (ev.target.closest?.(".relation-node, .relation-edge")) return;
		dragRef.current = { x: ev.clientX, y: ev.clientY, px: pan.x, py: pan.y };
	}

	function handlePointerMove(ev) {
		if (!dragRef.current) return;
		const dx = (ev.clientX - dragRef.current.x) / zoom;
		const dy = (ev.clientY - dragRef.current.y) / zoom;
		setPan({ x: dragRef.current.px + dx, y: dragRef.current.py + dy });
	}

	function handlePointerUp() {
		dragRef.current = null;
	}

	function resetView() {
		setZoom(1);
		setPan({ x: 0, y: 0 });
	}

	const chapterList = Array.isArray(chapters) ? chapters : [];
	const currentChapterIdx =
		asOfChapter == null || asOfChapter === ""
			? chapterList.length
			: Math.max(
					0,
					chapterList.findIndex((c) => String(c.id) === String(asOfChapter)),
				);
	const currentChapterObj =
		asOfChapter != null && asOfChapter !== ""
			? chapterList.find((c) => String(c.id) === String(asOfChapter)) || null
			: null;

	const hasInteractiveBar =
		showControls ||
		chapterList.length > 0 ||
		typeof onAsOfChapterChange === "function" ||
		typeof onSelectEdge === "function" ||
		Array.isArray(allRelations);

	const edges = sourceRelations.map((relation, index) => {
		const a = byId.get(endpointId(relation.endpoint_a));
		const b = byId.get(endpointId(relation.endpoint_b));
		if (!a || !b) return null;
		const label =
			relation.relation_type?.label_from_focus ||
			relation.relation_type?.forward_label ||
			"";
		const offset = ((index % 3) - 1) * 12;
		const key = edgeKeyOf(relation, index);
		const isSelected = activeEdgeKey === key;
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: SVG 关系边点击用于联动因果时间线
			<g
				key={key}
				data-edge-key={key}
				className={`relation-edge polarity-${relation.polarity}${isSelected ? " is-selected" : ""}`}
				onClick={() => {
					setLocalSelectedEdge(key);
					onSelectEdge?.(relation, key);
				}}
			>
				<line x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
				<text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 + offset}>
					{label}
				</text>
			</g>
		);
	});

	const nodes = layout.nodes.map((node) => (
		// biome-ignore lint/a11y/noStaticElementInteractions: SVG 人物节点点击用于聚焦图谱
		<g
			key={node.id}
			data-node-id={node.id}
			data-hop={node.hop ?? (node.focus ? 0 : 1)}
			className={`relation-node${node.focus ? " focus" : ""}`}
			transform={`translate(${node.x},${node.y})`}
			onClick={() => onSelectNode?.(node)}
		>
			<circle r={node.focus ? 35 : 27} />
			<text textAnchor="middle" dy="4">
				{node.name}
			</text>
		</g>
	));

	const svgEl = (
		<svg
			className="relation-map"
			viewBox={viewBox}
			role="img"
			aria-label="人物关系图"
			onWheel={handleWheel}
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
			onPointerLeave={handlePointerUp}
		>
			{edges}
			{nodes}
		</svg>
	);

	if (!hasInteractiveBar) return svgEl;

	return (
		<div className="relation-map-shell">
			<div className="relation-map-toolbar">
				<div className="relation-toolbar-group">
					<span className="relation-toolbar-label">邻域：</span>
					{[1, 2, 3].map((hop) => (
						<button
							key={hop}
							type="button"
							data-hop-filter={hop}
							className={`btn btn-small ${maxHops === hop ? "btn-primary" : "btn-ghost"}`}
							onClick={() => setMaxHops(hop)}
						>
							{`${hop} 跳`}
						</button>
					))}
				</div>
				<div className="relation-toolbar-group">
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-zoom-out="1"
						aria-label="缩小"
						onClick={() =>
							setZoom((z) => Math.max(0.5, Number((z - 0.2).toFixed(2))))
						}
					>
						−
					</button>
					<span className="relation-zoom-readout">{`${Math.round(zoom * 100)}%`}</span>
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-zoom-in="1"
						aria-label="放大"
						onClick={() =>
							setZoom((z) => Math.min(2.5, Number((z + 0.2).toFixed(2))))
						}
					>
						+
					</button>
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-zoom-reset="1"
						onClick={resetView}
					>
						重置
					</button>
				</div>
				{chapterList.length > 0 ? (
					<label className="relation-time-slider">
						<span className="relation-toolbar-label">
							{currentChapterObj
								? `截至：${currentChapterObj.title || `第 ${currentChapterObj.id} 章`}`
								: "截至：全书当前"}
						</span>
						<input
							type="range"
							data-as-of-slider="1"
							min={0}
							max={chapterList.length}
							value={currentChapterIdx}
							onChange={(ev) => {
								const idx = Number(ev.target.value);
								if (idx >= chapterList.length) {
									onAsOfChapterChange?.(null);
								} else {
									onAsOfChapterChange?.(chapterList[idx]?.id ?? null);
								}
							}}
						/>
						{asOfChapter != null && asOfChapter !== "" ? (
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() => onAsOfChapterChange?.(null)}
							>
								最新
							</button>
						) : null}
					</label>
				) : null}
			</div>
			{svgEl}
		</div>
	);
}
