import type { LocalConnectionServer } from "@zeke/shared";
import { localServerLimits, mayKeepEnvironmentValue } from "@zeke/shared/localServerRules";
import { Option, Redacted, Schema } from "effect";
import type { ConnectionSecrets } from "../ConnectionStore.ts";

/**
 * The values of the variables a local server is given by name. They are read at each start,
 * from what the person typed for it, which is kept where a sign-in would be, or else from the
 * variables Zeke itself was started with. Zeke opened from the Dock has few of those.
 */

export type EnvironmentValues = Redacted.Redacted<Readonly<Record<string, string>>>;

const Kept = Schema.Struct({ environment: Schema.Record(Schema.String, Schema.String) });
const decodeKept = Schema.decodeUnknownOption(Kept);

export const isEnvironmentValue = (value: string): boolean =>
  value.length <= localServerLimits.maxEnvironmentValueLength && !value.includes("\0");

/** Or the names it can't be kept for: not the server's, or not Zeke's to keep. */
export const signInWithEnvironment = (
  server: LocalConnectionServer,
  values: EnvironmentValues,
):
  | { readonly ok: true; readonly signIn: ConnectionSecrets }
  | { readonly ok: false; readonly names: ReadonlyArray<string> } => {
  const environment = Redacted.value(values);
  const names = Object.entries(environment)
    .filter(
      ([name, value]) =>
        !server.environmentNames.includes(name) ||
        !mayKeepEnvironmentValue(name) ||
        !isEnvironmentValue(value),
    )
    .map(([name]) => name);
  return names.length > 0
    ? { ok: false, names }
    : {
        ok: true,
        signIn: Redacted.make({ version: 1, data: { environment: { ...environment } } }),
      };
};

export const environmentOf = (
  server: LocalConnectionServer,
  signIn: ConnectionSecrets | null,
  own: Readonly<Record<string, string | undefined>>,
): { readonly values: EnvironmentValues; readonly missing: ReadonlyArray<string> } => {
  const kept: Readonly<Record<string, string>> =
    signIn === null
      ? {}
      : Option.match(decodeKept(Redacted.value(signIn).data), {
          onNone: () => ({}),
          onSome: ({ environment }) => environment,
        });
  const values: Record<string, string> = {};
  const missing: Array<string> = [];
  for (const name of server.environmentNames) {
    const source = Object.hasOwn(kept, name) ? kept : own;
    const value = Object.hasOwn(source, name) ? source[name] : undefined;
    if (value === undefined || !isEnvironmentValue(value)) missing.push(name);
    else values[name] = value;
  }
  return { values: Redacted.make(values), missing };
};
