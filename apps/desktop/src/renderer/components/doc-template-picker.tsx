import {
  BookOpenIcon,
  CalendarIcon,
  ClipboardListIcon,
  CompassIcon,
  FileTextIcon,
  UsersIcon,
} from "lucide-react";
import { type DocTemplate, type DocTemplateId, docTemplates } from "../lib/docTemplates.ts";
import { cn } from "../lib/utils.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";

export function TemplateIcon({ id, className }: { id: DocTemplateId; className?: string }) {
  const iconClass = cn("size-5 shrink-0", className);
  switch (id) {
    case "meeting-notes":
      return <FileTextIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
    case "project-brief":
      return <ClipboardListIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
    case "product-spec":
      return <CompassIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
    case "sop-runbook":
      return <BookOpenIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
    case "weekly-update":
      return <CalendarIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
    case "one-on-one-notes":
    default:
      return <UsersIcon aria-hidden="true" strokeWidth={1.75} className={iconClass} />;
  }
}

/**
 * Modal picker for the six built-in starter templates, used from sidebar
 * menus, Space creation, and the editor `/template` slash command.
 */
export function TemplatePickerDialog({
  open,
  title = "Start from a template",
  description = "Choose a structured starting point for your document.",
  disabled = false,
  onSelect,
  onClose,
}: {
  open: boolean;
  title?: string;
  description?: string;
  disabled?: boolean;
  onSelect: (template: DocTemplate) => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3 pt-1 sm:grid-cols-3">
          {docTemplates.map((template) => (
            <button
              key={template.id}
              type="button"
              disabled={disabled}
              onClick={() => {
                onSelect(template);
                onClose();
              }}
              className={cn(
                "group flex flex-col items-start gap-1.5 rounded-lg border border-border bg-background p-3.5 text-left transition-colors",
                "hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60",
              )}
            >
              <TemplateIcon
                id={template.id}
                className="mb-1 text-muted-foreground transition-colors group-hover:text-foreground"
              />
              <span className="text-sm/5 font-semibold text-foreground">{template.title}</span>
              <span className="line-clamp-2 text-xs/4 text-muted-foreground">
                {template.description}
              </span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
