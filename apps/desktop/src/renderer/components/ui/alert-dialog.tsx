import {
  AlertDialog as AlertDialogPrimitive,
  AlertDialogBackdrop as AlertDialogBackdropPrimitive,
  AlertDialogClose as AlertDialogClosePrimitive,
  AlertDialogContent as AlertDialogContentPrimitive,
  AlertDialogDescription as AlertDialogDescriptionPrimitive,
  AlertDialogTitle as AlertDialogTitlePrimitive,
  AlertDialogTrigger as AlertDialogTriggerPrimitive,
} from "@ui-sdk/react/alert-dialog";
import { type ComponentProps, type ReactNode, useEffect, useRef } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
import { cn } from "../../lib/utils.ts";
import { buttonVariants } from "./button.tsx";

// ui-sdk's parts set their own data-slot (alert-dialog-trigger,
// alert-dialog-content, ...), so only the plain elements below set one. Like
// Dialog, the content shows in the browser's top layer without a portal.
// Unlike Dialog, it has the alertdialog role, a press outside does not close
// it, and it opens with focus on its first button, Cancel.

function AlertDialog({ onOpenChange, ...props }: ComponentProps<typeof AlertDialogPrimitive>) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (onOpenChange === undefined) {
    return <AlertDialogPrimitive {...props} />;
  }
  // A pending AlertDialogAction can settle after its parent unmounts (for
  // instance, an archive or leave whose live update removes the view first).
  // Cancelling the close request keeps ui-sdk's controlled-open check from
  // warning on the unmounted dialog.
  return (
    <AlertDialogPrimitive
      {...props}
      onOpenChange={(open, details) => {
        if (!mounted.current) {
          details.cancel();
          return;
        }
        onOpenChange(open, details);
      }}
    />
  );
}

function AlertDialogTrigger(props: ComponentProps<typeof AlertDialogTriggerPrimitive>) {
  return <AlertDialogTriggerPrimitive {...props} />;
}

type AlertDialogContentProps = Omit<
  ComponentProps<typeof AlertDialogContentPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
};

function AlertDialogContent({ className, children, ...props }: AlertDialogContentProps) {
  return (
    <>
      <AlertDialogBackdropPrimitive className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50" />
      <AlertDialogContentPrimitive
        className={cn(
          noCaptureClass,
          "window-no-drag fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border bg-popover p-6 text-foreground shadow-dialog outline-hidden sm:max-w-md",
          className,
        )}
        {...props}
      >
        {children}
      </AlertDialogContentPrimitive>
    </>
  );
}

function AlertDialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn("flex flex-col gap-1.5", className)}
      {...props}
    />
  );
}

function AlertDialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: Omit<ComponentProps<typeof AlertDialogTitlePrimitive>, "className"> & { className?: string }) {
  return (
    <AlertDialogTitlePrimitive
      className={cn("text-base font-semibold wrap-anywhere", className)}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: Omit<ComponentProps<typeof AlertDialogDescriptionPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <AlertDialogDescriptionPrimitive
      className={cn("text-muted-foreground wrap-anywhere", className)}
      {...props}
    />
  );
}

type AlertDialogCloseProps = Omit<
  ComponentProps<typeof AlertDialogClosePrimitive>,
  "className" | "value"
> & {
  className?: string;
};

/**
 * The button that agrees, such as Remove. Its `action` runs first; a
 * Promise it returns keeps the dialog open, the button pending, until it
 * settles. `destructive` for one that deletes.
 */
function AlertDialogAction({
  className,
  variant = "default",
  ...props
}: AlertDialogCloseProps & { variant?: "default" | "destructive" }) {
  return (
    <AlertDialogClosePrimitive
      value="confirm"
      className={cn(buttonVariants({ variant }), className)}
      {...props}
    />
  );
}

/** The button that says no and closes the dialog. */
function AlertDialogCancel({ className, ...props }: AlertDialogCloseProps) {
  return (
    <AlertDialogClosePrimitive
      className={cn(buttonVariants({ variant: "outline" }), className)}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
};
