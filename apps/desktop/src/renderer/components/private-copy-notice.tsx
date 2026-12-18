import { use } from "react";
import { studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import { OpenStudioFileContext, type PrivateCopyController } from "../lib/studioPrivateCopy.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What a Space document's page says about a private copy (`usePrivateCopy`),
 * under its banners, for this person alone: saving it, saved with Open in
 * Studio, or why it was not with Try again when trying again can help.
 * Nothing when no copy was asked for.
 */
export function PrivateCopyNotice({ copy }: { copy: PrivateCopyController }) {
  const openStudioFile = use(OpenStudioFileContext);
  const status = copy.status;
  if (status.step === "idle") {
    return null;
  }
  if (status.step === "saving") {
    return (
      <p role="status" className="text-[13px]/5 text-muted-foreground">
        {studioPrivateCopyNotices.saving(copy.noun)}
      </p>
    );
  }
  return (
    <div className="flex items-center gap-3 text-[13px]/5">
      {status.step === "saved" ? (
        <p role="status" className="text-muted-foreground">
          {studioPrivateCopyNotices.saved(copy.noun)}
        </p>
      ) : (
        <Notice text={status.message} />
      )}
      {status.step === "saved" && openStudioFile !== null ? (
        <Button variant="outline" size="md" onClick={() => openStudioFile(status.fileId)}>
          Open in Studio
        </Button>
      ) : null}
      {status.step === "failed" && status.canTryAgain ? (
        <Button variant="outline" size="md" onClick={copy.take}>
          Try again
        </Button>
      ) : null}
      <Button variant="ghost" size="md" onClick={copy.dismiss}>
        Dismiss
      </Button>
    </div>
  );
}
