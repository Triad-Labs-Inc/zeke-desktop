import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * macOS's quarantine mark on a downloaded file, the `com.apple.quarantine`
 * extended attribute browsers set: Gatekeeper then checks an app or a
 * script the person opens from it, and shows where it came from. The
 * server scans nothing, so a download is marked like a browser's.
 *
 * Set on each download alone, with `/usr/bin/xattr`, rather than through
 * `LSFileQuarantineEnabled` in the app's Info.plist, which marks every
 * file the app writes: the update archive and the app it unpacks
 * included, so each update would stop at "downloaded from the Internet"
 * at its first start. The development app marks its downloads too.
 */

/** The attribute's value: flags, the time in hex seconds, the app, an id. */
const quarantineValue = (now: number) =>
  `0081;${Math.floor(now / 1000).toString(16)};Zeke;${randomUUID().toUpperCase()}`;

/** Marks `filePath` quarantined; whether that worked. Elsewhere than macOS it does nothing. */
export const markQuarantined = (filePath: string, now = Date.now()): Promise<boolean> =>
  process.platform !== "darwin"
    ? Promise.resolve(true)
    : new Promise((resolve) => {
        execFile(
          "/usr/bin/xattr",
          ["-w", "com.apple.quarantine", quarantineValue(now), filePath],
          { timeout: 10_000 },
          (error) => resolve(error === null),
        );
      });
