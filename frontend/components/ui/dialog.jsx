import { XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useRef } from "react";
import { cn } from "../../lib/cn.js";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

function DialogContentInner({
	className,
	children,
	showClose,
	overlayClassName,
	overlayProps,
	onCloseAutoFocus,
	...props
}) {
	const returnFocusRef = useRef(
		typeof document !== "undefined" &&
			document.activeElement instanceof HTMLElement &&
			document.activeElement !== document.body
			? document.activeElement
			: null,
	);

	return (
		<>
			<DialogPrimitive.Overlay
				data-slot="dialog-overlay"
				className={cn("fixed inset-0 z-[1200] bg-black/40", overlayClassName)}
				{...overlayProps}
			/>
			<DialogPrimitive.Content
				data-slot="dialog-content"
				aria-modal="true"
				onCloseAutoFocus={(event) => {
					onCloseAutoFocus?.(event);
					if (event.defaultPrevented) return;
					const target = returnFocusRef.current;
					returnFocusRef.current = null;
					if (target?.isConnected && typeof target.focus === "function") {
						event.preventDefault();
						target.focus();
					}
				}}
				className={cn(
					"fixed top-1/2 left-1/2 z-[1200] grid w-[min(520px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border border-border bg-popover p-5 font-ui text-popover-foreground shadow-pop outline-none",
					className,
				)}
				{...props}
			>
				{children}
				{showClose ? (
					<DialogPrimitive.Close
						data-slot="dialog-close"
						className="absolute top-3 right-3 grid size-7 place-items-center rounded-md text-faint hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						aria-label="关闭"
					>
						<XIcon className="size-4" />
					</DialogPrimitive.Close>
				) : null}
			</DialogPrimitive.Content>
		</>
	);
}

export function DialogContent({
	className,
	children,
	showClose = true,
	container,
	overlayClassName,
	overlayProps,
	onCloseAutoFocus,
	...props
}) {
	return (
		<DialogPrimitive.Portal container={container}>
			<DialogContentInner
				className={className}
				showClose={showClose}
				overlayClassName={overlayClassName}
				overlayProps={overlayProps}
				onCloseAutoFocus={onCloseAutoFocus}
				{...props}
			>
				{children}
			</DialogContentInner>
		</DialogPrimitive.Portal>
	);
}

export function DialogHeader({ className, ...props }) {
	return (
		<div
			data-slot="dialog-header"
			className={cn("flex flex-col gap-1", className)}
			{...props}
		/>
	);
}

export function DialogFooter({ className, ...props }) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn("flex justify-end gap-2", className)}
			{...props}
		/>
	);
}

export function DialogTitle({ className, ...props }) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			className={cn("text-base font-semibold", className)}
			{...props}
		/>
	);
}

export function DialogDescription({ className, ...props }) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-[13px] text-subtle", className)}
			{...props}
		/>
	);
}
