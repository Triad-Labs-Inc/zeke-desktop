import { connectionMarks, type ConnectionMarkFiles } from "../../lib/connectionMarks.ts";
import { cn } from "../../lib/utils.ts";

const sizes = {
  line: { tile: "size-5 rounded-sm", drawing: "size-3" },
  small: { tile: "size-7", drawing: "size-3.5" },
  row: { tile: "size-9", drawing: "size-[18px]" },
  page: { tile: "size-12", drawing: "size-6" },
};

/**
 * An app's mark on its tile; decoration, since its name is beside it. Only an
 * app of Zeke's directory gets its own: a name an app gave itself proves nothing.
 */
export function ConnectionMark({
  appId,
  size = "row",
}: {
  appId: string | null;
  /** `line`: beside one line of text. `small`: in a menu. `page`: at the top of the app's page. */
  size?: keyof typeof sizes;
}) {
  const mark = appId === null ? undefined : connectionMarks[appId];
  const { tile, drawing } = sizes[size];
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md border bg-quiet-button text-foreground",
        tile,
      )}
    >
      {mark === undefined ? (
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={drawing}
        >
          <path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5" />
        </svg>
      ) : (
        <MarkImage mark={mark} className={mark.hasOwnSpace ? "size-full" : drawing} />
      )}
    </span>
  );
}

function MarkImage({
  mark: { file, darkFile },
  className,
}: {
  mark: ConnectionMarkFiles;
  className: string;
}) {
  const shared = cn(className, "object-contain");
  return darkFile === undefined ? (
    <img src={file} alt="" className={shared} />
  ) : (
    <>
      <img src={file} alt="" className={cn(shared, "dark:hidden")} />
      <img src={darkFile} alt="" className={cn(shared, "hidden dark:block")} />
    </>
  );
}
