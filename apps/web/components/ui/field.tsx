import { forwardRef, useId } from "react";

import { cn, focusRing } from "./cn";

export interface FieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  /** Text before the input, e.g. "$". */
  prefix?: string;
  /** Text after the input, e.g. "USDC". */
  suffix?: React.ReactNode;
  labelAction?: React.ReactNode;
  /** Shown after the label (an `Info` button); kept outside the <label>. */
  info?: React.ReactNode;
}

export const Field = forwardRef<HTMLInputElement, FieldProps>(
  ({ label, hint, error, prefix, suffix, labelAction, info, className, id, ...props }, ref) => {
    const generated = useId();
    const inputId = id ?? generated;
    const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;
    return (
      <div className={cn("flex flex-col gap-1.5", className)}>
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1">
            <label htmlFor={inputId} className="text-sm font-medium">
              {label}
            </label>
            {info}
          </span>
          {labelAction}
        </div>
        <div
          className={cn(
            "flex h-11 items-center gap-2 rounded-md border bg-background px-3",
            "focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background",
            error ? "border-destructive" : "border-input",
          )}
        >
          {prefix && <span className="text-sm text-muted-foreground">{prefix}</span>}
          <input
            ref={ref}
            id={inputId}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            className="h-full min-w-0 flex-1 bg-transparent font-mono text-base tabular-nums outline-none placeholder:text-muted-foreground"
            {...props}
          />
          {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
        </div>
        {error ? (
          <p id={`${inputId}-error`} className="text-xs text-destructive">
            {error}
          </p>
        ) : hint ? (
          <p id={`${inputId}-hint`} className="text-xs text-muted-foreground">
            {hint}
          </p>
        ) : null}
      </div>
    );
  },
);
Field.displayName = "Field";

export { focusRing };
