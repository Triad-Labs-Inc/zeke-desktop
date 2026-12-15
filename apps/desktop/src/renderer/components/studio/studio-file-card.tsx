import { formatFileSize } from "@zeke/shared/fileSizes";
import { type StudioArtifactKind, studioArtifactKindForPath } from "@zeke/shared/studioFileUrls";
import {
  ChevronDownIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileCode2Icon,
  FileIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderOpenIcon,
  HistoryIcon,
  ImageIcon,
  PresentationIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";
import type { StudioArtifactWithVersions } from "../../../studioIpc.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

const ArtifactKindIcon = ({ kind }: { readonly kind: StudioArtifactKind }) => {
  switch (kind) {
    case "spreadsheet":
    case "csv":
      return <FileSpreadsheetIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "presentation":
      return <PresentationIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "image":
      return <ImageIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "code":
      return <FileCode2Icon aria-hidden="true" className="size-4 shrink-0" />;
    case "pdf":
    case "markdown":
    case "text":
      return <FileTextIcon aria-hidden="true" className="size-4 shrink-0" />;
    default:
      return <FileIcon aria-hidden="true" className="size-4 shrink-0" />;
  }
};

/**
 * Calm 1px-bordered generated file card rendered in the Studio chat timeline
 * (Paper Iteration 2): shows filename, size, version badge/history with
 * one-click Restore, and Save a copy / Reveal in Finder / Open externally.
 */
export function StudioFileCard({
  item,
  busy,
  onSaveCopy,
  onReveal,
  onOpenExternal,
  onRestoreVersion,
  onPreview,
}: {
  readonly item: StudioArtifactWithVersions;
  readonly busy: boolean;
  readonly onSaveCopy: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly onReveal: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly onOpenExternal: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly onRestoreVersion: (artifactId: string, versionNumber: number) => Promise<boolean>;
  readonly onPreview?: (artifactId: string, versionNumber: number) => void;
}) {
  const { artifact, versions } = item;
  const latestVersion = versions[0];
  const [selectedVersionNumber, setSelectedVersionNumber] = useState<number | null>(null);
  const activeVersion =
    (selectedVersionNumber !== null
      ? versions.find((v) => v.versionNumber === selectedVersionNumber)
      : undefined) ?? latestVersion;

  if (activeVersion === undefined) {
    return null;
  }

  const kind = studioArtifactKindForPath(artifact.relativePath);
  const isHistorical =
    latestVersion !== undefined && activeVersion.versionNumber !== latestVersion.versionNumber;

  return (
    <article
      aria-label={`File: ${artifact.displayName}`}
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card px-3.5 py-3 text-[13px]/5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
            <ArtifactKindIcon kind={kind} />
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            {onPreview !== undefined ? (
              <button
                type="button"
                onClick={() => onPreview(artifact.artifactId, activeVersion.versionNumber)}
                className="truncate text-left font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              >
                {artifact.displayName}
              </button>
            ) : (
              <p className="truncate font-medium text-foreground">{artifact.displayName}</p>
            )}
            <p className="truncate text-[12px]/4 text-muted-foreground">
              <span>{formatFileSize(activeVersion.sizeBytes)}</span>
              <span> · v{activeVersion.versionNumber}</span>
              {artifact.relativePath !== artifact.displayName ? (
                <span> · {artifact.relativePath}</span>
              ) : null}
            </p>
          </div>
        </div>

        {versions.length > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="md"
                  aria-label={`Versions for ${artifact.displayName}`}
                  className="h-7 shrink-0 gap-1 px-2 text-[12px]/4"
                />
              }
            >
              <HistoryIcon aria-hidden="true" className="size-3.5" />v{activeVersion.versionNumber}
              <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={String(activeVersion.versionNumber)}
                onValueChange={(nextValue) => {
                  const parsed = Number(nextValue);
                  if (Number.isInteger(parsed)) {
                    setSelectedVersionNumber(parsed);
                  }
                }}
              >
                <DropdownMenuLabel>Versions ({versions.length})</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {versions.map((v) => (
                  <DropdownMenuRadioItem
                    key={v.versionId}
                    value={String(v.versionNumber)}
                    label={`v${v.versionNumber}`}
                    closeOnSelect
                  >
                    <span className="font-medium">v{v.versionNumber}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground">
                      {v.versionNumber === latestVersion?.versionNumber
                        ? "Latest"
                        : v.versionNumber === 1
                          ? "Initial"
                          : formatFileSize(v.sizeBytes)}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="shrink-0 rounded-md border border-border px-2 py-0.5 text-[11px]/4 font-medium text-muted-foreground">
            v{activeVersion.versionNumber}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onPreview !== undefined ? (
          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={() => onPreview(artifact.artifactId, activeVersion.versionNumber)}
            className="h-7 gap-1.5 px-2.5 text-[12px]/4"
          >
            <EyeIcon aria-hidden="true" className="size-3.5" />
            Preview
          </Button>
        ) : null}

        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={busy}
          onClick={() => {
            void onSaveCopy(artifact.artifactId, activeVersion.versionNumber);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <DownloadIcon aria-hidden="true" className="size-3.5" />
          Save a copy
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void onReveal(artifact.artifactId, activeVersion.versionNumber);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <FolderOpenIcon aria-hidden="true" className="size-3.5" />
          Reveal in Finder
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void onOpenExternal(artifact.artifactId, activeVersion.versionNumber);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
          Open externally
        </Button>

        {isHistorical ? (
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={busy}
            onClick={() => {
              void onRestoreVersion(artifact.artifactId, activeVersion.versionNumber).then(
                (restored) => {
                  if (restored) {
                    setSelectedVersionNumber(null);
                  }
                },
              );
            }}
            className="ml-auto h-7 gap-1.5 px-2.5 text-[12px]/4"
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
            Restore v{activeVersion.versionNumber}
          </Button>
        ) : null}
      </div>
    </article>
  );
}
