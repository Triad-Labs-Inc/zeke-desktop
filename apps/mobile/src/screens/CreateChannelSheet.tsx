import { channelNameMaxLength } from "@zeke/shared/channelNames";
import { useState } from "react";
import { View } from "react-native";
import {
  channelDescriptionProblem,
  channelNameHint,
  channelNameProblem,
  descriptionCount,
  toChannelName,
  visibilityLines,
} from "../lib/channelManagementModel.ts";
import type { Channel } from "../lib/wire.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { ChannelName } from "../ui/ChannelName.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { TextInputField } from "../ui/TextInputField.tsx";

type Visibility = Channel["visibility"];

/**
 * Create channel, as the desktop dialog words it: a name typed into a
 * channel name's shape as people type (the rule shows at once when it does
 * not fit), an optional description, and Public or Private, which cannot
 * change later. A taken name keeps what was typed and says so; on success
 * `onCreated` opens the new channel.
 */
export function CreateChannelSheet({
  visible,
  workspaceName,
  busy,
  onCreate,
  onCreated,
  onClose,
}: {
  readonly visible: boolean;
  readonly workspaceName: string;
  readonly busy: boolean;
  readonly onCreate: (form: {
    readonly name: string;
    readonly visibility: Visibility;
    readonly description: string;
  }) => Promise<ActionResult<Channel>>;
  readonly onCreated: (channel: Channel) => void;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("public");
  const [tried, setTried] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = () => {
    setName("");
    setDescription("");
    setVisibility("public");
    setTried(false);
    setProblem(null);
  };

  const nameProblem = channelNameProblem(name, tried);
  const descriptionProblem = channelDescriptionProblem(description);

  const submit = () => {
    setTried(true);
    if (busy || channelNameProblem(name, true) !== undefined || descriptionProblem !== undefined) {
      return;
    }
    setProblem(null);
    void onCreate({ name, visibility, description }).then((result) => {
      if (result.ok) {
        reset();
        onCreated(result.value);
      } else {
        setProblem(result.problem);
      }
    });
  };

  return (
    <Sheet
      visible={visible}
      title="Create channel"
      onClose={onClose}
      onShow={() => {
        if (!busy) {
          reset();
        }
      }}
    >
      <AppText color="secondary">{`A place in ${workspaceName} for one topic, team or project.`}</AppText>
      <TextInputField
        label="Channel name"
        value={name}
        onChangeText={(text) => setName(toChannelName(text))}
        placeholder="e.g. plan-budget"
        hint={channelNameHint}
        error={nameProblem}
        maxLength={channelNameMaxLength}
        autoCapitalize="none"
        autoFocus
        returnKeyType="next"
      />
      {name === "" ? null : (
        <ChannelName
          name={name}
          isPrivate={visibility === "private"}
          variant="footnote"
          color="secondary"
        />
      )}
      <View style={{ gap: spacing.xs }}>
        <TextInputField
          label="Description (optional)"
          value={description}
          onChangeText={setDescription}
          placeholder="What is this channel about?"
          error={descriptionProblem}
          multiline
        />
        <AppText
          variant="caption"
          color={descriptionProblem === undefined ? "secondary" : "problem"}
        >
          {descriptionCount(description)}
        </AppText>
      </View>
      <View style={{ gap: spacing.sm }}>
        <AppText variant="footnote" color="secondary">
          Who can find it
        </AppText>
        <SegmentedControl<Visibility>
          accessibilityLabel="Who can find it"
          value={visibility}
          onChange={setVisibility}
          options={[
            { value: "public", label: "Public" },
            { value: "private", label: "Private" },
          ]}
        />
        <AppText variant="footnote" color="secondary">
          {`${visibilityLines[visibility]} This cannot be changed later.`}
        </AppText>
      </View>
      {problem === null ? null : <Banner tone="problem" message={problem} />}
      <Button
        label={busy ? "Creating…" : "Create"}
        busy={busy}
        disabled={name === ""}
        onPress={submit}
      />
    </Sheet>
  );
}
