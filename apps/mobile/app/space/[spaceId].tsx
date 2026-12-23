import type { DocKind } from "@zeke/shared/docRules";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { sharePeopleOf } from "../../src/lib/docShareModel.ts";
import {
  changedAgo,
  type DocKindFilter,
  docKindFilters,
  docsOfKind,
  docTitleOf,
  hasDocActions,
  memberCountLabel,
  mergedSpaceDocs,
  roleWords,
} from "../../src/lib/docsListModel.ts";
import type { DocRole, SpaceMember } from "../../src/lib/wire.ts";
import { useDocActions } from "../../src/screens/useDocActions.ts";
import {
  useDocsList,
  useSpaces,
  useWorkspace,
  useWorkspaceRole,
} from "../../src/state/AppSessionProvider.tsx";
import type { ActionResult } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { askForText, confirmDestructive, showActionMenu } from "../../src/ui/actionMenu.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { CompactSheet } from "../../src/ui/CompactSheet.tsx";
import { DocKindRow, DocsQuietLine } from "../../src/ui/DocListRows.tsx";
import { FilterPills } from "../../src/ui/FilterPills.tsx";
import {
  ChevronLeft,
  Ellipsis,
  Info,
  LogOut,
  Pencil,
  Plus,
  Trash2,
  Users,
} from "../../src/ui/icons.ts";
import { KindTile } from "../../src/ui/KindTile.tsx";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { type SheetAction, SheetActions } from "../../src/ui/SheetActions.tsx";
import { SmallButton } from "../../src/ui/SmallButton.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/** The sheet open over a Space's home, if any. */
type SpaceSheet = "options" | "members" | "new" | null;

const roleChoices: ReadonlyArray<DocRole> = ["edit", "comment", "view"];

/**
 * One Space's home: its name and who is in it, its description, the
 * kind pills, and its docs, decks, sheets and whiteboards, newest change first. An
 * editor makes a new one here (`+ New`); `···` shows the Space's details
 * and members, and renames, leaves or deletes it for who may. The root
 * layout's guard keeps this route to a signed-in person in a workspace.
 */
