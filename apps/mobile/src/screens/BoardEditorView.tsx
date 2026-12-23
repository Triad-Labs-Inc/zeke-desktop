import { docTitleOf } from "../lib/docsListModel.ts";
import { boardHereLabel, boardPlaceLabel } from "../lib/docScreenModel.ts";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { reactNativeAppActivity } from "../platform/appActivity.ts";
import { useDocServices, useSpaces } from "../state/AppSessionProvider.tsx";
import { createDocBoardLink } from "../state/docBoardLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Ellipsis, Maximize2, Pencil, StickyNote } from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { SheetActions } from "../ui/SheetActions.tsx";
import { DocGoneView } from "./DocGoneView.tsx";
import { BoardPageWebView, type DocPageView } from "./DocPageWebView.tsx";
import { askToRename, StudioDocHeader, useOpenDocLink } from "./StudioDocChrome.tsx";

/**
 * A whiteboard on the phone: its header, and the board itself in a WebView
 * with its own tools (`editor-web/src/boardHost.tsx`), which reach down to
 * the screen's edges. Syncing, access and what is kept on the phone stay on
 * this side (`docBoardLink.ts`).
 */
export function BoardEditorView({ docId }: { readonly docId: string }) {
  const docs = useDocServices();
  const { spaces } = useSpaces().spaces;
  const { colors, scheme } = useTheme();
  const insets = useEdges();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const afterOptions = useRef<(() => void) | null>(null);
  // The WebView, read when a message is sent, and the link made once over it.
  const [{ setView, link }] = useState(() => {
    let page: DocPageView | null = null;
    return {
      setView: (next: DocPageView | null) => {
        page = next;
      },
      link: createDocBoardLink({
        docId,
        docs,
        // `react-native-webview`'s message to its page, not `window.postMessage`.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        post: (text) => page?.postMessage(text),
        theme: scheme,
        insets,
      }),
    };
  });
  const view = useSyncExternalStore(link.subscribe, link.view);
  useOpenDocLink(link);
  useEffect(() => link.setLook(scheme, insets), [link, scheme, insets]);

  // The app goes away, perhaps with a finger on the board: its release will not be heard.
  useEffect(
    () =>
      reactNativeAppActivity.subscribe((activity) => {
        if (activity !== "active") link.command({ kind: "interrupt" });
      }),
    [link],
  );

  if (view.gone !== null) {
    return (
      <DocGoneView
        gone={view.gone}
        kind="whiteboard"
        rescue={view.rescue}
        onSave={() => {
          void link.saveCopy();
        }}
        onClose={() => {
          void link.closeGone();
        }}
      />
    );
  }

  const { title, status } = view;
  const rename = () => askToRename(link, title, "whiteboard");
  const fromOptions = (then: () => void) => {
    afterOptions.current = then;
    setOptionsOpen(false);
  };
  const nextLook = status?.look === "sketchy" ? "clean" : "sketchy";

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.docCanvas }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <StudioDocHeader
          title={title}
          subtitle={boardPlaceLabel(view.doc, spaces)}
          here={boardHereLabel(view.others)}
          link={link}
          {...(view.canEdit ? { onTitlePress: rename } : {})}
        >
          <RoundIconButton
            accessibilityLabel="Whiteboard options"
            accessibilityHint="Showing everything, renaming, and how it is drawn"
            onPress={() => {
              link.command({ kind: "finishTyping" });
              setOptionsOpen(true);
            }}
          >
            <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        </StudioDocHeader>
      </View>
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <BoardPageWebView
          // A new key after the OS ended the page's process: a new WebView loads the page again.
          key={view.pageKey}
          viewRef={setView}
          onMessage={link.receive}
          onEnded={link.pageEnded}
          backgroundColor={colors.docCanvas}
        />
        {view.hasBoard && status !== null ? null : (
          <View
            style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: colors.docCanvas }]}
          >
            <AppText color="secondary" align="center">
              {!view.hasBoard && view.pill === "offline"
                ? "This whiteboard isn't on your phone yet. It opens when you're back online."
                : "Opening whiteboard…"}
            </AppText>
          </View>
        )}
      </KeyboardAvoidingView>
      <CompactSheet
        visible={optionsOpen}
        title={docTitleOf(title)}
        onClose={() => setOptionsOpen(false)}
        onDismiss={() => {
          const next = afterOptions.current;
          afterOptions.current = null;
          next?.();
        }}
      >
        <SheetActions
          actions={[
            {
              key: "everything",
              label: "Show everything",
              Glyph: Maximize2,
              onPress: () => fromOptions(() => link.command({ kind: "showEverything" })),
            },
            ...(status?.canEdit === true
              ? [
                  {
                    key: "look",
                    label: nextLook === "sketchy" ? "Draw it sketchy" : "Draw it clean",
                    Glyph: StickyNote,
                    onPress: () =>
                      fromOptions(() => link.command({ kind: "look", look: nextLook })),
                  },
                ]
              : []),
            ...(view.canEdit
              ? [
                  {
                    key: "rename",
                    label: "Rename whiteboard",
                    Glyph: Pencil,
                    onPress: () => fromOptions(rename),
                  },
                ]
              : []),
          ]}
        />
      </CompactSheet>
    </SafeAreaView>
  );
}

/** What the phone's corners and home bar take of the board: nothing at the bottom while the keyboard is there. */
const useEdges = () => {
  const { bottom, left, right } = useSafeAreaInsets();
  const [hasKeyboard, setHasKeyboard] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    // Android tells only of a keyboard that is there already.
    const isIos = Platform.OS === "ios";
    const shown = Keyboard.addListener(isIos ? "keyboardWillShow" : "keyboardDidShow", () =>
      setHasKeyboard(true),
    );
    const hidden = Keyboard.addListener(isIos ? "keyboardWillHide" : "keyboardDidHide", () =>
      setHasKeyboard(false),
    );
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);
  return useMemo(
    () => ({ bottom: hasKeyboard ? 0 : bottom, left, right }),
    [hasKeyboard, bottom, left, right],
  );
};

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  center: { alignItems: "center", justifyContent: "center", padding: 32 },
});
