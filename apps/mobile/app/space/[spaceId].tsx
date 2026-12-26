import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  isListKnown,
  memberCountLabel,
  roleWords,
  spaceDocsOf,
  spacePath,
} from "../../src/lib/docsListModel.ts";
import { shareRoles } from "../../src/lib/docShareModel.ts";
import {
  firstPersonQuestion,
  hereNowOfOthers,
  itemsKept,
  leaveSpaceWords,
  peopleAddable,
  type PlaceFilter,
  placeItems,
  placePills,
  spaceAccessLine,
} from "../../src/lib/spacesModel.ts";
import type { Doc, DocRole, SpaceMember } from "../../src/lib/wire.ts";
import { MoveToFolderSheet } from "../../src/screens/MoveToFolderSheet.tsx";
import { NewSheet } from "../../src/screens/NewSheet.tsx";
import { PeopleNotLoaded } from "../../src/screens/NewSpaceSheet.tsx";
import { DocRow, PlaceHome, PlaceRows, PlaceTopBar } from "../../src/screens/PlaceHome.tsx";
import { useAddablePeople } from "../../src/screens/useAddablePeople.ts";
import { type DocPlace, useDocActions } from "../../src/screens/useDocActions.ts";
import { useLeave } from "../../src/screens/useLeave.ts";
import { useDocsList, useSpaces, useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import type { ActionResult } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import {
  askForText,
  confirmAction,
  confirmDestructive,
  showActionMenu,
} from "../../src/ui/actionMenu.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { CompactSheet } from "../../src/ui/CompactSheet.tsx";
import { DocsQuietLine } from "../../src/ui/DocListRows.tsx";
import {
  Ellipsis,
  FolderPlus,
  Info,
  LogOut,
  Pencil,
  Plus,
  Trash2,
  Users,
} from "../../src/ui/icons.ts";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { type SheetAction, SheetActions } from "../../src/ui/SheetActions.tsx";
import { SmallButton } from "../../src/ui/SmallButton.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/** The sheet open over a Space's home, if any. */
type SpaceSheet = "options" | "members" | "new" | null;

/**
 * One Space's home, or one of its folders (`?folder=`): its name, what it
 * is and who is in it, the kind pills, and its folders and documents in
 * the order its editors arranged. An editor makes documents and folders
 * here (+); the people button shows its members, and `···` renames, leaves
 * or deletes the Space for who may. The root layout's guard keeps this
 * route to a signed-in person in a workspace.
 */
export default function SpaceScreen() {
  const { spaceId, folder: folderId } = useLocalSearchParams<{
    spaceId: string;
    folder?: string;
  }>();
  const { colors, spacing } = useTheme();
  const router = useRouter();
  const leave = useLeave();
  const { docsList, actions: docsActions } = useDocsList();
  const { spaces, actions } = useSpaces();
  const { workspace } = useWorkspace();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [chosen, setChosen] = useState<PlaceFilter>("all");
  const [sheet, setSheet] = useState<SpaceSheet>(null);
  /** What runs once the open sheet has closed: a prompt or another sheet opens then. */
  const afterSheet = useRef<(() => void) | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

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
  const details = home?.details ?? null;
  const space = spaces.spaces.find(({ id }) => id === spaceId) ?? null;
  const missing = home?.missing === true;
  const canEdit = space?.role === "edit";
  const viewerId = workspace.accountId ?? "";
  const docs = useMemo(() => spaceDocsOf(docsList.docs, spaceId), [docsList.docs, spaceId]);
  /** Whether those are surely all of its documents. */
  const docsKnown = home?.read === true || isListKnown(docsList);
  /** Whether the Space itself (who is in it, its folders) is as the server says, by its home or the list. */
  const spaceKnown = home?.read === true || isListKnown(spaces);
  const folders = space?.folders;
  const items = useMemo(() => placeItems(docs, space?.folders ?? []), [docs, space]);
  const unsent = useMemo(() => new Set(docsList.unsentDocIds), [docsList.unsentDocIds]);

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

  const addable = useAddablePeople(sheet === "members" && canEdit, now);
  const addableMembers =
    !canEdit || details === null
      ? []
      : peopleAddable(
          addable.people,
          details.members.map(({ userId }) => userId),
        );

  if (missing || space === null) {
    const loadProblem = home?.problem ?? null;
    return (
      <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
        <PlaceTopBar onBack={leave} />
        <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
          <AppText variant="headline" align="center">
            {missing
              ? "This Space isn't available"
              : loadProblem !== null
                ? "Couldn't open this Space"
                : "Opening Space…"}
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
                  void actions.refreshHome(spaceId);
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
      title: "Rename Space",
      value: space.name,
      submitLabel: "Rename",
      onSubmit: (name) => {
        void report(actions.renameSpace(spaceId, name));
      },
    });

  const describe = () =>
    askForText({
      title: "Description",
      message: "What this Space is for. Leave it empty for none.",
      value: space.description ?? "",
      submitLabel: "Save",
      onSubmit: (description) => {
        void report(actions.describeSpace(spaceId, description));
      },
    });

  const leaveSpace = () =>
    confirmDestructive({
      ...leaveSpaceWords(space),
      confirmLabel: "Leave Space",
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
        "Its documents are not deleted: each goes back to its owner's Personal, and everyone else loses access.",
      confirmLabel: "Delete Space",
      onConfirm: () => {
        void report(actions.deleteSpace(spaceId)).then((deleted) => {
          if (deleted) leave();
        });
      },
    });

  const memberActions = (member: SpaceMember) => {
    if (!canEdit || member.userId === viewerId) return;
    showActionMenu(member.name, [
      ...shareRoles
        .filter((choice) => choice !== member.role)
        .map((choice) => ({
          label: roleWords[choice],
          onPress: () => {
            void report(actions.setMemberRole(spaceId, member.userId, choice));
          },
        })),
      {
        label: "Remove from Space",
        destructive: true,
        onPress: () => {
          void report(actions.removeMember(spaceId, member.userId));
        },
      },
    ]);
  };

  /** Adds someone with `role`; the first other person in a Space that holds documents is asked about once. */
  const addMember = (person: { readonly userId: string; readonly name: string }, role: DocRole) => {
    const add = () => void report(actions.setMemberRole(spaceId, person.userId, role));
    const question = firstPersonQuestion(person.name, space, docsKnown ? docs.length : null);
    if (question === null) {
      add();
    } else {
      confirmAction({ ...question, confirmLabel: "Add", onConfirm: add });
    }
  };

  const optionActions: ReadonlyArray<SheetAction> = [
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
      label: "Leave Space",
      Glyph: LogOut,
      destructive: true,
      onPress: () => fromSheet(leaveSpace),
    },
    ...(space.canDelete
      ? [
          {
            key: "delete",
            label: "Delete Space",
            Glyph: Trash2,
            destructive: true,
            onPress: () => fromSheet(deleteSpace),
          },
        ]
      : []),
  ];

  const place: DocPlace = { kind: "space", id: spaceId };
  const opened = items.find((item) => item.kind === "folder" && item.folder.id === folderId);
  const folder = opened?.kind === "folder" ? opened : null;
  const inFolder = folderId !== undefined;
  // An older server has no folders in Spaces.
  const canChangeFolders = canEdit && folders !== undefined;
  const pills = inFolder ? [] : placePills(docs, "space", docsKnown);
  // A pill that went with its last doc keeps nothing hidden.
  const filter = pills.some((pill) => pill.filter === chosen) ? chosen : "all";
  const rows = inFolder
    ? (folder?.docs ?? []).map((doc) => ({ kind: "doc" as const, doc }))
    : itemsKept(items, filter);
  // The docs list's problem too: it says what changed in the documents since.
  const listProblem = home?.problem ?? docsList.problem;
  const refresh = () => Promise.all([actions.refreshHome(spaceId), docsActions.refresh()]);

  const hereNow = hereNowOfOthers(spaces.hereNow, [space]);

  const renderDoc = (doc: Doc) => (
    <DocRow
      key={doc.id}
      doc={doc}
      note={doc.isOwner ? "You" : doc.ownerName}
      now={now}
      unsent={unsent}
      hereNow={hereNow}
      actions={docActions}
    />
  );

  return (
    <>
      <PlaceHome
        title={inFolder ? (folder?.folder.name ?? "Folder") : space.name}
        description={inFolder ? null : space.description}
        access={inFolder ? `Folder in ${space.name}` : spaceAccessLine(space, spaceKnown)}
        buttons={
          <>
            {inFolder ? (
              folder === null || !canChangeFolders ? null : (
                <RoundIconButton
                  accessibilityLabel="Folder options"
                  onPress={() => docActions.showFolderMenu(place, folder.folder, leave)}
                >
                  <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
                </RoundIconButton>
              )
            ) : (
              <>
                <RoundIconButton
                  accessibilityLabel={`Members, ${memberCountLabel(space.memberCount)}`}
                  onPress={() => setSheet("members")}
                >
                  <Users size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
                </RoundIconButton>
                <RoundIconButton
                  accessibilityLabel="Space options"
                  accessibilityHint="Renaming, leaving or deleting the Space"
                  onPress={() => setSheet("options")}
                >
                  <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
                </RoundIconButton>
              </>
            )}
            {canEdit && !(inFolder && folder === null) ? (
              <RoundIconButton
                filled
                accessibilityLabel="New"
                accessibilityHint="Makes something in this Space"
                onPress={() => setSheet("new")}
              >
                <Plus size={18} color={colors.primaryForeground} strokeWidth={iconStroke.chevron} />
              </RoundIconButton>
            ) : null}
          </>
        }
        pills={pills.map((pill) => ({
          key: pill.filter,
          label: pill.label,
          selected: filter === pill.filter,
          onPress: () => setChosen(pill.filter),
        }))}
        problem={problem ?? docActions.problem}
        onDismissProblem={() => {
          setProblem(null);
          docActions.dismissProblem();
        }}
        listProblem={
          listProblem === null ? null : { message: listProblem, onTryAgain: () => void refresh() }
        }
        known={inFolder && folder === null ? spaceKnown : docsKnown}
        empty={
          rows.length > 0
            ? null
            : inFolder && folder === null
              ? { words: "This folder isn't there any more." }
              : {
                  words: inFolder
                    ? "No docs in this folder yet."
                    : filter === "all"
                      ? "Nothing here yet."
                      : "Nothing of this kind here yet.",
                  action: canEdit ? (
                    <SmallButton label="New" onPress={() => setSheet("new")} />
                  ) : null,
                }
        }
        onRefresh={refresh}
        onBack={leave}
      >
        <PlaceRows
          items={rows}
          known={docsKnown}
          now={now}
          renderDoc={renderDoc}
          onOpenFolder={({ id }) => router.push(spacePath(spaceId, id))}
          onFolderMenu={
            canChangeFolders ? (each) => docActions.showFolderMenu(place, each) : undefined
          }
        />
      </PlaceHome>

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
          <DocsQuietLine>Members show once the Space loads.</DocsQuietLine>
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
              addable.status === "failed" ? (
                <PeopleNotLoaded onTryAgain={addable.retry} />
              ) : addable.status === "loading" ? (
                <DocsQuietLine>Loading the people you can add…</DocsQuietLine>
              ) : addableMembers.length === 0 ? (
                <DocsQuietLine>Everyone you can add is already in this Space.</DocsQuietLine>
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
                            shareRoles.map((choice) => ({
                              label: roleWords[choice],
                              onPress: () => addMember(person, choice),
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

      <NewSheet
        visible={sheet === "new"}
        title={`New in ${folder?.folder.name ?? space.name}`}
        onNew={(kind) => void docActions.newDoc(folder?.folder.id ?? null, kind, place)}
        actions={
          inFolder || !canChangeFolders
            ? []
            : [
                {
                  key: "folder",
                  label: "New folder",
                  Glyph: FolderPlus,
                  onPress: () => docActions.newFolder(place),
                },
              ]
        }
        onClose={() => setSheet(null)}
      />
      <MoveToFolderSheet {...docActions.moveSheet} />
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  members: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  member: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  sectionLabel: { paddingHorizontal: 4, textTransform: "uppercase" },
});
