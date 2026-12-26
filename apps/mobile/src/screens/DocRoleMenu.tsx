import { type ComponentRef, useRef, useState } from "react";
import { Modal, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { roleWords } from "../lib/docsListModel.ts";
import { shareRoles } from "../lib/docShareModel.ts";
import type { DocRole } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Check, ChevronsUpDown } from "../ui/icons.ts";

/** Where on the screen the button that opened a menu is, from `measureInWindow`. */
export interface MenuAnchor {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A mounted `View`, as a ref holds it. */
export type ViewInstance = ComponentRef<typeof View>;

/** Measures `view` on the screen, for a menu to open under it. */
export const measureAnchor = (view: ViewInstance | null, then: (anchor: MenuAnchor) => void) => {
  view?.measureInWindow((x, y, width, height) => then({ x, y, width, height }));
};

const menuWidth = 224;
const rowHeight = 44;
/** The space kept between the menu and the screen's edges. */
const edge = 8;
const separatorHeight = 8;

/**
 * The role menu of an access list row or of the picker (Paper M12): Can
 * edit, Can comment, Can view with the current one ticked, then, for a
 * row, Remove in red. It opens under the button that opened it, at its
 * right edge, or above it when there is no room below; a tap outside
 * closes it.
 */
export function DocRoleMenu({
  anchor,
  role,
  onRole,
  onRemove,
  removeLabel = "Remove",
  onClose,
}: {
  /** The button that opened it; `null` hides the menu. */
  readonly anchor: MenuAnchor | null;
  readonly role: DocRole;
  readonly onRole: (role: DocRole) => void;
  /** Remove, for an access list row; none in the picker. */
  readonly onRemove?: () => void;
  /** What VoiceOver reads for Remove: "Remove Priya Raman". */
  readonly removeLabel?: string;
  readonly onClose: () => void;
}) {
  const { colors, radii, scheme } = useTheme();
  const window = useWindowDimensions();
  const rows = shareRoles.length + (onRemove === undefined ? 0 : 1);
  const height = rows * rowHeight + (onRemove === undefined ? 0 : separatorHeight);
  const right = anchor === null ? edge : Math.max(edge, window.width - (anchor.x + anchor.width));
  const below = anchor === null ? 0 : anchor.y + anchor.height + 4;
  const fitsBelow = below + height <= window.height - edge * 4;
  const place = fitsBelow
    ? { top: below }
    : { bottom: Math.max(edge, window.height - (anchor?.y ?? 0) + 4) };
  const pick = (next: DocRole) => {
    onClose();
    if (next !== role) {
      onRole(next);
    }
  };
  return (
    <Modal visible={anchor !== null} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close menu"
        onPress={onClose}
        style={StyleSheet.absoluteFill}
      />
      <View
        accessibilityViewIsModal
        style={[
          styles.menu,
          place,
          {
            right,
            width: Math.min(menuWidth, window.width - edge * 2),
            borderRadius: radii.lg + 2,
            backgroundColor: colors.popover,
            borderColor: colors.popoverBorder,
            shadowOpacity: scheme === "dark" ? 0.5 : 0.14,
          },
        ]}
      >
        {shareRoles.map((each, index) => {
          const selected = each === role;
          return (
            <Pressable
              key={each}
              accessibilityRole="menuitem"
              accessibilityLabel={roleWords[each]}
              accessibilityState={{ selected }}
              onPress={() => pick(each)}
              style={({ pressed }) => [
                styles.row,
                index > 0 && { borderTopWidth: StyleSheet.hairlineWidth },
                { borderTopColor: colors.popoverBorder },
                pressed && { backgroundColor: colors.popoverSelected },
              ]}
            >
              <View style={styles.tick}>
                {selected ? (
                  <Check size={16} color={colors.onSurface} strokeWidth={iconStroke.strong} />
                ) : null}
              </View>
              <AppText
                numberOfLines={1}
                maxFontSizeMultiplier={1.6}
                style={[styles.label, selected && styles.strong]}
              >
                {roleWords[each]}
              </AppText>
            </Pressable>
          );
        })}
        {onRemove === undefined ? null : (
          <>
            <View style={[styles.separator, { backgroundColor: colors.popoverBorder }]} />
            <Pressable
              accessibilityRole="menuitem"
              accessibilityLabel={removeLabel}
              onPress={() => {
                onClose();
                onRemove();
              }}
              style={({ pressed }) => [
                styles.row,
                pressed && { backgroundColor: colors.popoverSelected },
              ]}
            >
              <View style={styles.tick} />
              <AppText
                color="removed"
                numberOfLines={1}
                maxFontSizeMultiplier={1.6}
                style={styles.label}
              >
                Remove
              </AppText>
            </Pressable>
          </>
        )}
      </View>
    </Modal>
  );
}

/**
 * The role chip of the picker and of "Share a doc" (Paper M13, M16): the
 * role new entries get, which opens the role menu under it.
 */
export function DocRoleChip({
  role,
  onRole,
  accessibilityHint,
  disabled = false,
}: {
  readonly role: DocRole;
  readonly onRole: (role: DocRole) => void;
  readonly accessibilityHint: string;
  readonly disabled?: boolean;
}) {
  const { colors, radii, spacing } = useTheme();
  const trigger = useRef<ViewInstance>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <>
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={`Role, ${roleWords[role]}`}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => measureAnchor(trigger.current, setAnchor)}
        style={({ pressed }) => [
          styles.chip,
          {
            borderRadius: radii.lg,
            borderColor: colors.border,
            paddingHorizontal: spacing.sm + 2,
            backgroundColor: pressed ? colors.popoverSelected : "transparent",
            opacity: disabled ? 0.6 : 1,
          },
        ]}
      >
        <AppText variant="callout" numberOfLines={1} maxFontSizeMultiplier={1.4}>
          {roleWords[role]}
        </AppText>
        <ChevronsUpDown size={14} color={colors.secondary} strokeWidth={iconStroke.strong} />
      </Pressable>
      <DocRoleMenu anchor={anchor} role={role} onRole={onRole} onClose={() => setAnchor(null)} />
    </>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
    flexShrink: 0,
  },
  menu: {
    position: "absolute",
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000000",
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  row: { flexDirection: "row", alignItems: "center", minHeight: rowHeight, paddingRight: 16 },
  tick: { width: 40, alignItems: "center" },
  label: { flexShrink: 1 },
  strong: { fontWeight: "600" },
  separator: { height: separatorHeight },
});
