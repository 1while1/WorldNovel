import { Label as LabelPrimitive } from "radix-ui";
import { cloneElement, isValidElement, useId } from "react";
import { cn } from "../../lib/cn.js";

export function Label({ className, visuallyHidden = false, ...props }) {
	return (
		<LabelPrimitive.Root
			data-slot="label"
			className={cn(visuallyHidden && "sr-only", className)}
			{...props}
		/>
	);
}

export function FormField({
	id: idProp,
	label,
	labelId,
	visuallyHidden = false,
	labelClassName,
	hint,
	hintClassName,
	className,
	bare = false,
	children,
	...props
}) {
	const autoId = useId();
	const childId = isValidElement(children) ? children.props.id : undefined;
	const controlId = idProp || childId || autoId;
	const hintId = hint != null ? `${controlId}-hint` : undefined;

	const control =
		typeof children === "function"
			? children({ id: controlId, labelId, hintId })
			: isValidElement(children)
				? cloneElement(children, {
						id: childId ?? controlId,
						...(hintId && !children.props["aria-describedby"]
							? { "aria-describedby": hintId }
							: {}),
					})
				: children;

	const content = (
		<>
			{label != null ? (
				<Label
					id={labelId}
					htmlFor={controlId}
					visuallyHidden={visuallyHidden}
					className={labelClassName}
				>
					{label}
				</Label>
			) : null}
			{control}
			{hint != null ? (
				<p
					id={hintId}
					data-slot="form-field-hint"
					className={cn(hintClassName)}
				>
					{hint}
				</p>
			) : null}
		</>
	);

	if (bare) return content;

	return (
		<div data-slot="form-field" className={cn(className)} {...props}>
			{content}
		</div>
	);
}
