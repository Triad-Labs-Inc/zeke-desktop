import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Switch, TextInput, View } from "react-native";
import { roleWords } from "../lib/docsListModel.ts";
import {
  candidateKey,
  channelOfEntry,
  entryName,
  entryRoleLabel,
  entryTarget,
  isEmptyPicker,
  peopleCount,
  pickerSectionsOf,
  type PublicLinkRow,
  publicLinkRowOf,
  type ShareCandidate,
  type ShareChannel,
  shareChannelsOf,
  shareKeyOf,
  sharePeopleOf,
} from "../lib/docShareModel.ts";
import type { DocAccessEntry, DocDetails, DocRole } from "../lib/wire.ts";
import { useCurrentWorkspace, useDocServices, useWorkspace } from "../state/AppSessionProvider.tsx";
import {
  createDocShareController,
  type DocShareController,
  type DocSharePicker,
  type DocShareSnapshot,
} from "../state/docShareController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { platformFontFamilies } from "../theme/fonts.ts";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Check, ChevronsUpDown, Copy, Globe, Hash, Lock, Plus, Search } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";
import {
  DocRoleChip,
  DocRoleMenu,
  type MenuAnchor,
  measureAnchor,
  type ViewInstance,
} from "./DocRoleMenu.tsx";

/**
 * The doc's Share sheet (Paper M12, M13, M14), opened from the doc
 * header's Share. Its owner sees who has the doc, each with a role to
 * change or remove, and adds people or channels in the picker; every
 * editor turns the public link on or off and copies it. The server posts
 * the doc's card in each channel or one-to-one it is newly shared with.
 */

const setTimer = (callback: () => void, ms: number) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

const copyText = async (text: string) => {
  await Clipboard.setStringAsync(text);
};

/**
 * The sheet's controller, made once for the doc (the doc screen is keyed
 * by it): it reads the details afresh each time the sheet opens, and
 * drops everything on its way when it closes.
 */
const useDocShareController = (docId: string, visible: boolean) => {
  const docs = useDocServices();
  const [controller] = useState(() =>
    createDocShareController(docId, { docs, copy: copyText, setTimer }),
  );
  useEffect(() => (visible ? controller.start() : undefined), [controller, visible]);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { controller, snapshot };
};

export function DocShareSheet({
  docId,
  visible,
  onClose,
}: {
  readonly docId: string;
  readonly visible: boolean;
  readonly onClose: () => void;
}) {
  const { controller, snapshot } = useDocShareController(docId, visible);
  const { picker } = snapshot;
  // One sheet either way: the picker takes its place and its header words (M13).
  if (picker === null) {
    return (
      <Sheet
        visible={visible}
        title="Share"
        onClose={onClose}
        trailing={{ label: "Done", onPress: onClose }}
      >
        <ShareList controller={controller} snapshot={snapshot} />
      </Sheet>
    );
  }
  return (
    <Sheet
      visible={visible}
      title="Add to doc"
      onClose={onClose}
      // An add on its way finishes before the picker can close.
      leading={{ label: "Cancel", disabled: snapshot.busy, onPress: controller.closePicker }}
      trailing={{
        // The count keeps picks that the words hide in sight.
        label: picker.picked.length === 0 ? "Add" : `Add (${picker.picked.length})`,
        disabled: picker.picked.length === 0 || snapshot.busy,
        onPress: () => void controller.addPicked(),
      }}
    >
      <SharePicker controller={controller} snapshot={snapshot} picker={picker} />
    </Sheet>
  );
}

