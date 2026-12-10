import { conversationPeopleLimit } from "@zeke/shared/workspacePermissions";
import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { roleLabel } from "../lib/roleNames.ts";
import type { ConversationCandidate } from "../lib/wire.ts";
import { useWorkspace } from "../state/AppSessionProvider.tsx";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Check } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";
import { TextInputField } from "../ui/TextInputField.tsx";

type Candidates =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly people: ReadonlyArray<ConversationCandidate> }
  | { readonly status: "failed"; readonly problem: string };

/** Whether `person` matches what was typed, by name or email. */
const matches = (person: ConversationCandidate, query: string) => {
  const needle = query.trim().toLocaleLowerCase();
  return (
    needle === "" ||
    person.name.toLocaleLowerCase().includes(needle) ||
    person.email.toLocaleLowerCase().includes(needle)
  );
};

/**
 * "New message": pick one person for a one-to-one or several for a group,
 * then open the conversation you have with them, or start it.
 */
export function NewMessageSheet({
  visible,
  onClose,
  onOpened,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onOpened: (channelId: string) => void;
}) {
  const { actions } = useWorkspace();
  const { colors, spacing } = useTheme();
  const [candidates, setCandidates] = useState<Candidates>({ status: "loading" });
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<string>>([]);
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** Grows with every load, so an older answer never replaces a newer one. */
  const loads = useRef(0);
  /** Grows with every open/close, so a dismissed sheet never opens a chat. */
  const opens = useRef(0);

  const load = () => {
    loads.current += 1;
    const mine = loads.current;
    setCandidates({ status: "loading" });
    void actions.loadCandidates().then((result) => {
      if (mine === loads.current) {
        setCandidates(
          result.ok
            ? { status: "loaded", people: result.value }
            : { status: "failed", problem: result.problem },
        );
      }
    });
  };

  const close = () => {
    loads.current += 1;
    opens.current += 1;
    setOpening(false);
    setQuery("");
    setPicked([]);
    setProblem(null);
    onClose();
  };

  const toggle = (userId: string) => {
    setPicked((current) =>
      current.includes(userId)
        ? current.filter((id) => id !== userId)
        : current.length < conversationPeopleLimit - 1
          ? [...current, userId]
          : current,
    );
  };

  const open = () => {
    opens.current += 1;
    const mine = opens.current;
    setOpening(true);
    setProblem(null);
    void actions.openConversation(picked).then((result) => {
      if (mine !== opens.current) {
        return;
      }
      setOpening(false);
      if (result.ok) {
        close();
        onOpened(result.value);
      } else {
        setProblem(result.problem);
      }
    });
  };

  const people = candidates.status === "loaded" ? candidates.people : [];
  const shown = people.filter((person) => matches(person, query));
  const pickedNames = people
    .filter(({ userId }) => picked.includes(userId))
    .map(({ name }) => name);

  return (
    <Sheet visible={visible} title="New message" onClose={close} onShow={load}>
      <TextInputField
        label="To"
        value={query}
        onChangeText={setQuery}
        placeholder="Search by name or email"
        autoCapitalize="none"
      />
      {pickedNames.length === 0 ? null : (
        <AppText variant="footnote" color="secondary">
          {pickedNames.join(", ")}
        </AppText>
      )}
      {problem === null ? null : <Banner tone="problem" message={problem} />}
      <Button
        label={picked.length > 1 ? "Start group message" : "Open conversation"}
        disabled={picked.length === 0}
        busy={opening}
        onPress={open}
      />
      {candidates.status === "loading" ? (
        <ActivityIndicator accessibilityLabel="Loading people" color={colors.secondary} />
      ) : null}
      {candidates.status === "failed" ? (
        <Banner
          tone="offline"
          message={candidates.problem}
          actionLabel="Try again"
          onAction={load}
        />
      ) : null}
      {candidates.status === "loaded" && shown.length === 0 ? (
        <AppText color="secondary" align="center">
          {people.length === 0 ? "Nobody else is in this workspace yet." : "No one matches that."}
        </AppText>
      ) : null}
      {shown.length === 0 ? null : (
        <Card inset={spacing.md + 32 + spacing.md}>
          {shown.map((person) => {
            const selected = picked.includes(person.userId);
            return (
              <Pressable
                key={person.userId}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected }}
                accessibilityLabel={person.name}
                onPress={() => toggle(person.userId)}
                style={({ pressed }) => [
                  styles.row,
                  { padding: spacing.md, gap: spacing.md },
                  pressed && { backgroundColor: colors.hover },
                ]}
              >
                <Avatar name={person.name} tintKey={person.userId} size={32} shape="circle" />
                <View style={styles.text}>
                  <AppText variant="callout" numberOfLines={1}>
                    {person.name}
                  </AppText>
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {person.role === "guest"
                      ? `${person.email} · ${roleLabel("guest")}`
                      : person.email}
                  </AppText>
                </View>
                <View
                  style={[
                    styles.check,
                    {
                      borderColor: selected ? colors.primary : colors.border,
                      backgroundColor: selected ? colors.primary : "transparent",
                    },
                  ]}
                >
                  {selected ? (
                    <Check
                      size={14}
                      color={colors.primaryForeground}
                      strokeWidth={iconStroke.checkbox}
                    />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </Card>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, gap: 2 },
  check: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
});
