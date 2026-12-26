import { sharedFromWords, type SharedWithMeTab } from "@zeke/shared/docPlaces";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { sharedWithMeDocs, sharedWithMePills } from "../src/lib/spacesModel.ts";
import { DocRow, PlaceHome } from "../src/screens/PlaceHome.tsx";
import { useDocActions } from "../src/screens/useDocActions.ts";
import { useLeave } from "../src/screens/useLeave.ts";
import { useDocsList, useSpaces } from "../src/state/AppSessionProvider.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Shared with me: the docs other people shared with the person, or with a
 * channel they are in, newest change first, each saying who it came from
 * and through which channel. They live in their owner's Personal, so
 * nothing is made here.
 */
export default function SharedWithMe() {
  const leave = useLeave();
  const { docsList, actions } = useDocsList();
  const { spaces } = useSpaces();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [tab, setTab] = useState<SharedWithMeTab>("all");

  useFocusEffect(
    useCallback(() => {
      void actions.refreshUnsent();
    }, [actions]),
  );

  const docs = sharedWithMeDocs(docsList.docs, tab);
  const unsent = new Set(docsList.unsentDocIds);

  return (
    <PlaceHome
      title="Shared with me"
      description="Docs people shared with you, or with a channel you're in."
      access={null}
      pills={sharedWithMePills(docsList.docs).map((pill) => ({
        key: pill.tab,
        label: pill.label,
        selected: tab === pill.tab,
        onPress: () => setTab(pill.tab),
      }))}
      problem={docActions.problem}
      onDismissProblem={docActions.dismissProblem}
      listProblem={
        docsList.problem === null
          ? null
          : { message: docsList.problem, onTryAgain: () => void actions.refresh() }
      }
      loading={docsList.status !== "ready"}
      empty={docs.length === 0 ? { words: "Nothing shared with you yet." } : null}
      onRefresh={actions.refresh}
      onBack={leave}
    >
      {docs.map((doc) => (
        <DocRow
          key={doc.id}
          doc={doc}
          note={sharedFromWords(doc)}
          now={now}
          unsent={unsent}
          hereNow={spaces.hereNow}
          actions={docActions}
        />
      ))}
    </PlaceHome>
  );
}