/** The sheet's own notices: a failure to read, an ended sheet, the last change that failed. */
function Notice({
  controller,
  snapshot,
}: {
  readonly controller: DocShareController;
  readonly snapshot: DocShareSnapshot;
}) {
  if (snapshot.problem === null) {
    return null;
  }
  if (snapshot.status === "failed") {
    return (
      <Banner
        tone="problem"
        message={snapshot.problem}
        actionLabel="Try again"
        onAction={() => void controller.refresh()}
      />
    );
  }
  if (snapshot.status === "ended") {
    return <Banner tone="problem" message={snapshot.problem} />;
  }
  return (
    <Banner
      tone="problem"
      message={snapshot.problem}
      actionLabel="Dismiss"
      onAction={controller.dismissProblem}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Who has access (M12) and the public link (M14).                     */
/* ------------------------------------------------------------------ */

function ShareList({
  controller,
  snapshot,
}: {
  readonly controller: DocShareController;
  readonly snapshot: DocShareSnapshot;
}) {
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const allowsPublicLinks = useCurrentWorkspace()?.publicDocLinksEnabled;
  const { details } = snapshot;
  if (snapshot.status === "loading") {
    return (
      <ActivityIndicator
        accessibilityLabel="Loading who has access"
        color={colors.secondary}
        style={{ marginTop: spacing.xl }}
      />
    );
  }
  if (details === null || snapshot.status === "ended") {
    return <Notice controller={controller} snapshot={snapshot} />;
  }
  const channels = shareChannelsOf(workspace.channels);
  return (
    <>
      <Notice controller={controller} snapshot={snapshot} />
      {details.isOwner ? (
        <>
          <AddButton disabled={snapshot.busy} onPress={controller.openPicker} />
          <AccessList
            details={details}
            channels={channels}
            busy={snapshot.busy}
            onRole={(entry, role) => void controller.changeRole(entry, role)}
            onRemove={(entry) => void controller.remove(entry)}
          />
        </>
      ) : null}
      <PublicLink
        row={publicLinkRowOf({ details, workspaceAllows: allowsPublicLinks })}
        pending={snapshot.pendingPublicLink}
        ready={!snapshot.busy}
        copy={snapshot.copy}
        onTurn={(enabled) => void controller.setPublicLink(enabled)}
        onCopy={() => void controller.copyLink()}
      />
    </>
  );
}

/** "Add people or channels": opens the picker (M13). */
function AddButton({
  disabled,
  onPress,
}: {
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Add people or channels"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.addButton,
        {
          gap: spacing.sm + 2,
          paddingHorizontal: spacing.md + 2,
          borderRadius: radii.lg,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.hover : colors.surface,
          opacity: disabled ? 0.6 : 1,
        },
      ]}
    >
      <Plus size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
      <AppText numberOfLines={1} style={styles.shrink}>
        Add people or channels
      </AppText>
    </Pressable>
  );
}

function AccessList({
  details,
  channels,
  busy,
  onRole,
  onRemove,
}: {
  readonly details: DocDetails;
  readonly channels: ReadonlyArray<ShareChannel>;
  readonly busy: boolean;
  readonly onRole: (entry: DocAccessEntry, role: DocRole) => void;
  readonly onRemove: (entry: DocAccessEntry) => void;
}) {
  const { colors } = useTheme();
  return (
    <View accessibilityLabel="Who has access">
      <View style={styles.row}>
        <Avatar name={details.ownerName} size={32} shape="circle" tintKey={details.ownerId} />
        <AppText numberOfLines={1} style={styles.fill}>
          {details.ownerName}
          <AppText color="secondary"> · you</AppText>
        </AppText>
        <AppText variant="callout" color="secondary" style={[styles.plain, styles.ownerWord]}>
          Owner
        </AppText>
      </View>
      {details.entries.map((entry) => (
        <EntryRow
          key={shareKeyOf(entryTarget(entry))}
          entry={entry}
          channel={channelOfEntry(entry, channels)}
          busy={busy}
          onRole={(role) => onRole(entry, role)}
          onRemove={() => onRemove(entry)}
        />
      ))}
      <View style={[styles.rule, { backgroundColor: colors.border }]} />
    </View>
  );
}

