/**
 * A random UUID (version 4) from 16 random bytes, as `crypto.randomUUID`
 * writes it: the ids the app makes before the server sees a message
 * (`clientMessageId`), an edit (`editId`) or a mark unread (`markId`).
 */
export const uuidFromBytes = (bytes: Uint8Array): string => {
  if (bytes.length !== 16) {
    throw new Error("A UUID takes 16 random bytes.");
  }
  const octets = Array.from(bytes);
  octets[6] = ((octets[6] ?? 0) & 0x0f) | 0x40;
  octets[8] = ((octets[8] ?? 0) & 0x3f) | 0x80;
  const hex = octets.map((octet) => octet.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
