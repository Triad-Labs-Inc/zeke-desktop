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

/** The extended attribute macOS reads for a downloaded file. */
export const quarantineAttribute = "com.apple.quarantine";

/**
 * The attribute's value, in the format macOS's own downloads carry,
 * fields split by `;`: the flags in four hex digits (`0081`, as browsers
 * write for a download not yet opened), the time in hex seconds, the
 * agent's name, and an id of the event, a UUID in upper case.
 */
export const quarantineValue = (now: number, id: string = randomUUID()) =>
  `0081;${Math.floor(now / 1000).toString(16)};Zeke;${id.toUpperCase()}`;

/** Marks `filePath` quarantined; whether that worked. Elsewhere than macOS it does nothing. */
export const markQuarantined = (filePath: string, now = Date.now()): Promise<boolean> =>
  process.platform !== "darwin"
    ? Promise.resolve(true)
    : new Promise((resolve) => {
        execFile(
          "/usr/bin/xattr",
          ["-w", quarantineAttribute, quarantineValue(now), filePath],
          { timeout: 10_000 },
          (error) => resolve(error === null),
        );
      });