/** A person or channel with the doc, and their role, which opens the role menu. */
function EntryRow({
  entry,
  channel,
  busy,
  onRole,
  onRemove,
}: {
  readonly entry: DocAccessEntry;
  readonly channel: ShareChannel | undefined;
  readonly busy: boolean;
  readonly onRole: (role: DocRole) => void;
  readonly onRemove: () => void;
}) {
  const { colors } = useTheme();
  const trigger = useRef<ViewInstance>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <View style={styles.row}>
      {entry.kind === "user" ? (
        <Avatar name={entry.name} size={32} shape="circle" tintKey={entry.userId} />
      ) : (
        <ChannelTile isPrivate={channel?.visibility === "private"} />
      )}
      <View style={styles.fill}>
        <AppText numberOfLines={1}>{entry.name}</AppText>
        {channel === undefined ? null : (
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {peopleCount(channel.memberCount)}
          </AppText>
        )}
      </View>
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={entryRoleLabel(entry)}
        accessibilityHint="Change the role or remove access."
        accessibilityState={{ disabled: busy }}
        disabled={busy}
        onPress={() => measureAnchor(trigger.current, setAnchor)}
        style={({ pressed }) => [styles.roleButton, pressed && { opacity: 0.6 }]}
      >
        <AppText variant="callout" numberOfLines={1} style={styles.shrink}>
          {roleWords[entry.role]}
        </AppText>
        <ChevronsUpDown size={14} color={colors.secondary} strokeWidth={iconStroke.strong} />
      </Pressable>
      <DocRoleMenu
        anchor={anchor}
        role={entry.role}
        onRole={onRole}
        onRemove={onRemove}
        removeLabel={`Remove ${entryName(entry)}`}
        onClose={() => setAnchor(null)}
      />
    </View>
  );
}

function ChannelTile({ isPrivate }: { readonly isPrivate: boolean }) {
  const { colors, radii } = useTheme();
  const Glyph = isPrivate ? Lock : Hash;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.tile, { borderRadius: radii.md, backgroundColor: colors.surfaceMuted }]}
    >
      <Glyph size={16} color={colors.secondary} strokeWidth={iconStroke.strong} />
    </View>
  );
}

/**
 * The public link (M12, M14): a switch; once on, its address and Copy
 * link. With public links turned off for the workspace there is no
 * switch, only one line saying so.
 */
