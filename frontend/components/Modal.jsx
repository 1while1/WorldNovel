// Modal 基础件：基于共享 Radix Dialog 原语（components/ui/dialog.jsx）统一承接声明式
// <Modal> 与命令式 openModal/closeModal，提供 role="dialog"、aria-modal="true"、
// aria-labelledby / aria-describedby、Tab 焦点陷阱、Escape 关闭与关闭后焦点还原。
//
// 兼容契约：
// - 通用弹窗 body 保持唯一 id="#modal-body"（绝不加 .modal-body class，避免与作家卡
//   编辑器 #card-editor 内的 .modal-body 撞车）；
// - 按钮保留 #modal-title / #modal-cancel / #modal-ok（含 danger 时的 btn-danger）；
// - 若页面存在 #modal-mask 挂点，则将 Radix Portal 挂入 #modal-mask 并清理旧静态壳，
//   同步 hidden 类与直点 #modal-mask 关闭，保证零重复 ID 且既有测试钩子兼容；
// - onOk 行为与既有协议逐字等价：无 onOk 直接关；同步返回 false 不关；thenable
//   resolve(false) 或 reject 不关，其余关闭；cancel / Escape / 遮罩点击触发 onCancel。
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "./ui/dialog.jsx";

function prepareModalMask() {
	if (typeof document === "undefined") return null;
	const mask = document.getElementById("modal-mask");
	if (!mask) return null;
	// 清理测试或旧壳残留的静态 .modal 子树，确保全文档 #modal-title/#modal-body/#modal-ok 唯一
	for (const child of Array.from(mask.children)) {
		if (!child.hasAttribute("data-slot") && child.classList.contains("modal")) {
			child.remove();
		}
	}
	return mask;
}

export default function Modal(props) {
	const {
		open,
		title,
		okText,
		danger,
		onOk,
		onCancel,
		bodyHTML,
		bodyVersion,
		syncClose = false,
		children,
	} = props;
	const [selfOpen, setSelfOpen] = useState(Boolean(open));
	const prevPropsRef = useRef(props);
	const bodyVersions = useRef(new WeakMap());

	if (prevPropsRef.current !== props) {
		prevPropsRef.current = props;
		const nextOpen = Boolean(open);
		if (nextOpen !== selfOpen) {
			setSelfOpen(nextOpen);
		}
	}

	const close = useCallback(
		(viaCancel) => {
			if (syncClose) {
				flushSync(() => {
					setSelfOpen(false);
				});
			} else {
				setSelfOpen(false);
			}
			if (viaCancel && typeof onCancel === "function") onCancel();
		},
		[onCancel, syncClose],
	);

	// 同步 #modal-mask 显隐与直点 #modal-mask 关闭（兼容既有测试及样式钩子）
	const maskEl = selfOpen
		? prepareModalMask()
		: typeof document !== "undefined"
			? document.getElementById("modal-mask")
			: null;

	useLayoutEffect(() => {
		const mask =
			typeof document !== "undefined"
				? document.getElementById("modal-mask")
				: null;
		if (!mask) return undefined;
		if (!selfOpen) {
			mask.classList.add("hidden");
			return undefined;
		}
		mask.classList.remove("hidden");
		const onMaskClick = (e) => {
			if (e.target === mask) close(true);
		};
		mask.addEventListener("click", onMaskClick);
		return () => {
			mask.removeEventListener("click", onMaskClick);
			mask.classList.add("hidden");
		};
	}, [selfOpen, close]);

	// Radix Portal 可能晚于父组件的布局 effect 挂载。节点就绪后再写入，
	// 同一次打开期间重复绑定 ref 时保留用户输入和调用方绑定的事件。
	const attachBody = useCallback(
		(el) => {
			if (!el || bodyHTML === undefined) return;
			const versions = bodyVersions.current;
			if (versions.has(el) && versions.get(el) === bodyVersion) return;
			el.innerHTML = bodyHTML == null ? "" : String(bodyHTML);
			versions.set(el, bodyVersion);
		},
		[bodyHTML, bodyVersion],
	);

	const handleOk = useCallback(() => {
		if (typeof onOk !== "function") {
			close(false);
			return;
		}
		const ret = onOk();
		if (ret && typeof ret.then === "function") {
			ret
				.then((r) => {
					if (r !== false) close(false);
				})
				.catch(() => {
					/* ignore */
				});
		} else if (ret !== false) {
			close(false);
		}
	}, [onOk, close]);

	const handleOpenChange = useCallback(
		(nextOpen) => {
			if (!nextOpen) close(true);
		},
		[close],
	);

	return (
		<Dialog open={selfOpen} onOpenChange={handleOpenChange}>
			<DialogContent
				container={maskEl || undefined}
				showClose={false}
				className="modal"
				aria-labelledby="modal-title"
				aria-describedby="modal-body"
			>
				<DialogHeader>
					<DialogTitle id="modal-title">
						{title == null ? "" : String(title)}
					</DialogTitle>
				</DialogHeader>
				<DialogDescription asChild>
					<div id="modal-body" ref={attachBody}>
						{bodyHTML === undefined ? children : null}
					</div>
				</DialogDescription>
				<DialogFooter className="modal-actions">
					<button
						id="modal-cancel"
						type="button"
						className="btn btn-ghost"
						onClick={() => close(true)}
					>
						取消
					</button>
					<button
						id="modal-ok"
						type="button"
						className={
							danger ? "btn btn-primary btn-danger" : "btn btn-primary"
						}
						onClick={handleOk}
					>
						{okText || "确定"}
					</button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

// ---------- 命令式弹窗宿主（供 app-runtime.js 的 openModal / closeModal 复用） ----------
let imperativeHostEl = null;
let imperativeRoot = null;
let imperativeVersion = 0;

function ensureImperativeRoot() {
	if (!imperativeRoot || !imperativeHostEl?.isConnected) {
		if (imperativeRoot) {
			try {
				imperativeRoot.unmount();
			} catch (_e) {
				/* ignore */
			}
		}
		imperativeHostEl = document.createElement("div");
		imperativeHostEl.dataset.modalHost = "imperative";
		imperativeHostEl.style.display = "none";
		document.body.appendChild(imperativeHostEl);
		imperativeRoot = createRoot(imperativeHostEl);
	}
	return imperativeRoot;
}

export function openImperativeModal(opts = {}) {
	if (typeof document === "undefined") return;
	const root = ensureImperativeRoot();
	imperativeVersion += 1;
	const onOk =
		typeof opts.onOk === "function"
			? () => opts.onOk(document.getElementById("modal-body"))
			: undefined;
	flushSync(() => {
		root.render(
			<Modal
				open={true}
				title={opts.title}
				okText={opts.okText}
				danger={Boolean(opts.danger)}
				onOk={onOk}
				onCancel={opts.onCancel}
				bodyHTML={opts.bodyHTML == null ? "" : String(opts.bodyHTML)}
				bodyVersion={imperativeVersion}
				syncClose={true}
			/>,
		);
	});
}

export function closeImperativeModal() {
	if (!imperativeRoot || !imperativeHostEl?.isConnected) {
		const mask =
			typeof document !== "undefined"
				? document.getElementById("modal-mask")
				: null;
		if (mask) mask.classList.add("hidden");
		return;
	}
	flushSync(() => {
		imperativeRoot.render(<Modal open={false} />);
	});
}

export const imperativeModalHost = {
	open: openImperativeModal,
	close: closeImperativeModal,
};
