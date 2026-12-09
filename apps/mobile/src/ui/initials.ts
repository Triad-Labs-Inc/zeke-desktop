/** The first letter or digit of a name, uppercased; `?` for a name with none. */
export const initialOf = (name: string): string => {
  const match = /[\p{L}\p{N}]/u.exec(name);
  return match === null ? "?" : match[0].toLocaleUpperCase();
};