function PublicLink({
  row,
  pending,
  ready,
  copy,
  onTurn,
  onCopy,
}: {
  readonly row: PublicLinkRow;
  /** The switch as the person turned it, while the server has not answered. */
  readonly pending: boolean | null;
  readonly ready: boolean;
  readonly copy: DocShareSnapshot["copy"];
  readonly onTurn: (enabled: boolean) => void;
  readonly onCopy: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const on = pending ?? row.kind === "on";
  const note = row.kind === "on" ? null : row.note;
  const copyWords =
    copy === "copied" ? "Copied" : copy === "failed" ? "Could not copy" : "Copy link";
  const label = (
    <>
      <View style={styles.tile}>
        <Globe size={20} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.fill}>
        <AppText>Public link</AppText>
        {note === null ? null : (
          <AppText variant="footnote" color="secondary">
            {note}
          </AppText>
        )}
      </View>
    </>
  );
  return (
    <View>
      {row.kind === "disabled" ? (
        <View accessible accessibilityLabel={`Public link. ${row.note}`} style={styles.linkRow}>
          {label}
        </View>
      ) : (
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="Public link"
          accessibilityHint={
            on ? "Anyone with the link can read the latest version." : (note ?? undefined)
          }
          accessibilityState={{ checked: on, disabled: !ready }}
          disabled={!ready}
          onPress={() => onTurn(!on)}
          style={styles.linkRow}
        >
          {label}
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <Switch
              value={on}
              disabled={!ready}
              onValueChange={onTurn}
              trackColor={{ false: colors.controlBorder, true: colors.action }}
              ios_backgroundColor={colors.controlBorder}
              thumbColor={colors.onAction}
            />
          </View>
        </Pressable>
      )}
      {row.kind === "on" ? (
        <View style={[styles.linkAddress, { gap: spacing.sm + 2 }]}>
          <View
            accessible
            accessibilityLabel={`Public link address, ${row.shown}`}
            style={[
              styles.address,
              {
                borderRadius: radii.md,
                borderColor: colors.border,
                backgroundColor: colors.surface,
                paddingHorizontal: spacing.md,
              },
            ]}
          >
            <AppText
              variant="footnote"
              color="secondary"
              numberOfLines={1}
              maxFontSizeMultiplier={1.4}
              style={styles.mono}
            >
              {row.shown}
            </AppText>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copyWords}
            onPress={onCopy}
            style={({ pressed }) => [
              styles.copyButton,
              {
                borderRadius: radii.md,
                backgroundColor: colors.action,
                paddingHorizontal: spacing.md,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Copy size={15} color={colors.onAction} strokeWidth={iconStroke.strong} />
            <AppText
              variant="callout"
              numberOfLines={1}
              maxFontSizeMultiplier={1.4}
              style={[styles.strong, { color: colors.onAction }]}
            >
              {copyWords}
            </AppText>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* The picker (M13).                                                   */
/* ------------------------------------------------------------------ */

function SharePicker({
  controller,
  snapshot,
  picker,
}: {
  readonly controller: DocShareController;
  readonly snapshot: DocShareSnapshot;
  readonly picker: DocSharePicker;
}) {
  const { colors, radii, spacing, typography } = useTheme();
  const { workspace } = useWorkspace();
  const viewerId = useDocServices().viewerId();
  // The people list changes rarely; a guest whose access ended a moment ago is no harm.
  const [now] = useState(Date.now);
  const sections = pickerSectionsOf({
    query: picker.query,
    people: sharePeopleOf(workspace.members, viewerId, now),
    channels: shareChannelsOf(workspace.channels),
    slackPeople: picker.slackPeople,
    entries: snapshot.details?.entries ?? [],
  });
  const picked = new Set(picker.picked.map(candidateKey));
  const toggle = (candidate: ShareCandidate) => controller.togglePick(candidate);
  return (
    <>
      <View style={[styles.searchRow, { gap: spacing.sm }]}>
        <View
          style={[
            styles.search,
            {
              borderRadius: radii.lg,
              backgroundColor: colors.surfaceMuted,
              paddingHorizontal: spacing.md,
              gap: spacing.sm,
            },
          ]}
        >
          <Search size={17} color={colors.secondary} strokeWidth={iconStroke.strong} />
          <TextInput
            accessibilityLabel="Add a person or a channel"
            value={picker.query}
            onChangeText={controller.setQuery}
            // The picker holds still while an add is with the server.
            editable={!snapshot.busy}
            placeholder="Search people and channels"
            placeholderTextColor={colors.secondary}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            returnKeyType="search"
            style={[typography.body, styles.searchInput, { color: colors.onSurface }]}
          />
        </View>
        <DocRoleChip
          role={picker.role}
          onRole={controller.setPickerRole}
          accessibilityHint="Choose what the people and channels you add can do."
          disabled={snapshot.busy}
        />
      </View>
      {/* Full width, past the sheet's side padding (M13). */}
      <View
        style={[styles.rule, { backgroundColor: colors.border, marginHorizontal: -spacing.lg }]}
      />
      <Notice controller={controller} snapshot={snapshot} />
      {isEmptyPicker(sections) ? (
        <AppText variant="footnote" color="secondary">
          {picker.query.trim() === "" ? "Nobody else to add yet." : "No one matches that."}
        </AppText>
      ) : (
        <View>
          {sections.people.length === 0 ? null : (
            <>
              <SectionLabel label="People" />
              {sections.people.map((candidate) => (
                <PickerRow
                  key={candidateKey(candidate)}
                  candidate={candidate}
                  picked={picked.has(candidateKey(candidate))}
                  busy={snapshot.busy}
                  onPress={toggle}
                />
              ))}
            </>
          )}
          {sections.channels.length === 0 ? null : (
            <>
              <SectionLabel label="Channels" />
              {sections.channels.map((candidate) => (
                <PickerRow
                  key={candidateKey(candidate)}
                  candidate={candidate}
                  picked={picked.has(candidateKey(candidate))}
                  busy={snapshot.busy}
                  onPress={toggle}
                />
              ))}
            </>
          )}
        </View>
      )}
    </>
  );
}

function SectionLabel({ label }: { readonly label: string }) {
  return (
    <AppText
      variant="caption"
      color="secondary"
      accessibilityRole="header"
      style={styles.sectionLabel}
    >
      {label.toUpperCase()}
    </AppText>
  );
}

/** A person, a channel, or someone only on Slack (greyed, never picked). */
function PickerRow({
  candidate,
  picked,
  busy,
  onPress,
}: {
  readonly candidate: ShareCandidate;
  readonly picked: boolean;
  /** An add is with the server: picks hold still until it answers. */
  readonly busy: boolean;
  readonly onPress: (candidate: ShareCandidate) => void;
}) {
  const { colors } = useTheme();
  const slack = candidate.kind === "slack";
  const detail =
    candidate.kind === "channel"
      ? peopleCount(candidate.memberCount)
      : slack
        ? "Only on Slack"
        : null;
  const name = entryName(candidate);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={detail === null ? name : `${name}, ${detail}`}
      accessibilityState={{ checked: picked, disabled: slack || busy }}
      {...(slack
        ? { accessibilityHint: "Only people in Zeke can open docs. Use the public link instead." }
        : {})}
      disabled={slack || busy}
      onPress={() => onPress(candidate)}
      style={({ pressed }) => [
        styles.row,
        slack && styles.greyed,
        pressed && { backgroundColor: colors.hover },
      ]}
    >
      {candidate.kind === "channel" ? (
        <ChannelTile isPrivate={candidate.visibility === "private"} />
      ) : (
        <Avatar
          name={candidate.name}
          size={32}
          shape="circle"
          tintKey={candidate.kind === "user" ? candidate.userId : null}
        />
      )}
      <View style={styles.fill}>
        <AppText numberOfLines={1}>{candidate.name}</AppText>
        {detail === null ? null : (
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {detail}
          </AppText>
        )}
      </View>
      <View style={styles.checkSlot}>{picked ? <PickedCheck /> : null}</View>
    </Pressable>
  );
}

function PickedCheck() {
  const { colors } = useTheme();
  return <Check size={20} color={colors.onSurface} strokeWidth={2.2} />;
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  plain: { fontWeight: "400" },
  strong: { fontWeight: "600" },
  addButton: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 46,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  row: { flexDirection: "row", alignItems: "center", minHeight: 56, gap: 12 },
  ownerWord: { paddingRight: 18 },
  roleButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
    minHeight: 44,
    maxWidth: 150,
    flexShrink: 0,
  },
  tile: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  rule: { height: StyleSheet.hairlineWidth, marginTop: 4 },
  linkRow: { flexDirection: "row", alignItems: "center", minHeight: 60, gap: 12 },
  linkAddress: { flexDirection: "row", alignItems: "center", paddingLeft: 44 },
  address: {
    flex: 1,
    minWidth: 0,
    minHeight: 40,
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  mono: { fontFamily: platformFontFamilies.mono },
  copyButton: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 },
  searchRow: { flexDirection: "row", alignItems: "center" },
  search: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", minHeight: 44 },
  searchInput: { flex: 1, minWidth: 0, paddingVertical: 10 },
  sectionLabel: { paddingTop: 12, paddingBottom: 6, letterSpacing: 0.7 },
  greyed: { opacity: 0.45 },
  checkSlot: { width: 24, alignItems: "center" },
});
