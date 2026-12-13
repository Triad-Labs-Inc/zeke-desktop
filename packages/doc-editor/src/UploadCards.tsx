import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AlertIcon, CloseIcon } from "./icons.tsx";
import type { ImageUploadController, UploadEntry } from "./imageUploads.ts";

/**
 * The cards of images still uploading or that failed (board b212F): a
 * dimmed preview over a progress bar with Cancel, or a quiet line saying
 * why it failed with Retry and a dismiss. None of it is in the doc.
 */

const percentOf = (progress: number | null) =>
  progress === null ? undefined : Math.round(progress * 100);

/** The progress or failure of one upload, for a placeholder card and an image being replaced. */
export function UploadProgress({
  entry,
  uploads,
  label,
}: {
  readonly entry: UploadEntry;
  readonly uploads: ImageUploadController | null;
  readonly label: string;
}) {
  if (entry.status === "failed") {
    return (
      <div className="zeke-doc-upload__failed" role="group" aria-label="Image didn’t upload">
        <AlertIcon />
        <span className="zeke-doc-upload__message" role="status">
          {entry.message}
        </span>
        {entry.retryable ? (
          <button
            type="button"
            className="zeke-doc-upload__action"
            onClick={() => uploads?.retry(entry.id)}
          >
            Retry
          </button>
        ) : null}
        <button
          type="button"
          className="zeke-doc-upload__dismiss"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={() => uploads?.remove(entry.id)}
        >
          <CloseIcon />
        </button>
      </div>
    );
  }
  const percent = percentOf(entry.progress);
  return (
    <div className="zeke-doc-upload__progress" role="group" aria-label={label}>
      <div className="zeke-doc-upload__row">
        <span className="zeke-doc-upload__label">{label}…</span>
        <button
          type="button"
          className="zeke-doc-upload__action"
          onClick={() => uploads?.remove(entry.id)}
        >
          Cancel
        </button>
      </div>
      <div
        className="zeke-doc-upload__bar"
        role="progressbar"
        aria-label="Upload progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        data-indeterminate={percent === undefined ? "" : undefined}
      >
        <span
          className="zeke-doc-upload__fill"
          style={percent === undefined ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

function UploadCard({
  entry,
  uploads,
}: {
  readonly entry: UploadEntry;
  readonly uploads: ImageUploadController;
}) {
  return (
    <div className="zeke-doc-upload__card" data-status={entry.status}>
      {entry.status === "uploading" && entry.previewUrl !== null ? (
        <img className="zeke-doc-upload__preview" src={entry.previewUrl} alt="" draggable={false} />
      ) : null}
      <UploadProgress entry={entry} uploads={uploads} label="Uploading image" />
    </div>
  );
}

/** Each placeholder's card, portalled into the host element its widget decoration draws. */
export function UploadPlaceholders({ uploads }: { readonly uploads: ImageUploadController }) {
  const entries = useSyncExternalStore(uploads.subscribe, uploads.getEntries, uploads.getEntries);
  return (
    <>
      {entries.map((entry) =>
        entry.host === null
          ? null
          : createPortal(<UploadCard entry={entry} uploads={uploads} />, entry.host, entry.id),
      )}
    </>
  );
}
