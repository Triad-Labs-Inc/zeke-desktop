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

/**
 * Extracts the first strictly validated `https://accounts.google.com` OAuth URL
 * from free-form CLI status text or capability detail text.
 */
export const extractValidatedGoogleAuthUrl = (text: string | null | undefined): string | null => {
  if (typeof text !== "string" || text.length === 0) {
    return null;
  }
  for (const match of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const cleaned = match[0].replace(/[),.;:!?]+$/, "");
    const validated = validateGoogleAuthUrl(cleaned);
    if (validated !== null) {
      return validated;
    }
  }
  return null;
};
