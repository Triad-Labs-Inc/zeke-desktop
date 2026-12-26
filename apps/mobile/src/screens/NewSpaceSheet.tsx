import { spaceNameMaxLength } from "@zeke/shared/docRules";
import { useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { roleWords } from "../lib/docsListModel.ts";
import { shareRoles } from "../lib/docShareModel.ts";
import { peopleForSpace } from "../lib/spacesModel.ts";
import type { DocRole, SpaceDetails } from "../lib/wire.ts";
import { useSpaces } from "../state/AppSessionProvider.tsx";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Chip } from "../ui/Chip.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { TextInputField } from "../ui/TextInputField.tsx";
import { useAddablePeople } from "./useAddablePeople.ts";

/**
 * New Space, as the desktop dialog has it: a name (Create waits for one)
 * and, if the person likes, people, who all get one role, chosen once there
 * are any. With nobody added the Space is just theirs. Create makes the
 * Space and its first members in one request; closing while it is on its
 * way never opens the Space it made.
 */
export function NewSpaceSheet({
  visible,
  now,
  onCreated,
  onClose,
}: {
  readonly visible: boolean;
  readonly now: number;
  readonly onCreated: (space: SpaceDetails) => void;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  const { actions } = useSpaces();
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<{ userId: string; name: string }>>([]);
  const [role, setRole] = useState<DocRole>("edit");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** Grows each time the sheet opens or closes: an answer from before opens nothing. */
  const opens = useRef(0);

  const addable = useAddablePeople(visible, now);
  const matches = peopleForSpace(
    addable.people,
    picked.map(({ userId }) => userId),
    query,
  );

  const start = () => {
    opens.current += 1;
    setName("");
    setQuery("");
    setPicked([]);
    setRole("edit");
    setBusy(false);
    setProblem(null);
  };

  const close = () => {
    opens.current += 1;
    onClose();
  };

  const create = () => {
    if (busy || name.trim() === "") {
      return;
    }
    const mine = opens.current;
    setBusy(true);
    setProblem(null);
    void actions
      .createSpace(name, { userIds: picked.map(({ userId }) => userId), role })
      .then((made) => {
        if (mine !== opens.current) {
          return;
        }
        setBusy(false);
        if (made.ok) {
          close();
          onCreated(made.value);
        } else {
          setProblem(made.problem);
        }
      });
  };

  return (
    <CompactSheet visible={visible} onShow={start} onClose={close}>
      <View style={{ gap: spacing.gutter }}>
        <AppText accessibilityRole="header" style={styles.title}>
          New Space
        </AppText>
        <TextInputField
          label="Name"
          value={name}
          onChangeText={setName}
          maxLength={spaceNameMaxLength}
          autoFocus
          returnKeyType="next"
        />
        <View style={{ gap: spacing.sm }}>
          <TextInputField
            label="People"
            value={query}
            onChangeText={setQuery}
            placeholder={picked.length === 0 ? "Add people, or leave it empty" : "Add people"}
            autoCapitalize="none"
          />
          {addable.status === "failed" ? (
            <PeopleNotLoaded onTryAgain={addable.retry} />
          ) : query.trim() === "" ? null : addable.status === "loading" ? (
            <AppText variant="footnote" color="secondary">
              Loading people…
            </AppText>
          ) : matches.length === 0 ? (
            <AppText variant="footnote" color="secondary">
              No one matches that.
            </AppText>
          ) : (
            <Card inset={spacing.md + 28 + spacing.md}>
              {matches.map((person) => (
                <PersonRow
                  key={person.userId}
                  person={person}
                  onPress={() => {
                    setPicked([...picked, person]);
                    setQuery("");
                  }}
                />
              ))}
            </Card>
          )}
          {picked.length === 0 ? null : (
            <View style={[styles.chips, { gap: spacing.sm }]}>
              {picked.map((person) => (
                <Chip
                  key={person.userId}
                  label={person.name}
                  accessibilityLabel={`Remove ${person.name}`}
                  selected
                  removable
                  onPress={() => setPicked(picked.filter(({ userId }) => userId !== person.userId))}
                />
              ))}
            </View>
          )}
          {picked.length === 0 ? null : (
            <SegmentedControl<DocRole>
              accessibilityLabel="What they can do"
              value={role}
              onChange={setRole}
              options={shareRoles.map((each) => ({ value: each, label: roleWords[each] }))}
            />
          )}
          <AppText variant="footnote" color="secondary">
            {picked.length === 0
              ? "Just you for now. You can add people any time."
              : "Their role is for everything in this Space. You can change it any time."}
          </AppText>
        </View>
        {problem === null ? null : <Banner tone="problem" message={problem} />}
        <Button label="Create" busy={busy} disabled={name.trim() === ""} onPress={create} />
      </View>
    </CompactSheet>
  );
}

/** Why a picker finds nobody: the people who can be added could not be read. */
export function PeopleNotLoaded({ onTryAgain }: { readonly onTryAgain: () => void }) {
  return (
    <Banner
      tone="offline"
      message="Zeke could not load the people you can add."
      actionLabel="Try again"
      onAction={onTryAgain}
    />
  );
}

function PersonRow({
  person,
  onPress,
}: {
  readonly person: { readonly userId: string; readonly name: string };
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Add ${person.name}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.person,
        {
          paddingHorizontal: spacing.md,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <Avatar name={person.name} tintKey={person.userId} size={28} shape="circle" />
      <AppText numberOfLines={1} style={styles.name}>
        {person.name}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 20, lineHeight: 26, fontWeight: "700", letterSpacing: -0.4 },
  chips: { flexDirection: "row", flexWrap: "wrap" },
  person: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  name: { flex: 1, minWidth: 0 },
});
