import type { DocKind } from "@zeke/shared/docRules";
import { useRef } from "react";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { KindTile } from "../ui/KindTile.tsx";
import { type SheetAction, SheetActions } from "../ui/SheetActions.tsx";

const kinds: ReadonlyArray<{ readonly kind: DocKind; readonly label: string }> = [
  { kind: "doc", label: "New doc" },
  { kind: "slides", label: "New slides" },
  { kind: "sheets", label: "New sheet" },
  { kind: "whiteboard", label: "New whiteboard" },
];

/**
 * What + offers: a document of each kind, then `actions` (a Space, a
 * folder). Each runs once the sheet has closed, since a prompt or another
 * sheet cannot open over it.
 */
export function NewSheet({
  visible,
  title,
  actions = [],
  onNew,
  onClose,
}: {
  readonly visible: boolean;
  readonly title: string;
  readonly actions?: ReadonlyArray<SheetAction>;
  readonly onNew: (kind: DocKind) => void;
  readonly onClose: () => void;
}) {
  const afterClose = useRef<(() => void) | null>(null);
  const closeThen = (then: () => void) => () => {
    afterClose.current = then;
    onClose();
  };
  return (
    <CompactSheet
      visible={visible}
      title={title}
      onClose={() => {
        afterClose.current = null;
        onClose();
      }}
      onDismiss={() => {
        const then = afterClose.current;
        afterClose.current = null;
        then?.();
      }}
    >
      <SheetActions
        actions={kinds.map(({ kind, label }) => ({
          key: kind,
          label,
          leading: <KindTile kind={kind} size={28} />,
          onPress: closeThen(() => onNew(kind)),
        }))}
      />
      <SheetActions
        actions={actions.map((action) => ({ ...action, onPress: closeThen(action.onPress) }))}
      />
    </CompactSheet>
  );
}
