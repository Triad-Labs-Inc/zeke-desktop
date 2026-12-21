import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { searchMaxQueryLength, searchTextParts } from "@zeke/shared/searchQuery";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  type ListRenderItemInfo,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  blockedNoticeOf,
  fileTypeOptions,
  noResultsText,
  otherSort,
  personDetailOf,
  type RecoveryAction,
  recoveryActionsOf,
  scopeChipLabel,
  type SearchScope,
  searchHitKey,
  searchHitPath,
  type SearchRowView,
  searchRowOf,
  searchTabOptions,
  sortLabels,
  tabFilterTokensOf,
  tabNarrows,
  tabTakesHas,
} from "../src/lib/searchModel.ts";
import { isUuid, type SearchHit } from "../src/lib/wire.ts";
import { SearchResultRow } from "../src/screens/SearchResultRow.tsx";
import { useAppSession, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import { useWorkspaceSearch } from "../src/state/useChat.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../src/theme/tokens.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import { Divider } from "../src/ui/Divider.tsx";
import { ArrowRight, Search as SearchIcon, X } from "../src/ui/icons.ts";
import { PillTabs } from "../src/ui/PillTabs.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Search the workspace: messages, docs, files, channels and people the
 * person may read now. The box takes words and `in:#channel`, `from:@person`,
 * `has:file`, `has:link` and `is:pinned`; filters show as chips that come
 * off with a tap (Docs take no `has:`). A tap on a hit opens its channel or
 * thread, a doc, a channel, or a direct message with the person.
 *
 * Opened from a channel's Search button (`?channelId=&channelLabel=`, Paper
 * M2), it looks in that channel: its `in:#design` chip sits in the box, and
 * taking it off (or "Search all of …" below the results) searches the whole
 * workspace with the same words. Pinned alone lists the channel's pins.
 */
const firstParam = (value: string | ReadonlyArray<string> | undefined): string | undefined =>
  typeof value === "string" ? value : value?.[0];

export default function Search() {
  const params = useLocalSearchParams<{
    channelId?: string | string[];
    channelLabel?: string | string[];
  }>();
  const { workspace } = useWorkspace();
  const rawChannelId = firstParam(params.channelId);
  const rawLabel = firstParam(params.channelLabel);
  const channelId = isUuid(rawChannelId) ? rawChannelId : null;
  const scope: SearchScope | null = (() => {
    if (channelId === null) {
      return null;
    }
    if (typeof rawLabel === "string" && rawLabel.trim() !== "") {
      return { channelId, label: rawLabel.trim() };
    }
    const channel = workspace.channels.find(({ id }) => id === channelId);
    const conversation = [...workspace.conversations, ...workspace.hiddenConversations].find(
      ({ id }) => id === channelId,
    );
    const label =
      channel !== undefined
        ? `#${channel.name}`
        : conversation !== undefined
          ? conversationTitleOf(conversation, workspace.accountId ?? "")
          : "this channel";
    return { channelId, label };
  })();
  return <SearchScreen key={channelId ?? ""} scope={scope} />;
}

