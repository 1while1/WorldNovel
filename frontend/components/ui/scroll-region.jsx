import { forwardRef } from "react";
import { cn } from "../../lib/cn.js";

export const ScrollRegion = forwardRef(function ScrollRegion(
	{
		as: Comp = "div",
		className,
		tabIndex = 0,
		role,
		"aria-label": ariaLabel,
		"aria-labelledby": ariaLabelledBy,
		...props
	},
	ref,
) {
	const hasAccessibleName = Boolean(
		ariaLabel?.trim() || ariaLabelledBy?.trim(),
	);
	const resolvedRole = role ?? (hasAccessibleName ? "region" : undefined);

	return (
		<Comp
			ref={ref}
			tabIndex={tabIndex}
			role={resolvedRole}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			{...props}
			data-slot="scroll-region"
			className={cn("scroll-region", className)}
		/>
	);
});
