import { peopleAddableToSpace } from "@zeke/shared/docPlaces";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type SharePerson, sharePeopleOf } from "../lib/docShareModel.ts";
import type { ConversationCandidate } from "../lib/wire.ts";
import {
  useWorkspaceActions,
  useWorkspacePart,
  useWorkspaceRole,
} from "../state/AppSessionProvider.tsx";
import { peoplePart } from "../state/workspaceParts.ts";

/** Who may be added to a Space: `loading` and `failed` only for a guest, whose people are asked for. */
export interface AddablePeople {
  readonly status: "ready" | "loading" | "failed";
  readonly people: ReadonlyArray<SharePerson>;
  readonly retry: () => void;
}

/**
 * The people a Space's pickers offer (`peopleAddableToSpace`). The workspace's
 * people include some a guest may not add, so a guest's are read each time
 * the picker's sheet opens (`open`), the last answer standing until then.
 */
export const useAddablePeople = (open: boolean, now: number): AddablePeople => {
  const workspace = useWorkspacePart(peoplePart);
  const actions = useWorkspaceActions();
  const role = useWorkspaceRole();
  const [answer, setAnswer] = useState<
    | { readonly status: "loading" | "failed" }
    | { readonly status: "ready"; readonly people: ReadonlyArray<ConversationCandidate> }
  >({ status: "loading" });
  /** Grows with every read, so an older answer never replaces a newer one. */
  const reads = useRef(0);

  const read = useCallback(() => {
    reads.current += 1;
    const mine = reads.current;
    void actions.loadCandidates().then((result) => {
      if (mine === reads.current) {
        setAnswer(result.ok ? { status: "ready", people: result.value } : { status: "failed" });
      }
    });
  }, [actions]);

  const asks = open && role === "guest";
  useEffect(() => {
    if (asks) {
      read();
    }
    return () => {
      reads.current += 1;
    };
  }, [asks, read]);

  const messageable = answer.status === "ready" ? answer.people : undefined;
  const people = useMemo(
    () =>
      peopleAddableToSpace(
        sharePeopleOf(workspace.members, workspace.accountId, now),
        // Until the role is known, only who a guest could add.
        role ?? "guest",
        messageable,
      ),
    [workspace.members, workspace.accountId, now, role, messageable],
  );
  return {
    status: role === null ? "loading" : role === "guest" ? answer.status : "ready",
    people,
    retry: () => {
      setAnswer({ status: "loading" });
      read();
    },
  };
};