function SearchScreen({ scope }: { readonly scope: SearchScope | null }) {
  const router = useRouter();
  const { colors, radii, spacing, typography } = useTheme();
  const { session } = useAppSession();
  const { workspace, actions: workspaceActions } = useWorkspace();
  const { search, actions } = useWorkspaceSearch(scope);
  const input = useRef<TextInputInstance>(null);
  const now = useMinuteClock();
  const [opening, setOpening] = useState<string | null>(null);
  const [openProblem, setOpenProblem] = useState<string | null>(null);
  const opens = useRef(0);

  useEffect(() => {
    return () => {
      opens.current += 1;
    };
  }, []);

  const workspaceName =
    session.workspaces.status === "loaded"
      ? (session.workspaces.workspaces.find(({ id }) => id === workspace.workspaceId)?.name ?? "")
      : "";
  const { query, controls, plan } = search;
  const narrows = tabNarrows(controls.tab);
  const typed = tabFilterTokensOf(search.query, controls.tab);
  // Docs take `in:` (shared with that channel) and `from:` (their owner), never `has:`.
  const takesHas = tabTakesHas(controls.tab);
  const viewerId = workspace.accountId ?? "";

  const rowsByKey = useMemo(() => {
    const parts = searchTextParts(query.text);
    const memberNames = new Map(workspace.members.map((member) => [member.userId, member.name]));
    const context = {
      viewerId,
      now,
      parts,
      nameOf: (userId: string) => memberNames.get(userId),
    };
    const rows = new Map<string, SearchRowView>();
    for (const hit of search.hits) {
      rows.set(searchHitKey(hit), searchRowOf(hit, context));
    }
    return rows;
  }, [search.hits, query.text, now, viewerId, workspace.members]);

  const onPressHit = useCallback(
    (hit: SearchHit) => {
      opens.current += 1;
      const mine = opens.current;
      const path = searchHitPath(hit);
      if (path !== null) {
        setOpening(null);
        router.push(path);
        return;
      }
      if (hit["_tag"] !== "SearchPersonHit") {
        return;
      }
      setOpening(hit.userId);
      setOpenProblem(null);
      void workspaceActions.openConversation(hit.isSelf ? [] : [hit.userId]).then((result) => {
        if (mine !== opens.current) {
          return;
        }
        setOpening(null);
        if (result.ok) {
          router.push(`/channel/${encodeURIComponent(result.value)}`);
        } else {
          setOpenProblem(result.problem);
        }
      });
    },
    [router, workspaceActions],
  );

  const renderHit = useCallback(
    ({ item }: ListRenderItemInfo<SearchHit>) => {
      const row = rowsByKey.get(searchHitKey(item));
      if (row === undefined) {
        return null;
      }
      return (
        <SearchResultRow
          hit={item}
          row={row}
          busy={item["_tag"] === "SearchPersonHit" && opening === item.userId}
          onPress={onPressHit}
        />
      );
    },
    [rowsByKey, opening, onPressHit],
  );

  const recover = (action: RecoveryAction) => {
    switch (action.kind) {
      case "remove":
        actions.removeFilter(action.filter);
        return;
      case "reset-type":
        actions.setFileType("all");
        return;
      case "messages":
        actions.setTab("messages");
        return;
      case "unpin":
        actions.setPinnedFilter(false);
        return;
      case "unscope":
        actions.clearScope();
        return;
      default:
        actions.clear();
        input.current?.focus();
    }
  };

  const startOperator = (operator: "in" | "from") => {
    actions.startOperator(operator);
    input.current?.focus();
  };

  const notices = (
    <>
      {plan.kind === "unresolved" ? (
        <Banner
          tone="info"
          message={blockedNoticeOf(plan) ?? ""}
          actionLabel="Remove filter"
          onAction={() => actions.removeFilter(plan.filter)}
        />
      ) : null}
      {plan.kind === "channels-unreachable" ? (
        <Banner
          tone="offline"
          message={blockedNoticeOf(plan) ?? ""}
          actionLabel="Try again"
          onAction={actions.retryPublicChannels}
        />
      ) : null}
      {search.status === "error" && search.problem !== null ? (
        <Banner
          tone="problem"
          message={search.problem}
          actionLabel="Try again"
          onAction={actions.retry}
        />
      ) : null}
      {openProblem === null ? null : (
        <Banner
          tone="problem"
          message={openProblem}
          actionLabel="Dismiss"
          onAction={() => setOpenProblem(null)}
        />
      )}
    </>
  );

  // Drawn as the list's empty slot (a blocked search has no hits), so any number of matches scroll.
  const ambiguousPicker =
    plan.kind === "ambiguous-author" ? (
      <View style={{ paddingHorizontal: spacing.lg, gap: spacing.sm }}>
        <AppText variant="footnote" color="secondary">
          {blockedNoticeOf(plan)}
        </AppText>
        <View
          style={{
            borderRadius: radii.md,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.border,
            backgroundColor: colors.surface,
          }}
        >
          {plan.matches.map((person, index) => {
            const detail = personDetailOf(person, plan.matches);
            return (
              <View key={person.userId}>
                {index === 0 ? null : <Divider inset={spacing.md} />}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Search messages from ${person.name}${detail === null ? "" : `, ${detail}`}`}
                  onPress={() => actions.pickAuthor(person)}
                  style={({ pressed }) => ({
                    padding: spacing.md,
                    gap: 2,
                    backgroundColor: pressed ? colors.hover : "transparent",
                  })}
                >
                  <AppText variant="callout">{person.name}</AppText>
                  {detail === null ? null : (
                    <AppText variant="caption" color="secondary">
                      {detail}
                    </AppText>
                  )}
                </Pressable>
              </View>
            );
          })}
        </View>
      </View>
    ) : null;

  // Prefer the latest hydrated label when `scope` matches the active channel
  // scope, and hide the channel chip whenever an explicit `in:` operator or a
  // non-narrowing tab (Channels/People) takes precedence.
  const activeScope =
    search.scope !== null && scope !== null && search.scope.channelId === scope.channelId
      ? { channelId: search.scope.channelId, label: scope.label }
      : search.scope;
  const scoped = activeScope !== null && narrows && query.inChannel === null ? activeScope : null;
  const searchAll =
    scoped === null ? null : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Search all of ${workspaceName === "" ? "this workspace" : workspaceName}`}
        onPress={actions.clearScope}
        style={({ pressed }) => [
          styles.searchAll,
          {
            gap: spacing.xs,
            padding: spacing.md,
            borderRadius: radii.md,
            backgroundColor: pressed ? colors.hover : "transparent",
          },
        ]}
      >
        <AppText variant="footnote" color="mention">
          {`Search all of ${workspaceName === "" ? "this workspace" : workspaceName}`}
        </AppText>
        <ArrowRight size={14} color={colors.mention} strokeWidth={iconStroke.regular} />
      </Pressable>
    );

  const empty = (() => {
    switch (search.status) {
      case "idle":
        if (scoped !== null) {
          return (
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
              <AppText variant="headline" align="center">
                {`Search ${scoped.label}`}
              </AppText>
              <AppText color="secondary" align="center">
                {`Find messages in ${scoped.label}, or pick Pinned to see its pinned messages.`}
              </AppText>
              {searchAll}
            </View>
          );
        }
        return (
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
            <AppText variant="headline" align="center">
              {workspaceName === "" ? "Search" : `Search ${workspaceName}`}
            </AppText>
            <AppText color="secondary" align="center">
              Find messages, docs, files, channels and people.
            </AppText>
            <View style={{ gap: spacing.xs }}>
              <AppText variant="footnote" color="secondary" align="center">
                in:#channel to look in one channel
              </AppText>
              <AppText variant="footnote" color="secondary" align="center">
                from:@person, or from:me, for someone's messages
              </AppText>
              <AppText variant="footnote" color="secondary" align="center">
                has:file or has:link for messages with them
              </AppText>
            </View>
          </View>
        );
      case "waiting":
      case "loading":
        return (
          <ActivityIndicator
            accessibilityLabel="Searching"
            color={colors.secondary}
            style={{ marginTop: spacing.xl }}
          />
        );
      case "ready": {
        const words = noResultsText(query, controls.tab);
        return (
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.sm }]}>
            <AppText variant="headline" align="center">
              {words.title}
            </AppText>
            <AppText color="secondary" align="center">
              {words.body}
            </AppText>
            <View style={[styles.recovery, { gap: spacing.sm, marginTop: spacing.sm }]}>
              {recoveryActionsOf(query, controls, scoped).map((action) => (
                <Chip
                  key={action.kind === "remove" ? `remove:${action.filter}` : action.kind}
                  label={action.label}
                  onPress={() => recover(action)}
                />
              ))}
            </View>
            {searchAll}
          </View>
        );
      }
      default:
        return undefined;
    }
  })();

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter, gap: spacing.md }]}>
        <View
          style={[
            styles.field,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
              paddingHorizontal: 14,
              gap: spacing.sm,
            },
          ]}
        >
          <SearchIcon size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
          {scoped === null ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Searching ${scoped.label}. Search the whole workspace instead`}
              onPress={actions.clearScope}
              hitSlop={6}
              style={[
                styles.scopeChip,
                { backgroundColor: colors.threadTint, borderColor: colors.border, gap: 4 },
              ]}
            >
              <AppText variant="footnote" numberOfLines={1} style={styles.scopeLabel}>
                {scopeChipLabel(scoped)}
              </AppText>
              <X size={12} color={colors.secondary} strokeWidth={iconStroke.regular} />
            </Pressable>
          )}
          <TextInput
            ref={input}
            accessibilityLabel="Search"
            value={search.text}
            onChangeText={actions.setText}
            onSubmitEditing={actions.submit}
            placeholder={
              scoped !== null
                ? "Search messages"
                : workspaceName === ""
                  ? "Search"
                  : `Search ${workspaceName}`
            }
            placeholderTextColor={colors.secondary}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            maxLength={searchMaxQueryLength}
            style={[typography.body, styles.input, { color: colors.onSurface }]}
          />
          {search.text === "" ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              onPress={() => {
                actions.clear();
                input.current?.focus();
              }}
              hitSlop={10}
            >
              <X size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
            </Pressable>
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            opens.current += 1;
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/home");
            }
          }}
          hitSlop={8}
        >
          <AppText variant="callout" color="mention">
            Cancel
          </AppText>
        </Pressable>
      </View>

      <PillTabs
        accessibilityLabel="Search results"
        value={controls.tab}
        onChange={actions.setTab}
        options={searchTabOptions}
        inset={spacing.gutter}
      />

      {narrows ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.noGrow}
          contentContainerStyle={{
            paddingHorizontal: spacing.gutter,
            paddingBottom: spacing.sm,
            gap: spacing.sm,
          }}
        >
          {typed.map((token) => (
            <Chip
              key={token.key}
              label={token.label}
              selected
              tone="thread"
              removable
              accessibilityLabel={`Remove filter ${token.label}`}
              onPress={() => actions.removeFilter(token.key)}
            />
          ))}
          {controls.tab === "messages" && query.isPinned ? (
            <Chip
              label="is:pinned"
              selected
              tone="thread"
              removable
              accessibilityLabel="Remove filter is:pinned"
              onPress={() => actions.setPinnedFilter(false)}
            />
          ) : null}
          {query.inChannel === null && scoped === null ? (
            <Chip label="In channel" onPress={() => startOperator("in")} />
          ) : null}
          {query.fromPerson === null ? (
            <Chip label="From person" onPress={() => startOperator("from")} />
          ) : null}
          {!takesHas || query.hasFile ? null : (
            <Chip label="Has file" onPress={() => actions.setHasFilter("hasFile", true)} />
          )}
          {!takesHas || query.hasLink ? null : (
            <Chip label="Has link" onPress={() => actions.setHasFilter("hasLink", true)} />
          )}
          {controls.tab !== "messages" || query.isPinned ? null : (
            <Chip
              label="Pinned"
              accessibilityLabel="Only pinned messages"
              onPress={() => actions.setPinnedFilter(true)}
            />
          )}
          <Chip
            label={`${sortLabels[controls.sort]} ⇅`}
            accessibilityLabel={`Sorted by ${sortLabels[controls.sort]}. Sort by ${sortLabels[otherSort(controls.sort)]} instead`}
            onPress={() => actions.setSort(otherSort(controls.sort))}
          />
        </ScrollView>
      ) : null}

      {controls.tab === "files" ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.noGrow}
          contentContainerStyle={{
            paddingHorizontal: spacing.gutter,
            paddingBottom: spacing.sm,
            gap: spacing.sm,
          }}
        >
          {fileTypeOptions.map((option) => (
            <Chip
              key={option.value}
              label={option.label}
              selected={option.value === controls.fileType}
              tone="thread"
              accessibilityLabel={`Show ${option.label.toLowerCase()}`}
              onPress={() => actions.setFileType(option.value)}
            />
          ))}
        </ScrollView>
      ) : null}

      <View style={{ paddingHorizontal: spacing.gutter, gap: spacing.sm }}>{notices}</View>

      <FlatList
        data={search.hits}
        keyExtractor={searchHitKey}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingTop: spacing.sm, paddingBottom: spacing.xl }}
        ListEmptyComponent={ambiguousPicker ?? empty}
        ListFooterComponent={
          search.hits.length === 0 ? undefined : (
            <View style={{ padding: spacing.lg, gap: spacing.sm }}>
              {search.moreProblem === null ? null : (
                <Banner
                  tone="problem"
                  message={search.moreProblem}
                  actionLabel="Try again"
                  onAction={() => {
                    void actions.loadMore();
                  }}
                />
              )}
              {search.hasMore ? (
                <Button
                  label="Show more"
                  variant="secondary"
                  busy={search.loadingMore}
                  onPress={() => {
                    void actions.loadMore();
                  }}
                />
              ) : null}
              {searchAll}
            </View>
          )
        }
        renderItem={renderHit}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { minHeight: 56, flexDirection: "row", alignItems: "center" },
  field: {
    flex: 1,
    minHeight: 44,
    borderRadius: 22,
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
  },
  input: { flex: 1, paddingVertical: 8 },
  noGrow: { flexGrow: 0 },
  center: { alignItems: "center", justifyContent: "center" },
  recovery: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center" },
  searchAll: { flexDirection: "row", alignItems: "center", alignSelf: "center" },
  scopeChip: {
    flexDirection: "row",
    alignItems: "center",
    maxWidth: 150,
    minHeight: 26,
    paddingHorizontal: 8,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeLabel: { flexShrink: 1 },
});
