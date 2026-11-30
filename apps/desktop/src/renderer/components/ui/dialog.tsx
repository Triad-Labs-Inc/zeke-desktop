import {
  Dialog as DialogPrimitive,
  DialogBackdrop as DialogBackdropPrimitive,
  DialogClose as DialogClosePrimitive,
  DialogContent as DialogContentPrimitive,
  DialogDescription as DialogDescriptionPrimitive,
  DialogTitle as DialogTitlePrimitive,
  DialogTrigger as DialogTriggerPrimitive,
} from "@ui-sdk/react/dialog";
import { XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { buttonVariants } from "./button.tsx";

// ui-sdk's parts set their own data-slot (dialog-trigger, dialog-content,
// dialog-title, ...), so only the plain elements below set one. ui-sdk shows
// the content and backdrop in the browser's top layer, so no portal is needed.

function Dialog(props: ComponentProps<typeof DialogPrimitive>) {
  return <DialogPrimitive {...props} />;
}

function DialogTrigger(props: ComponentProps<typeof DialogTriggerPrimitive>) {
  return <DialogTriggerPrimitive {...props} />;
}

function DialogClose(props: ComponentProps<typeof DialogClosePrimitive>) {
  return <DialogClosePrimitive {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: Omit<ComponentProps<typeof DialogBackdropPrimitive>, "className"> & { className?: string }) {
  return (
    <DialogBackdropPrimitive
      className={cn("fixed inset-0 z-50 bg-black/20 dark:bg-black/50", className)}
      {...props}
    />
  );
}

type DialogContentProps = Omit<
  ComponentProps<typeof DialogContentPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
  showCloseButton?: boolean;
  /**
   * `centered` (the default): a box in the middle of the window over a dim
   * backdrop. `window`: the content covers the whole window itself, with
   * no box, border or padding of its own and no backdrop (a picture
   * opened large); it brings its own close button.
   */
  layout?: "centered" | "window";
};

function DialogContent({
  className,
  children,
  showCloseButton = true,
  layout = "centered",
  ...props
}: DialogContentProps) {
  return (
    <>
      {layout === "centered" ? <DialogOverlay /> : null}
      <DialogContentPrimitive
        className={cn(
          layout === "centered"
            ? "window-no-drag fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border bg-background p-6 text-foreground sm:max-w-lg"
            : "window-no-drag fixed inset-0 z-50 flex h-full max-h-none w-full max-w-none flex-col bg-background text-foreground",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton ? (
          <DialogClosePrimitive
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "absolute top-3 right-3",
            )}
          >
            <XIcon aria-hidden="true" />
            <span className="sr-only">Close</span>
          </DialogClosePrimitive>
        ) : null}
      </DialogContentPrimitive>
    </>
  );
}

function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div data-slot="dialog-header" className={cn("flex flex-col gap-1.5", className)} {...props} />
  );
}

function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: Omit<ComponentProps<typeof DialogTitlePrimitive>, "className"> & { className?: string }) {
  return (
    <DialogTitlePrimitive
      className={cn("font-display text-base/5 font-bold", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: Omit<ComponentProps<typeof DialogDescriptionPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <DialogDescriptionPrimitive className={cn("text-muted-foreground", className)} {...props} />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogTitle,
  DialogTrigger,
};
