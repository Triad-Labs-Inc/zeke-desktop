/** A problem, as one plain sentence. Screen readers announce it. */
export function Notice({ text }: { text: string | null }) {
  if (text === null) {
    return null;
  }
  return (
    <p role="alert" className="text-destructive">
      {text}
    </p>
  );
}
