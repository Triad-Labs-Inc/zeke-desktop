import { type RefObject, useState } from "react";
import type { ConnectionEncoded } from "../../../connectionsIpc.ts";
import type { LocalServerDraft } from "../../../localServersIpc.ts";
import type { FromSetup } from "../../lib/agentSetupWords.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useFocusAfterReview, useLocalServerSetup } from "../../lib/useLocalServerSetup.ts";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { AddLinkedApp } from "./add-linked-app.tsx";
import { BackButton, BackToConnections } from "./connection-parts.tsx";
import { AddLocalServer, type LocalServerPlaces } from "./local-server-form.tsx";
import { LocalServerReview } from "./local-server-review.tsx";

type Way = "link" | "computer";

/** What the form begins with, for one that an agent has already, whichever way it is added. */
export type AddStart = FromSetup &
  (
    | { readonly way: "link"; readonly link: string }
    | {
        readonly way: "computer";
        readonly draft: LocalServerDraft;
        /** What was not taken from the agent's settings, in words. */
        readonly leftOut: string | null;
      }
  );

const emptyDraft = { name: "", commandLine: "", folder: "", environmentNames: [] };

/** An app that isn't listed (boards 5 and b10K): by its link, or a program on this computer. */
export function AddApp({
  scope,
  start,
  titleId,
  title,
  onLinked,
  onTrusted,
  onBack,
}: {
  scope: ConnectionsScope;
  /** Set when it comes from "Bring in tools you already use", where Back leads again. */
  start?: AddStart;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onLinked: (connection: ConnectionEncoded) => void;
  /** Main starts it now. */
  onTrusted: (connection: ConnectionEncoded) => void;
  onBack: () => void;
}) {
  const [way, setWay] = useState<Way>(start?.way ?? "link");
  const tool = start?.way === "computer" ? start : undefined;
  const onlyIn = start?.onlyIn ?? null;
  // Beside the setup, as the form goes while the person looks at the command.
  const [places, setPlaces] = useState<LocalServerPlaces | null>(
    tool !== undefined && onlyIn === null ? "all" : null,
  );
  const setup = useLocalServerSetup(scope, null, tool?.draft ?? emptyDraft);
  useFocusAfterReview(setup.review, title);
  if (setup.review !== null) {
    return (
      <LocalServerReview
        setup={setup}
        review={setup.review}
        titleId={titleId}
        title={title}
        onTrusted={onTrusted}
        onDecline={onBack}
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {start === undefined ? (
        <BackToConnections onBack={onBack} />
      ) : (
        <BackButton text="Bring in tools you already use" onBack={onBack} />
      )}
      <h1
        ref={title}
        id={titleId}
        tabIndex={-1}
        className="font-display text-2xl font-bold outline-hidden"
      >
        Add an app that isn’t listed
      </h1>
      <Tabs<Way> value={way} onValueChange={(next) => setWay(next ?? "link")}>
        <TabsList aria-label="Where it is" className="border-b">
          <TabsTrigger value="link" className="-mb-px" disabled={setup.isChecking}>
            From a link
          </TabsTrigger>
          <TabsTrigger value="computer" className="-mb-px">
            On this computer
          </TabsTrigger>
        </TabsList>
        <TabsContent value="link">
          <AddLinkedApp
            scope={scope}
            firstLink={start?.way === "link" ? start.link : ""}
            from={start ?? null}
            onAdded={onLinked}
            onCancel={onBack}
          />
        </TabsContent>
        <TabsContent value="computer">
          <AddLocalServer
            scope={scope}
            setup={setup}
            chosen={places}
            onChoose={setPlaces}
            onlyInIds={onlyIn?.projectIds ?? null}
            leftOut={tool?.leftOut ?? null}
            onCancel={onBack}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