export default function SpaceScreen() {
  const { spaceId } = useLocalSearchParams<{ spaceId: string }>();
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { docsList, actions: docsActions } = useDocsList();
  const { spaces, actions } = useSpaces();
  const { workspace } = useWorkspace();
  const role = useWorkspaceRole();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [filter, setFilter] = useState<DocKindFilter>("all");
  const [sheet, setSheet] = useState<SpaceSheet>(null);
  /** What runs once the open sheet has closed: a prompt or another sheet opens then. */
  const afterSheet = useRef<(() => void) | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    void actions.openHome(spaceId);
  }, [actions, spaceId]);

  // A doc screen closing may have sent, or kept, edits: the quiet dots follow.
  useFocusEffect(
    useCallback(() => {
      void docsActions.refreshUnsent();
    }, [docsActions]),
  );

  const home = spaces.homes[spaceId];
  const listed = spaces.spaces.find(({ id }) => id === spaceId);
  const details = home?.details ?? null;
  const space = details ?? listed ?? null;
  const missing = home?.missing === true && listed === undefined;
  const canEdit = space?.role === "edit";
  const viewerId = workspace.accountId ?? "";
  const docs = useMemo(
    () => docsOfKind(mergedSpaceDocs(docsList.docs, home?.docs ?? undefined, spaceId), filter),
    [docsList.docs, home?.docs, spaceId, filter],
  );
  const unsent = new Set(docsList.unsentDocIds);

  const leave = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/docs");
    }
  };

  const report = async (result: Promise<ActionResult<unknown>>) => {
    const done = await result;
    setProblem(done.ok ? null : done.problem);
    return done.ok;
  };

  /** Closes the open sheet, then runs `then` once it is gone. */
  const fromSheet = (then: () => void) => {
    afterSheet.current = then;
    setSheet(null);
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void Promise.all([actions.openHome(spaceId), docsActions.refresh()]).finally(() =>
      setRefreshing(false),
    );
  };

  const addableMembers = useMemo(() => {
    if (!canEdit || details === null) return [];
    const inSpace = new Set(details.members.map(({ userId }) => userId));
    // Matches `DocShareSheet` and desktop `SpaceMembersDialog`: workspace members
    // already reflect the server's guest visibility rule; exclude only expired guests.
    return sharePeopleOf(workspace.members, viewerId, now)
      .filter((person) => !person.accessEnded && !inSpace.has(person.userId))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
          a.userId.localeCompare(b.userId),
      );
  }, [canEdit, details, workspace.members, viewerId, now]);

  if (missing || space === null) {
    const loadProblem = home?.problem ?? null;
    return (
      <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
        <View style={[styles.header, { paddingHorizontal: spacing.gutter }]}>
          <RoundIconButton accessibilityLabel="Back" onPress={leave}>
            <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        </View>
        <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
          <AppText variant="headline" align="center">
            {missing
              ? "This space isn't available"
              : loadProblem !== null
                ? "Couldn't open space"
                : "Opening space…"}
          </AppText>
          {missing ? (
            <AppText color="secondary" align="center">
              It was deleted, or you're no longer in it.
            </AppText>
          ) : loadProblem !== null ? (
            <>
              <AppText color="secondary" align="center">
                {loadProblem}
              </AppText>
              <SmallButton
                label="Try again"
                onPress={() => {
                  void actions.openHome(spaceId);
                }}
              />
            </>
          ) : null}
        </View>
      </SafeAreaView>
    );
  }

  const rename = () =>
    askForText({
      title: "Rename space",
      value: space.name,
      submitLabel: "Rename",
      onSubmit: (name) => {
        void report(actions.renameSpace(spaceId, name));
      },
    });

  const describe = () =>
    askForText({
      title: "Description",
      message: "What this space is for. Leave it empty for none.",
      value: space.description ?? "",
      submitLabel: "Save",
      onSubmit: (description) => {
        void report(actions.describeSpace(spaceId, description));
      },
    });

  const leaveSpace = () =>
    confirmDestructive({
      title: `Leave “${space.name}”?`,
      message:
        "Its docs, decks, sheets and whiteboards are no longer yours to open, unless you made them.",
      confirmLabel: "Leave space",
      onConfirm: () => {
        void report(actions.leaveSpace(spaceId)).then((left) => {
          if (left) leave();
        });
      },
    });

  const deleteSpace = () =>
    confirmDestructive({
      title: `Delete “${space.name}”?`,
      message:
        "The space goes for everyone in it. Its docs, decks, sheets and whiteboards become Private to whoever made each.",
      confirmLabel: "Delete space",
      onConfirm: () => {
        void report(actions.deleteSpace(spaceId)).then((deleted) => {
          if (deleted) leave();
        });
      },
    });

  const memberActions = (member: SpaceMember) => {
    if (!canEdit || member.userId === viewerId) return;
    showActionMenu(member.name, [
      ...roleChoices
        .filter((choice) => choice !== member.role)
        .map((choice) => ({
          label: roleWords[choice],
          onPress: () => {
            void report(actions.setMemberRole(spaceId, member.userId, choice));
          },
        })),
      {
        label: "Remove from space",
        destructive: true,
        onPress: () => {
          void report(actions.removeMember(spaceId, member.userId));
        },
      },
    ]);
  };

  const optionActions: ReadonlyArray<SheetAction> = [
    {
      key: "members",
      label: "Members",
      Glyph: Users,
      onPress: () => fromSheet(() => setSheet("members")),
    },
    ...(canEdit
      ? [
          { key: "rename", label: "Rename", Glyph: Pencil, onPress: () => fromSheet(rename) },
          {
            key: "describe",
            label: "Edit description",
            Glyph: Info,
            onPress: () => fromSheet(describe),
          },
        ]
      : []),
    {
      key: "leave",
      label: "Leave space",
      Glyph: LogOut,
      destructive: true,
      onPress: () => fromSheet(leaveSpace),
    },
    ...(space.canDelete
      ? [
          {
            key: "delete",
            label: "Delete space",
            Glyph: Trash2,
            destructive: true,
            onPress: () => fromSheet(deleteSpace),
          },
        ]
      : []),
  ];

  const newKind = (kind: DocKind) => () =>
    fromSheet(() => void docActions.newSpaceDoc(spaceId, kind));

  const shownProblem = problem ?? docActions.problem ?? home?.problem ?? null;

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter, gap: spacing.sm }]}>
        <RoundIconButton accessibilityLabel="Back" onPress={leave}>
          <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
        <View style={styles.headerTitle} accessible accessibilityRole="header">
          <AppText variant="headline" align="center" numberOfLines={1}>
            {space.name}
          </AppText>
          <AppText variant="footnote" color="secondary" align="center" numberOfLines={1}>
            {memberCountLabel(space.memberCount)}
          </AppText>
        </View>
        <RoundIconButton
          accessibilityLabel="Space options"
          accessibilityHint="Details, members, and leaving or deleting the space"
          onPress={() => setSheet("options")}
        >
          <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
      </View>

      {shownProblem === null ? null : (
        <View style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm }}>
          <Banner
            tone="problem"
            message={shownProblem}
            actionLabel="Dismiss"
            onAction={() => {
              setProblem(null);
              docActions.dismissProblem();
            }}
          />
        </View>
      )}

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{ paddingBottom: insets.bottom + spacing.xl }}
      >
        {space.description === null ? null : (
          <AppText
            color="secondary"
            style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.md }}
          >
            {space.description}
          </AppText>
        )}
        <FilterPills
          accessibilityLabel="Kinds"
          pills={docKindFilters.map((pill) => ({
            key: pill.filter,
            label: pill.label,
            selected: filter === pill.filter,
            onPress: () => setFilter(pill.filter),
            ...(pill.filter === "slides"
              ? { dotColor: colors.slides }
              : pill.filter === "sheets"
                ? { dotColor: colors.sheets }
                : pill.filter === "whiteboard"
                  ? { dotColor: colors.whiteboard }
                  : {}),
          }))}
        />
        {canEdit ? (
          <View style={{ paddingHorizontal: spacing.gutter, paddingTop: spacing.sm }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New"
              accessibilityHint="Makes a doc, slides, a sheet or a whiteboard in this space"
              onPress={() => setSheet("new")}
              style={({ pressed }) => [
                styles.newBar,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : colors.surface,
                  gap: spacing.sm,
                },
              ]}
            >
              <Plus size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
              <AppText style={styles.strong}>New</AppText>
            </Pressable>
          </View>
        ) : null}
        <View style={{ paddingTop: spacing.sm }}>
          {docs.length === 0 ? (
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
              <AppText color="secondary" align="center">
                {filter === "all"
                  ? "Nothing in this space yet."
                  : "Nothing of this kind in this space yet."}
              </AppText>
              {canEdit ? <SmallButton label="New" onPress={() => setSheet("new")} /> : null}
            </View>
          ) : (
            docs.map((doc) => {
              const edited = Date.parse(doc.editedAt);
              return (
                <DocKindRow
                  key={doc.id}
                  title={docTitleOf(doc.title)}
                  kind={doc.kind}
                  detail={[
                    doc.isOwner ? "You" : doc.ownerName,
                    Number.isNaN(edited) ? null : `Changed ${changedAgo(edited, now)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  unsent={unsent.has(doc.id)}
                  onPress={() => docActions.openDoc(doc.id)}
                  {...(hasDocActions(doc, role)
                    ? { onLongPress: () => docActions.showDocMenu(doc) }
                    : {})}
                />
              );
            })
          )}
        </View>
      </ScrollView>

      <CompactSheet
        visible={sheet === "options"}
        title={space.name}
        subtitle={`${roleWords[space.role]} · ${memberCountLabel(space.memberCount)}`}
        onClose={() => {
          afterSheet.current = null;
          setSheet(null);
        }}
        onDismiss={() => {
          const next = afterSheet.current;
          afterSheet.current = null;
          next?.();
        }}
      >
        {space.description === null ? null : (
          <AppText variant="footnote" color="secondary" align="center">
            {space.description}
          </AppText>
        )}
        <SheetActions actions={optionActions} />
      </CompactSheet>

      <CompactSheet
        visible={sheet === "members"}
        title="Members"
        subtitle={
          canEdit ? "Tap someone to add or change their role." : memberCountLabel(space.memberCount)
        }
        onClose={() => setSheet(null)}
      >
        {details === null ? (
          <DocsQuietLine>Members show once the space loads.</DocsQuietLine>
        ) : (
          <>
            <View style={[styles.members, { borderColor: colors.border }]}>
              {details.members.map((member, index) => (
                <Pressable
                  key={member.userId}
                  accessibilityRole={canEdit && member.userId !== viewerId ? "button" : "text"}
                  accessibilityLabel={`${member.name}, ${roleWords[member.role]}`}
                  disabled={!canEdit || member.userId === viewerId}
                  onPress={() => memberActions(member)}
                  style={({ pressed }) => [
                    styles.member,
                    {
                      paddingHorizontal: spacing.lg,
                      gap: spacing.md,
                      borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: colors.border,
                      backgroundColor: pressed ? colors.hover : "transparent",
                    },
                  ]}
                >
                  <Avatar name={member.name} tintKey={member.userId} size={32} shape="circle" />
                  <AppText numberOfLines={1} style={styles.fill}>
                    {member.userId === viewerId ? `${member.name} (you)` : member.name}
                  </AppText>
                  <AppText variant="footnote" color="secondary">
                    {roleWords[member.role]}
                  </AppText>
                </Pressable>
              ))}
            </View>
            {canEdit ? (
              addableMembers.length === 0 ? (
                <DocsQuietLine>Everyone in this workspace is already in this space.</DocsQuietLine>
              ) : (
                <View style={{ gap: spacing.xs }}>
                  <AppText variant="label" color="secondary" style={styles.sectionLabel}>
                    ADD PEOPLE
                  </AppText>
                  <View style={[styles.members, { borderColor: colors.border }]}>
                    {addableMembers.map((person, index) => (
                      <Pressable
                        key={person.userId}
                        accessibilityRole="button"
                        accessibilityLabel={`Add ${person.name} to ${space.name}`}
                        onPress={() =>
                          showActionMenu(
                            `Add ${person.name}`,
                            roleChoices.map((choice) => ({
                              label: roleWords[choice],
                              onPress: () => {
                                void report(actions.setMemberRole(spaceId, person.userId, choice));
                              },
                            })),
                          )
                        }
                        style={({ pressed }) => [
                          styles.member,
                          {
                            paddingHorizontal: spacing.lg,
                            gap: spacing.md,
                            borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                            borderTopColor: colors.border,
                            backgroundColor: pressed ? colors.hover : "transparent",
                          },
                        ]}
                      >
                        <Avatar
                          name={person.name}
                          tintKey={person.userId}
                          size={32}
                          shape="circle"
                        />
                        <AppText numberOfLines={1} style={styles.fill}>
                          {person.name}
                        </AppText>
                        <Plus size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
                      </Pressable>
                    ))}
                  </View>
                </View>
              )
            ) : null}
          </>
        )}
      </CompactSheet>

      <CompactSheet
        visible={sheet === "new"}
        title="New in this space"
        onClose={() => {
          afterSheet.current = null;
          setSheet(null);
        }}
        onDismiss={() => {
          const next = afterSheet.current;
          afterSheet.current = null;
          next?.();
        }}
      >
        <SheetActions
          actions={[
            {
              key: "doc",
              label: "New doc",
              leading: <KindTile kind="doc" size={28} />,
              onPress: newKind("doc"),
            },
            {
              key: "slides",
              label: "New slides",
              leading: <KindTile kind="slides" size={28} />,
              onPress: newKind("slides"),
            },
            {
              key: "sheets",
              label: "New sheet",
              leading: <KindTile kind="sheets" size={28} />,
              onPress: newKind("sheets"),
            },
            {
              key: "whiteboard",
              label: "New whiteboard",
              leading: <KindTile kind="whiteboard" size={28} />,
              onPress: newKind("whiteboard"),
            },
          ]}
        />
      </CompactSheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 60 },
  headerTitle: { flex: 1, minWidth: 0, alignItems: "center" },
  center: { alignItems: "center", justifyContent: "center" },
  strong: { fontWeight: "600" },
  newBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  members: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  member: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  sectionLabel: { paddingHorizontal: 4, textTransform: "uppercase" },
});
