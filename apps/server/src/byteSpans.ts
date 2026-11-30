/**
 * A part of a stored file, as a range request asks for it: what the
 * releases' downloads (`Downloads.ts`) and message files (`FileStore.ts`)
 * both read.
 */

/** Bytes of a stored file: `length` bytes from `offset`, inside the file. */
export interface ByteSpan {
  readonly offset: number;
  readonly length: number;
}
