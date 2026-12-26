import { memo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { DocPresencePerson } from "@zeke/shared/docSyncProtocol";
import { type PresenceFace, presenceFaceOf, presenceStackOf } from "../lib/docPresenceModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/**
 * Who else is in the open doc, in the doc screen's header (Paper M2, M3,
 * M10, M11): 28pt faces ringed in each person's colour, the colour of
 * their cursor in the text, overlapping by 6pt, with a `+N` past three.
 * Nothing while nobody else is here, or while the doc is offline (M20).
 *
 * A phone has no hover to name a face, so a tap opens a quiet sheet of
 * who is in the doc. Renders only when that list or the theme changes.
 */
export const DocPresenceFaces = memo(function DocPresenceFaces({
  others,
}: {
  readonly others: ReadonlyArray<DocPresencePerson>;
}) {
  // Nobody else is here (they left, or the doc went offline): the faces
  // and their sheet unmount, so the sheet closes and stays closed when
  // someone comes back.
  return others.length === 0 ? null : <PresentFaces others={others} />;
});

function PresentFaces({ others }: { readonly others: ReadonlyArray<DocPresencePerson> }) {
  const { colors, scheme, spacing } = useTheme();
  const [open, setOpen] = useState(false);
  const stack = presenceStackOf(others, scheme, colors.surfacePaper);
  if (stack.label === null) {
    return null;
  }
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={stack.label}
        accessibilityHint="Shows who is in this doc."
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.stack, { opacity: pressed ? 0.6 : 1 }]}
      >
        {stack.faces.map((face, index) => (
          <Face key={face.userId} face={face} stacked={index > 0} />
        ))}
        {stack.more > 0 ? (
          <View
            style={[
              styles.circle,
              styles.more,
              styles.stacked,
              { backgroundColor: colors.surfaceMuted, borderColor: colors.surfacePaper },
            ]}
          >
            <AppText
              color="secondary"
              numberOfLines={1}
              maxFontSizeMultiplier={1}
              style={styles.initial}
            >
              {`+${String(stack.more)}`}
            </AppText>
          </View>
        ) : null}
      </Pressable>
      <Sheet visible={open} title="In this doc" onClose={() => setOpen(false)}>
        <View style={{ gap: spacing.md }}>
          {others.map((person) => {
            const face = presenceFaceOf(person, scheme, colors.surfacePaper);
            return (
              // One VoiceOver element per row: the name, never the initial apart from it.
              <View
                key={person.userId}
                accessible
                accessibilityLabel={face.name}
                style={[styles.row, { gap: spacing.md }]}
              >
                <Face face={face} stacked={false} />
                <AppText numberOfLines={1} style={styles.name}>
                  {face.name}
                </AppText>
              </View>
            );
          })}
        </View>
      </Sheet>
    </>
  );
}

function Face({ face, stacked }: { readonly face: PresenceFace; readonly stacked: boolean }) {
  return (
    <View
      style={[
        styles.circle,
        styles.face,
        stacked ? styles.stacked : null,
        { backgroundColor: face.fill, borderColor: face.ring },
      ]}
    >
      {/* The circle is a fixed 28pt: its initial never grows with iOS text size. */}
      <AppText maxFontSizeMultiplier={1} numberOfLines={1} style={styles.initial}>
        {face.initial}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  // Paper: the faces sit 6pt from what follows them, on the 44pt bar's centre line.
  // At least 44pt wide too, so one face is still a whole tap target; the
  // faces keep to the right of that width.
  stack: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexShrink: 0,
    minWidth: 44,
    height: 44,
    paddingRight: 6,
  },
  circle: {
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 14,
    borderWidth: 2,
  },
  face: { width: 28 },
  stacked: { marginLeft: -6 },
  // Derived: `+12` widens the circle into a pill rather than shrinking its text.
  more: { minWidth: 28, paddingHorizontal: 4 },
  initial: { fontSize: 12, lineHeight: 14, fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center" },
  name: { flex: 1 },
});
