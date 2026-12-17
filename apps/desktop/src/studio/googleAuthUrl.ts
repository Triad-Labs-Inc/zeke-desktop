/**
 * Strictly validates any Google OAuth login URL surfaced by Antigravity `agy`
 * so Studio will never present or open a spoofed/phishing URL.
 */
export const validateGoogleAuthUrl = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.hostname !== "accounts.google.com") {
      return null;
    }
    if (parsed.port !== "" || parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
};
