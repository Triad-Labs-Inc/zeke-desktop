import {
  newSpaceSlideId,
  readDeckCommentAnchors,
  readDeckFromYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  type DocAgentChangedSlide,
  docAgentChangedSlides,
  docAgentSlideToShow,
} from "@zeke/shared/docAgentPlaces";
import {
  renderStudioSlideSvg,
  type StudioSlide,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { studioSlidesInlineCharts } from "@zeke/shared/studioSlidesCharts";
import { elementBox } from "@zeke/shared/studioSlidesGeometry";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { PostHogMaskView } from "posthog-react-native";
import { SvgXml } from "react-native-svg";
import { commentsButtonLabel } from "../lib/docCommentsModel.ts";
import { docTitleOf } from "../lib/docsListModel.ts";
import {
  addSlideCommand,
  applyDeckCommands,
  clampSlideIndex,
  deckImageIds,
  firstSlideCommand,
  fitSlide,
  mergeConcurrentText,
  mimeTypeOfDataUrl,
  paragraphsText,
  presentCounter,
  slideCommentPins,
  slideCounter,
  slideIndexAfterChange,
  slideTextBoxes,
  textBoxEditCommands,
} from "../lib/mobileSlidesModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { fontFamilies, iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Ellipsis, MessageSquare, Pencil, Play, Plus, Trash2, X } from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { SheetActions } from "../ui/SheetActions.tsx";
import { DocCommentsSheet } from "./DocCommentsSheet.tsx";
import type { DocCommentFocus } from "./DocEditorView.tsx";
import { DocGoneView } from "./DocGoneView.tsx";
import {
  askToRename,
  StudioDocHeader,
  useStudioDocLink,
  useStudioDocScreen,
} from "./StudioDocChrome.tsx";

/** What the quick edit sheet is changing: the slide's notes, or one of its text boxes. */
type EditTarget =
  | { readonly kind: "notes"; readonly slideId: string; readonly baseText: string }
  | {
      readonly kind: "text";
      readonly slideId: string;
      readonly elementId: string;
      readonly baseText: string;
    };

const emptyDeckSvg = new Map<string, string>();

/**
 * A deck on the phone: its slides drawn natively from the doc's copy
 * (`renderStudioSlideSvg`, the same layout rules as the desktop's canvas),
 * one at a time, swiped left and right; the slide's open comments pinned
 * on it; its speaker notes and text boxes under it, which an editor
 * changes in a focused sheet; a filmstrip to jump to any slide; and
 * Present, the slide edge to edge on black, in either orientation.
 *
 * Each edit is Studio's own command (`applyStudioSlidesCommands`) written
 * back into the copy in one Yjs transaction, so it syncs live to the
 * desktop and other phones, and waits on the phone while offline.
 */
export function SlidesEditorView({
  docId,
  commentFocus,
}: {
  readonly docId: string;
  readonly commentFocus?: DocCommentFocus | undefined;
}) {
  const { colors, spacing, radii } = useTheme();
  const insets = useSafeAreaInsets();
  const { link, view, commentsView, people, docs, agentRunsStrip, changes } = useStudioDocLink(
    docId,
    "slides",
  );
  /** The slide shown: by id, so it stays the same one as others add or remove slides before it. */
  const [shown, setShown] = useState<{ readonly id: string | null; readonly index: number }>({
    id: null,
    index: 0,
  });
  const [stageWidth, setStageWidth] = useState(0);
  const [presenting, setPresenting] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [editConflict, setEditConflict] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [assets, setAssets] = useState<Readonly<Record<string, StudioSlideResolvedAsset>>>({});
  const afterOptions = useRef<(() => void) | null>(null);
  const stage = useRef<FlatList<StudioSlide>>(null);
  const stageIndex = useRef(0);

  const { copy } = view;
  const deck: StudioSlidesDeck = useMemo(() => readDeckFromYDoc(copy.ydoc), [copy]);
  const anchors = useMemo(() => readDeckCommentAnchors(copy.ydoc), [copy]);
  const openIds = useMemo(
    () =>
      new Set(
        commentsView.comments
          .filter((comment) => comment.resolvedAt === null)
          .map((comment) => comment.id),
      ),
    [commentsView.comments],
  );
  const count = deck.slides.length;
  const current = slideIndexAfterChange(deck, shown.id, shown.index);
  const slide = deck.slides[current];
  const setIndex = (next: number) => {
    const at = clampSlideIndex(next, count);
    setShown({ id: deck.slides[at]?.id ?? null, index: at });
  };

  const changedSlides = useMemo(() => docAgentChangedSlides(changes), [changes]);
  useStudioDocScreen(link, {
    // Text and notes are typed in a sheet over the screen, so nothing is being typed at an Undo.
    commitTyped: () => undefined,
    showChanges: (marks) => {
      const order = deck.slides.map((each) => each.id);
      const slideId = docAgentSlideToShow(docAgentChangedSlides(marks), order, slide?.id);
      if (slideId !== null) setShown({ id: slideId, index: order.indexOf(slideId) });
    },
  });

  useEffect(() => {
    if (slide !== undefined) {
      link.setPlace({ kind: "slides", slides: { slideId: slide.id, objectIds: [], text: null } });
    }
  }, [link, slide]);

  // The doc's images the slides draw: read once each, drawn when they come.
  const imageIds = useMemo(() => deckImageIds(deck), [deck]);
  useEffect(() => {
    let cancelled = false;
    for (const imageId of imageIds) {
      if (assets[imageId] !== undefined) continue;
      void docs.media.imageDataUrl(docId, imageId).then((dataUrl) => {
        if (cancelled || dataUrl === null) return;
        setAssets((known) =>
          known[imageId] !== undefined
            ? known
            : { ...known, [imageId]: { dataUrl, mimeType: mimeTypeOfDataUrl(dataUrl) } },
        );
      });
    }
    return () => {
      cancelled = true;
    };
  }, [docs, docId, imageIds, assets]);

  const svgs = useMemo(() => {
    if (count === 0) return emptyDeckSvg;
    const charts = studioSlidesInlineCharts(deck);
    const drawn = new Map<string, string>();
    deck.slides.forEach((each, slideIndex) => {
      drawn.set(
        each.id,
        renderStudioSlideSvg({
          slide: each,
          theme: deck.theme,
          charts,
          resolvedAssets: assets,
          slideIndex,
        }),
      );
    });
    return drawn;
  }, [deck, count, assets]);

  // Keep the horizontal stage aligned whenever the selected slide index moves
  // (after adding/deleting a slide or remote inserts/deletes before it).
  const stageSize = fitSlide(stageWidth, stageWidth);
  useEffect(() => {
    if (count === 0 || stageSize.width <= 0) return;
    if (stageIndex.current === current) return;
    stageIndex.current = current;
    stage.current?.scrollToIndex({ index: current, animated: true });
  }, [current, count, stageSize.width]);

  // The comment an Inbox item or a notification asked for opens once per tap.
  useEffect(() => {
    if (commentFocus !== undefined) link.comments.focusComment(commentFocus.commentId);
  }, [link, commentFocus]);

  if (view.gone !== null) {
    return (
      <DocGoneView
        gone={view.gone}
        kind="slides"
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

  const goTo = (next: number) => {
    const target = clampSlideIndex(next, count);
    stageIndex.current = target;
    setIndex(target);
    stage.current?.scrollToIndex({ index: target, animated: true });
  };

  /** Writes Studio's commands into the copy; says why when they could not apply. */
  const apply = (commands: Parameters<typeof applyDeckCommands>[1]) => {
    const refused = link.edit((ydoc) => applyDeckCommands(ydoc, commands));
    setProblem(refused === undefined ? "You can only view this deck now." : refused);
    return refused === null;
  };

  const openEdit = (target: EditTarget) => {
    setDraft(target.baseText);
    setEditConflict(false);
    setEditing(target);
  };

  const saveEdit = () => {
    if (editing === null) return;
    const target = deck.slides.find((each) => each.id === editing.slideId);
    if (target === undefined) {
      setEditing(null);
      setEditConflict(false);
      setProblem("That slide isn't in the deck any more.");
      return;
    }
    if (editing.kind === "notes") {
      const liveNotes = target.notes ?? "";
      const merged = editConflict
        ? { kind: "merged" as const, text: draft }
        : mergeConcurrentText(editing.baseText, liveNotes, draft);
      if (merged.kind === "unchanged") {
        setEditing(null);
        setEditConflict(false);
        return;
      }
      if (merged.kind === "conflict") {
        setEditConflict(true);
        return;
      }
      if (apply([{ type: "set_notes", slideId: target.id, notes: merged.text }])) {
        setEditing(null);
        setEditConflict(false);
      }
      return;
    }
    const element = target.elements.find((each) => each.id === editing.elementId);
    if (element === undefined || element.kind !== "text") {
      setEditing(null);
      setEditConflict(false);
      setProblem("That text box isn't on the slide any more.");
      return;
    }
    const liveText = paragraphsText(element.paragraphs);
    const merged = editConflict
      ? { kind: "merged" as const, text: draft }
      : mergeConcurrentText(editing.baseText, liveText, draft);
    if (merged.kind === "unchanged") {
      setEditing(null);
      setEditConflict(false);
      return;
    }
    if (merged.kind === "conflict") {
      setEditConflict(true);
      return;
    }
    if (apply(textBoxEditCommands(target.id, element, merged.text))) {
      setEditing(null);
      setEditConflict(false);
    }
  };

  const fromOptions = (then: () => void) => {
    afterOptions.current = then;
    setOptionsOpen(false);
  };

  const textBoxes = slide === undefined ? [] : slideTextBoxes(slide);
  const pins =
    slide === undefined || !commentsView.enabled ? [] : slideCommentPins(slide, anchors, openIds);
  const title = view.title;
  const change = slide === undefined ? undefined : changedSlides.get(slide.id);
  const wordsBefore = new Map(
    (change?.objects ?? []).flatMap(({ id, was }) =>
      was === null || was === "" ? [] : [[id, was] as const],
    ),
  );
  /** Of a shape, a table or a chart, which the list of text boxes below leaves out. */
  const otherWordsBefore = [...wordsBefore].filter(
    ([id]) => !textBoxes.some(({ elementId }) => elementId === id),
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <StudioDocHeader
        title={title}
        subtitle={slideCounter(current, count)}
        link={link}
        {...(view.canEdit ? { onTitlePress: () => askToRename(link, title, "deck") } : {})}
      >
        {count === 0 ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Present"
            accessibilityHint="Shows the slides full screen"
            hitSlop={6}
            onPress={() => setPresenting(true)}
            style={({ pressed }) => [
              styles.presentPill,
              {
                backgroundColor: colors.actionSoft,
                opacity: pressed ? 0.85 : 1,
                gap: spacing.xs,
              },
            ]}
          >
            <Play size={14} color={colors.action} strokeWidth={iconStroke.strong} />
            <AppText variant="footnote" style={[styles.strong, { color: colors.action }]}>
              Present
            </AppText>
          </Pressable>
        )}
        <RoundIconButton
          accessibilityLabel="Deck options"
          accessibilityHint="Rename, comments, and adding or deleting slides"
          onPress={() => setOptionsOpen(true)}
        >
          <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
      </StudioDocHeader>
      {agentRunsStrip}

      {problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner
            tone="problem"
            message={problem}
            actionLabel="Dismiss"
            onAction={() => setProblem(null)}
          />
        </View>
      )}

      <ScrollView
        contentContainerStyle={{ paddingBottom: spacing.lg }}
        keyboardShouldPersistTaps="handled"
      >
        <View
          style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.md }}
          onLayout={(event) => setStageWidth(event.nativeEvent.layout.width - spacing.lg * 2)}
        >
          {count === 0 ? (
            <View
              style={[
                styles.emptyStage,
                {
                  height: stageSize.height || 180,
                  borderRadius: radii.lg,
                  borderColor: colors.border,
                  backgroundColor: colors.surface,
                  gap: spacing.md,
                },
              ]}
            >
              <AppText color="secondary" align="center">
                {view.opened && view.synced
                  ? "This deck has no slides yet."
                  : view.opened
                    ? "Loading slides…"
                    : "Opening deck…"}
              </AppText>
              {view.canEdit && view.synced ? (
                <Button
                  label="Add a slide"
                  variant="secondary"
                  onPress={() => apply([firstSlideCommand()])}
                />
              ) : null}
            </View>
          ) : stageSize.width > 0 ? (
            <FlatList
              ref={stage}
              data={deck.slides}
              keyExtractor={(each) => each.id}
              horizontal
              pagingEnabled
              showsHorizontalScrollIndicator={false}
              initialNumToRender={1}
              windowSize={3}
              initialScrollIndex={current}
              getItemLayout={(_, at) => ({
                length: stageSize.width,
                offset: stageSize.width * at,
                index: at,
              })}
              onMomentumScrollEnd={(event) => {
                const next = clampSlideIndex(
                  Math.round(event.nativeEvent.contentOffset.x / stageSize.width),
                  count,
                );
                stageIndex.current = next;
                setIndex(next);
              }}
              onScrollToIndexFailed={({ index: targetIndex }) => {
                stage.current?.scrollToOffset({
                  offset: targetIndex * stageSize.width,
                  animated: false,
                });
              }}
              style={{ width: stageSize.width, height: stageSize.height, borderRadius: radii.lg }}
              renderItem={({ item, index: at }) => (
                <Pressable
                  accessibilityRole="imagebutton"
                  accessibilityLabel={`Slide ${at + 1} of ${count}`}
                  accessibilityHint="Shows the slides full screen"
                  onPress={() => setPresenting(true)}
                  style={{ width: stageSize.width, height: stageSize.height }}
                >
                  <SlideCanvas
                    xml={svgs.get(item.id) ?? null}
                    width={stageSize.width}
                    height={stageSize.height}
                  />
                  {at === current && change !== undefined ? (
                    <ChangedObjects slide={item} change={change} width={stageSize.width} />
                  ) : null}
                  {at === current
                    ? pins.map((pin) => (
                        <Pressable
                          key={pin.key}
                          accessibilityRole="button"
                          accessibilityLabel={commentsButtonLabel(pin.commentIds.length)}
                          hitSlop={8}
                          onPress={() => {
                            const first = pin.commentIds[0];
                            if (first !== undefined) link.comments.selectFromDoc(first);
                          }}
                          style={[
                            styles.pin,
                            {
                              left: pin.x * stageSize.width - 12,
                              top: pin.y * stageSize.height - 12,
                              backgroundColor: colors.secondary,
                              borderColor: colors.surface,
                            },
                          ]}
                        >
                          <AppText variant="caption" color="onAction" style={styles.strong}>
                            {String(pin.commentIds.length)}
                          </AppText>
                        </Pressable>
                      ))
                    : null}
                </Pressable>
              )}
            />
          ) : null}
        </View>

        {slide === undefined ? null : (
          <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.lg, gap: spacing.md }}>
            <Panel
              label="Speaker notes"
              {...(view.canEdit
                ? {
                    onPress: () =>
                      openEdit({ kind: "notes", slideId: slide.id, baseText: slide.notes ?? "" }),
                  }
                : {})}
            >
              <AppText color={slide.notes?.trim() ? "onSurface" : "secondary"}>
                {slide.notes?.trim() ? slide.notes : view.canEdit ? "Add notes" : "No notes"}
              </AppText>
            </Panel>
            {textBoxes.length === 0 && otherWordsBefore.length === 0 ? null : (
              <Panel label="Text on this slide">
                <View style={{ gap: spacing.xs }}>
                  {textBoxes.map((box) => (
                    <Pressable
                      key={box.elementId}
                      accessibilityRole={view.canEdit ? "button" : "text"}
                      accessibilityLabel={`${box.text.trim() === "" ? "Empty text box" : box.text}${beforeWords(wordsBefore.get(box.elementId))}`}
                      {...(view.canEdit ? { accessibilityHint: "Edits this text" } : {})}
                      disabled={!view.canEdit}
                      onPress={() =>
                        openEdit({
                          kind: "text",
                          slideId: slide.id,
                          elementId: box.elementId,
                          baseText: box.text,
                        })
                      }
                      style={({ pressed }) => [
                        styles.textBox,
                        {
                          borderRadius: radii.md,
                          backgroundColor: pressed ? colors.hover : colors.surfaceMuted,
                          gap: spacing.sm,
                        },
                      ]}
                    >
                      <View style={styles.fill}>
                        {wordsBefore.has(box.elementId) ? (
                          <AppText
                            variant="footnote"
                            color="secondary"
                            numberOfLines={2}
                            style={styles.earlier}
                          >
                            {wordsBefore.get(box.elementId)}
                          </AppText>
                        ) : null}
                        <AppText numberOfLines={2}>
                          {box.text.trim() === "" ? "Empty text box" : box.text}
                        </AppText>
                      </View>
                      {view.canEdit ? (
                        <Pencil
                          size={14}
                          color={colors.secondary}
                          strokeWidth={iconStroke.regular}
                        />
                      ) : null}
                    </Pressable>
                  ))}
                  {otherWordsBefore.map(([id, was]) => (
                    <View key={id} accessible accessibilityLabel={`Before: ${was}`}>
                      <AppText
                        variant="footnote"
                        color="secondary"
                        numberOfLines={2}
                        style={[styles.earlier, styles.earlierAlone]}
                      >
                        {was}
                      </AppText>
                    </View>
                  ))}
                </View>
              </Panel>
            )}
          </View>
        )}
      </ScrollView>

      {count === 0 ? null : (
        <View
          style={[
            styles.filmstrip,
            {
              borderTopColor: colors.border,
              backgroundColor: colors.surface,
              paddingBottom: Math.max(insets.bottom, spacing.sm),
            },
          ]}
        >
          <FlatList
            data={deck.slides}
            keyExtractor={(each) => each.id}
            horizontal
            showsHorizontalScrollIndicator={false}
            initialNumToRender={6}
            contentContainerStyle={{
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
              gap: spacing.sm,
            }}
            renderItem={({ item, index: at }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Slide ${at + 1}${slideChangeWords(changedSlides.get(item.id))}`}
                accessibilityState={{ selected: at === current }}
                onPress={() => goTo(at)}
                style={styles.thumbWrap}
              >
                {changedSlides.has(item.id) ? (
                  <View style={[styles.thumbChanged, { backgroundColor: colors.controlBorder }]} />
                ) : null}
                <View
                  style={[
                    styles.thumb,
                    {
                      borderColor: at === current ? colors.link : colors.border,
                      borderWidth: at === current ? 2 : StyleSheet.hairlineWidth,
                    },
                  ]}
                >
                  <SlideCanvas
                    xml={svgs.get(item.id) ?? null}
                    width={thumbWidth}
                    height={thumbHeight}
                  />
                </View>
                <AppText
                  variant="caption"
                  color={at === current ? "onSurface" : "secondary"}
                  align="center"
                >
                  {String(at + 1)}
                </AppText>
              </Pressable>
            )}
          />
        </View>
      )}

      <PresentModal
        visible={presenting && count > 0}
        slides={deck.slides}
        svgs={svgs}
        index={current}
        onIndex={goTo}
        onClose={() => setPresenting(false)}
      />

      <CompactSheet
        visible={optionsOpen}
        title={docTitleOf(title)}
        subtitle={slideCounter(current, count)}
        onClose={() => setOptionsOpen(false)}
        onDismiss={() => {
          const next = afterOptions.current;
          afterOptions.current = null;
          next?.();
        }}
      >
        <SheetActions
          actions={[
            ...(view.canEdit
              ? [
                  {
                    key: "rename",
                    label: "Rename deck",
                    Glyph: Pencil,
                    onPress: () => fromOptions(() => askToRename(link, title, "deck")),
                  },
                ]
              : []),
            ...(commentsView.enabled
              ? [
                  {
                    key: "comments",
                    label: commentsButtonLabel(commentsView.openCount),
                    Glyph: MessageSquare,
                    onPress: () => fromOptions(link.comments.openSheet),
                  },
                ]
              : []),
            ...(view.canEdit
              ? [
                  {
                    key: "add",
                    label: "Add slide",
                    Glyph: Plus,
                    onPress: () =>
                      fromOptions(() => {
                        const slideId = newSpaceSlideId();
                        const at = count === 0 ? 0 : current + 1;
                        if (apply([addSlideCommand(at - 1, slideId)])) {
                          setShown({ id: slideId, index: at });
                        }
                      }),
                  },
                ]
              : []),
            ...(view.canEdit && count > 1 && slide !== undefined
              ? [
                  {
                    key: "delete",
                    label: "Delete this slide",
                    Glyph: Trash2,
                    destructive: true,
                    onPress: () =>
                      fromOptions(() => {
                        apply([{ type: "remove_slide", slideId: slide.id }]);
                      }),
                  },
                ]
              : []),
          ]}
        />
      </CompactSheet>

      <CompactSheet
        visible={editing !== null}
        title={editing?.kind === "notes" ? "Speaker notes" : "Edit text"}
        onClose={() => {
          setEditing(null);
          setEditConflict(false);
        }}
      >
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={{ gap: spacing.md }}>
            {editConflict ? (
              <Banner
                tone="problem"
                message="Someone else edited this while you were typing. Tap Save again to replace their edit, or close to keep theirs."
              />
            ) : null}
            <TextInput
              accessibilityLabel={editing?.kind === "notes" ? "Speaker notes" : "Text"}
              value={draft}
              onChangeText={(value) => {
                setDraft(value);
                if (editConflict) setEditConflict(false);
              }}
              multiline
              autoFocus
              textAlignVertical="top"
              placeholder={editing?.kind === "notes" ? "What to say on this slide" : "Text"}
              placeholderTextColor={colors.secondary}
              style={[
                styles.editor,
                {
                  borderRadius: radii.lg,
                  borderColor: colors.border,
                  backgroundColor: colors.surfacePaper,
                  color: colors.onSurface,
                },
              ]}
            />
            <Button
              label={editConflict ? "Replace their edit" : "Save"}
              onPress={saveEdit}
              disabled={!view.canEdit}
            />
          </View>
        </KeyboardAvoidingView>
      </CompactSheet>

      <DocCommentsSheet comments={link.comments} view={commentsView} people={people} />
    </SafeAreaView>
  );
}

/** ", before: …", after the words of a text box an agent changed. */
const beforeWords = (was: string | undefined): string =>
  was === undefined ? "" : `, before: ${was}`;

/** ", changed", after the number of a slide an agent changed. */
const slideChangeWords = (change: DocAgentChangedSlide | undefined): string =>
  change === undefined ? "" : `, ${change.kind}`;

/** An outline round each object an agent changed; what it said before is under the slide, where it can be read. */
function ChangedObjects({
  slide,
  change,
  width,
}: {
  readonly slide: StudioSlide;
  readonly change: DocAgentChangedSlide;
  readonly width: number;
}) {
  const { colors } = useTheme();
  const scale = width / studioSlideWidth;
  const changed = new Set(change.objects.map(({ id }) => id));
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {slide.elements.flatMap((element) => {
        if (!changed.has(element.id)) return [];
        const box = elementBox(element);
        return [
          <View
            key={element.id}
            style={[
              styles.changedObject,
              {
                left: box.x * scale - 3,
                top: box.y * scale - 3,
                width: box.width * scale + 6,
                height: box.height * scale + 6,
                borderColor: colors.controlBorder,
                transform: [{ rotate: `${box.rotation}deg` }],
              },
            ]}
          />,
        ];
      })}
    </View>
  );
}

const thumbWidth = 96;
const thumbHeight = 54;

/** One slide drawn from its SVG, or a quiet ground while it is not drawn yet. */
const SlideCanvas = memo(function SlideCanvas({
  xml,
  width,
  height,
}: {
  readonly xml: string | null;
  readonly width: number;
  readonly height: number;
}) {
  const { colors } = useTheme();
  return xml === null ? (
    <View style={{ width, height, backgroundColor: colors.surfaceMuted }} />
  ) : (
    // A slide's text and pictures never reach session replay: an SVG is no text input or image to mask.
    <PostHogMaskView style={{ width, height }}>
      <SvgXml xml={xml} width={width} height={height} />
    </PostHogMaskView>
  );
});

/** A quiet card under the slide with a small heading. */
function Panel({
  label,
  onPress,
  children,
}: {
  readonly label: string;
  readonly onPress?: () => void;
  readonly children: ReactNode;
}) {
  const { colors, spacing, radii } = useTheme();
  const body = (
    <>
      <AppText variant="label" color="secondary" style={styles.upper}>
        {label}
      </AppText>
      {children}
    </>
  );
  const box = {
    borderRadius: radii.lg,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  };
  return onPress === undefined ? (
    <View style={[styles.panel, box, { backgroundColor: colors.surface }]}>{body}</View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Edits it"
      onPress={onPress}
      style={({ pressed }) => [
        styles.panel,
        box,
        { backgroundColor: pressed ? colors.hover : colors.surface },
      ]}
    >
      {body}
    </Pressable>
  );
}

/** Present: the slide edge to edge on black, turned with a tap or a swipe, in either orientation. */
function PresentModal({
  visible,
  slides,
  svgs,
  index,
  onIndex,
  onClose,
}: {
  readonly visible: boolean;
  readonly slides: ReadonlyArray<StudioSlide>;
  readonly svgs: ReadonlyMap<string, string>;
  readonly index: number;
  readonly onIndex: (index: number) => void;
  readonly onClose: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const touchStart = useRef<number | null>(null);
  const size = fitSlide(width, height);
  const slide = slides[index];
  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View
        style={styles.present}
        onTouchStart={(event) => {
          touchStart.current = event.nativeEvent.pageX;
        }}
        onTouchEnd={(event) => {
          const start = touchStart.current;
          touchStart.current = null;
          if (start === null) return;
          const moved = event.nativeEvent.pageX - start;
          if (Math.abs(moved) > 40) {
            onIndex(moved < 0 ? index + 1 : index - 1);
          } else {
            onIndex(event.nativeEvent.pageX > width / 2 ? index + 1 : index - 1);
          }
        }}
        accessibilityLabel={`Slide ${index + 1} of ${slides.length}`}
        accessibilityHint="Tap the right side for the next slide, the left side for the one before"
      >
        {slide === undefined ? null : (
          // Never in session replay, as `SlideCanvas`.
          <PostHogMaskView style={{ width: size.width, height: size.height }}>
            <SvgXml xml={svgs.get(slide.id) ?? null} width={size.width} height={size.height} />
          </PostHogMaskView>
        )}
      </View>
      <View
        pointerEvents="box-none"
        style={[
          styles.presentBar,
          {
            top: Math.max(insets.top, 12),
            left: Math.max(insets.left, 16),
            right: Math.max(insets.right, 16),
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Done"
          hitSlop={6}
          onPress={onClose}
          style={styles.presentDone}
        >
          <X size={14} color="#FFFFFF" strokeWidth={iconStroke.strong} />
          <AppText variant="footnote" style={styles.presentText}>
            Done
          </AppText>
        </Pressable>
        <View style={styles.presentCount}>
          <AppText variant="footnote" style={[styles.presentText, styles.mono]}>
            {presentCounter(index, slides.length)}
          </AppText>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  strong: { fontWeight: "600" },
  upper: { textTransform: "uppercase" },
  mono: { fontFamily: fontFamilies.mono },
  presentPill: {
    flexDirection: "row",
    alignItems: "center",
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 16,
  },
  emptyStage: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
  },
  pin: {
    position: "absolute",
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  panel: { borderWidth: StyleSheet.hairlineWidth },
  textBox: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  filmstrip: { borderTopWidth: StyleSheet.hairlineWidth },
  thumbWrap: { gap: 4 },
  thumbChanged: {
    position: "absolute",
    left: -6,
    top: 2,
    width: 2,
    height: thumbHeight - 4,
    borderRadius: 1,
  },
  changedObject: { position: "absolute", borderWidth: 2, borderRadius: 2 },
  earlier: { textDecorationLine: "line-through" },
  earlierAlone: { paddingHorizontal: 12 },
  thumb: { width: thumbWidth, height: thumbHeight, borderRadius: 6, overflow: "hidden" },
  editor: {
    minHeight: 140,
    maxHeight: 280,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 16,
    lineHeight: 22,
  },
  present: { flex: 1, backgroundColor: "#000000", alignItems: "center", justifyContent: "center" },
  presentBar: {
    position: "absolute",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  presentDone: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 34,
    paddingHorizontal: 14,
    borderRadius: 17,
    backgroundColor: "rgba(255, 255, 255, 0.16)",
  },
  presentCount: {
    height: 30,
    paddingHorizontal: 12,
    borderRadius: 15,
    justifyContent: "center",
    backgroundColor: "rgba(255, 255, 255, 0.12)",
  },
  presentText: { color: "#FFFFFF", fontWeight: "600" },
});
