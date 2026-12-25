import {
  capPermissionMode,
  clampPermissionModeToSupported,
  type RunnerProviderCapability,
  type RunTarget,
  type StudioPermissionMode,
  type StudioProvider,
  studioProviderPermissionModes,
} from "@zeke/shared";
import { defaultProviderInstanceId } from "@zeke/shared/studioState";

/**
 * What a thread an agent starts runs on: its parent's provider and model, or
 * the ones the call names when they are ready on this computer. Anything else
 * is refused with what there is, never replaced.
 */

export type ThreadTargetChoice =
  | { readonly ok: true; readonly target: RunTarget; readonly notes: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

export interface ThreadTargetWish {
  readonly provider?: StudioProvider | undefined;
  /** A model's ID, or its name as the person sees it. */
  readonly model?: string | undefined;
  readonly permissionMode?: StudioPermissionMode | undefined;
  /** It only reads, so it needs no more access than that. */
  readonly readOnly: boolean;
  /** Why the thread can't run on an agent in this mode, or `null` when it can. */
  readonly whyNot?: (
    capability: RunnerProviderCapability,
    permissionMode: StudioPermissionMode,
  ) => string | null;
}

const maxModelsNamed = 30;

const modelsOf = (capability: RunnerProviderCapability | undefined) => {
  const infos = capability?.modelInfos ?? [];
  const known = new Set(infos.map(({ id }) => id));
  return [
    ...infos.map(({ id, label, isDefault }) => ({ id, label, isDefault: isDefault === true })),
    ...(capability?.models ?? [])
      .filter((id) => !known.has(id))
      .map((id) => ({ id, label: id, isDefault: false })),
  ];
};

const refuse = (message: string): ThreadTargetChoice => ({ ok: false, message });

export const chooseThreadTarget = (
  parent: RunTarget,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  wish: ThreadTargetWish,
): ThreadTargetChoice => {
  const provider = wish.provider ?? parent.provider;
  const isParents = provider === parent.provider;
  const ceiling = parent.options.permissionMode;
  const asked = wish.permissionMode ?? ceiling;
  const capped = capPermissionMode(asked, ceiling);
  const modeOn = (on: StudioProvider): StudioPermissionMode =>
    wish.readOnly
      ? "supervised"
      : clampPermissionModeToSupported(capped, studioProviderPermissionModes[on]);
  const whyNot = (on: RunnerProviderCapability) => wish.whyNot?.(on, modeOn(on.provider)) ?? null;

  const ready = capabilities.filter(({ status }) => status === "ready");
  const fits = ready.filter((each) => whyNot(each) === null).map((each) => each.provider);
  const use = wish.readOnly ? "Agents that can review here" : "Ready here";
  const thereIs =
    fits.length === 0
      ? wish.readOnly
        ? "No agent on this computer can review right now."
        : "No other agent is ready here."
      : `${use}: ${fits.join(", ")}. Name one as \`provider\`.`;

  const capability = ready.find((each) => each.provider === provider);
  // The parent is running on its own, whatever the last look at the computer found. That
  // says nothing about keeping it to reading.
  if (capability === undefined && !(isParents && !wish.readOnly)) {
    return refuse(`${provider} isn't ready on this computer. ${thereIs}`);
  }
  const reason = capability === undefined ? null : whyNot(capability);
  if (reason !== null) {
    return refuse(`${reason} ${thereIs}`);
  }

  const models = modelsOf(capability);
  const wanted = wish.model?.trim();
  const named =
    wanted === undefined
      ? undefined
      : (models.find(({ id }) => id === wanted) ??
        models.find(({ label }) => label.toLowerCase() === wanted.toLowerCase()));
  const usual = models.find(({ isDefault }) => isDefault) ?? models[0];
  const model =
    wanted === undefined
      ? isParents
        ? parent.model
        : usual?.id
      : (named?.id ?? (isParents && wanted === parent.model ? wanted : undefined));
  if (model === undefined) {
    const list = models.slice(0, maxModelsNamed).map(({ id }) => id);
    return refuse(
      list.length === 0
        ? `Zeke doesn't know which models ${provider} has on this computer yet.`
        : `${provider} has no model "${wanted ?? ""}" on this computer. It has: ${list.join(", ")}${models.length > list.length ? ", and more" : ""}.`,
    );
  }

  const permissionMode = modeOn(provider);
  return {
    ok: true,
    target: {
      provider,
      providerInstanceId: isParents
        ? parent.providerInstanceId
        : (capability?.providerInstanceId ?? defaultProviderInstanceId(provider)),
      model,
      // Another model has options of its own.
      options:
        isParents && model === parent.model
          ? { ...parent.options, permissionMode }
          : { permissionMode },
    },
    notes:
      !wish.readOnly && permissionMode !== asked
        ? [
            capped !== asked
              ? `It has the permission mode ${permissionMode}, not ${asked}: never more than this thread has.`
              : `It has the permission mode ${permissionMode}, because ${provider} has no ${asked}.`,
          ]
        : [],
  };
};
