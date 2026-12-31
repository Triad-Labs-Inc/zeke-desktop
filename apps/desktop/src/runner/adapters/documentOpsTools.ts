import {
  createSdkMcpServer,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type StudioDocumentOpRequest,
  type StudioDocumentOpResponse,
  type StudioDocumentToolName,
  studioDocumentToolNames,
  type StudioDocumentToolSchema,
  studioDocumentToolSchemas,
  type ZekeToolResponse,
} from "@zeke/shared";
import type { AdapterDocumentOpsBridge, AdapterRunInput } from "../HarnessAdapter.ts";
import { isRecord } from "./adapterUtils.ts";
import type { JsonRpcServerRequest } from "./jsonRpcTransport.ts";

/**
 * The tools Main answers, for every Studio harness: Studio's document tools and
 * the Zeke tools (`zekeTools` in `@zeke/shared`).
 *
 * Both are served by the one `studio_documents` server. Its name is what each
 * harness's permission check trusts and what OpenCode registers per folder, so
 * a second server would double all of that for no gain. Studio lets a verified
 * call to either kind through in every permission mode: Main has the rules.
 */

export const studioDocumentMcpServerName = "studio_documents" as const;

/** A title for the person to read, without the random ending of this run's server name. */
export const withPlainServerName = (title: string, serverName: string): string =>
  title.replaceAll(serverName, studioDocumentMcpServerName);

const studioDocumentMcpToolPrefix = `mcp__${studioDocumentMcpServerName}__`;

const toolNameToOperation: Readonly<
  Record<StudioDocumentToolName, StudioDocumentOpRequest["operation"]>
> = {
  [studioDocumentToolNames.guide]: "guide",
  [studioDocumentToolNames.create]: "create",
  [studioDocumentToolNames.read]: "read",
  [studioDocumentToolNames.patch]: "patch",
  [studioDocumentToolNames.preview]: "preview",
  [studioDocumentToolNames.export]: "export",
  [studioDocumentToolNames.historyList]: "history_list",
  [studioDocumentToolNames.historyRestore]: "history_restore",
};

export const isStudioDocumentToolName = (name: unknown): name is StudioDocumentToolName =>
  typeof name === "string" && Object.prototype.hasOwnProperty.call(toolNameToOperation, name);

/** What a run gives its harness to offer; either half may be missing. */
export type StudioToolsInput = Pick<
  AdapterRunInput,
  "documentOps" | "documentToolSchemas" | "zekeTools"
>;

export type StudioToolResponse = StudioDocumentOpResponse | ZekeToolResponse;

export const hasStudioTools = (input: StudioToolsInput): boolean =>
  input.documentOps !== undefined || input.zekeTools !== undefined;

const isZekeToolOf = (input: Pick<StudioToolsInput, "zekeTools">, name: string): boolean =>
  input.zekeTools?.definitions.some((tool) => tool.name === name) === true;

/** Whether `name` is a tool this run really offers, by its bare name. */
export const isStudioToolOf = (
  input: Pick<StudioToolsInput, "documentOps" | "zekeTools">,
  name: string,
): boolean =>
  (input.documentOps !== undefined && isStudioDocumentToolName(name)) || isZekeToolOf(input, name);

/** The same for the name Claude Code gives a tool of the `studio_documents` server. */
export const isStudioMcpToolOf = (
  input: Pick<StudioToolsInput, "documentOps" | "zekeTools">,
  name: string,
): boolean =>
  name.startsWith(studioDocumentMcpToolPrefix) &&
  isStudioToolOf(input, name.slice(studioDocumentMcpToolPrefix.length));

/** Every tool of a run by that name. */
export const studioMcpToolNamesOf = (input: StudioToolsInput): ReadonlyArray<string> =>
  listStudioTools(input).map(({ name }) => `${studioDocumentMcpToolPrefix}${name}`);

export const getStudioDocumentToolSchemas = (
  input?: Pick<AdapterRunInput, "documentToolSchemas">,
): ReadonlyArray<StudioDocumentToolSchema> =>
  input?.documentToolSchemas ?? studioDocumentToolSchemas;

export interface StudioToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export const listStudioTools = (input: StudioToolsInput): ReadonlyArray<StudioToolListing> =>
  [
    ...(input.documentOps === undefined ? [] : getStudioDocumentToolSchemas(input)),
    ...(input.zekeTools?.definitions ?? []),
  ].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

/** The names OpenCode gives these tools, which it joins to the server's with `_`. */
export const openCodeStudioToolNames = (input: StudioToolsInput): ReadonlyArray<string> =>
  listStudioTools(input).map(({ name }) => `${studioDocumentMcpServerName}_${name}`);

/** Sends a call to the bridge its tool belongs to. */
export const dispatchStudioToolCall = async (
  input: StudioToolsInput,
  toolName: string,
  rawArgs: unknown,
): Promise<StudioToolResponse> => {
  if (input.zekeTools === undefined || !isZekeToolOf(input, toolName)) {
    return dispatchStudioDocumentToolCall(input.documentOps, toolName, rawArgs);
  }
  if (!isRecord(rawArgs)) {
    return {
      ok: false,
      error: "invalid_payload",
      message: `Arguments for "${toolName}" must be a JSON object.`,
    };
  }
  return input.zekeTools.execute(toolName, rawArgs).catch(() => ({
    ok: false,
    error: "outcome_unknown",
    message: `This run ended before Zeke answered "${toolName}". Check whether it went through before you call it again.`,
  }));
};

const dispatchStudioDocumentToolCall = async (
  documentOps: AdapterDocumentOpsBridge | undefined,
  toolName: string,
  rawArgs: unknown,
): Promise<StudioDocumentOpResponse> => {
  if (documentOps === undefined) {
    return {
      ok: false,
      error: "not_found",
      message: "Document operations bridge is unavailable for this run.",
    };
  }
  if (!isStudioDocumentToolName(toolName)) {
    return {
      ok: false,
      error: "invalid_payload",
      message: `Unknown Studio document tool "${toolName}".`,
    };
  }
  if (!isRecord(rawArgs)) {
    return {
      ok: false,
      error: "invalid_payload",
      message: `Arguments for "${toolName}" must be a JSON object.`,
    };
  }
  const operation = toolNameToOperation[toolName];
  return documentOps.execute({ ...rawArgs, operation });
};

interface McpRequestSchemaShim {
  readonly shape: { readonly method: { readonly value: string } };
  readonly safeParse: (value: unknown) => { readonly success: true; readonly data: unknown };
}

const makeMcpMethodSchema = (method: string): McpRequestSchemaShim => ({
  shape: { method: { value: method } },
  safeParse: (value: unknown) => ({ success: true as const, data: value }),
});

export type McpToolCallContentItem =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface McpToolCallResult {
  readonly content: ReadonlyArray<McpToolCallContentItem>;
  readonly isError: boolean;
}

const extractPreviewImages = (
  response: StudioToolResponse,
): {
  readonly summaryPayload: unknown;
  readonly images: ReadonlyArray<{ readonly pngBase64: string }>;
} | null => {
  if (!response.ok || !("operation" in response) || response.operation !== "preview") {
    return null;
  }
  if (response.data.kind === "whiteboard") {
    const { pngBase64, ...rest } = response.data;
    return {
      summaryPayload: { ...response, data: { ...rest, imageAttached: pngBase64 !== undefined } },
      images: pngBase64 === undefined ? [] : [{ pngBase64 }],
    };
  }
  if (response.data.kind !== "slides") {
    return null;
  }
  const images: Array<{ readonly pngBase64: string }> = [];
  const compactSlides = response.data.slides.map((slide) => {
    const { pngBase64, ...rest } = slide;
    if (pngBase64 !== undefined && pngBase64.length > 0) {
      images.push({ pngBase64 });
      return { ...rest, imageAttached: true };
    }
    return { ...rest, imageAttached: false };
  });
  return {
    summaryPayload: {
      ...response,
      data: {
        ...response.data,
        slides: compactSlides,
      },
    },
    images,
  };
};

/**
 * Formats a tool's answer as an MCP `tools/call` result.
 * For Slides and whiteboard previews, moves PNG payloads out of the JSON text summary and
 * emits standard MCP `image` content blocks so multimodal agents see what was
 * rendered without blowing up text token budgets.
 */
export const formatMcpToolCallResult = (response: StudioToolResponse): McpToolCallResult => {
  const extracted = extractPreviewImages(response);
  if (extracted === null) {
    return {
      content: [{ type: "text", text: JSON.stringify(response) }],
      isError: !response.ok,
    };
  }
  const content: Array<McpToolCallContentItem> = [
    { type: "text", text: JSON.stringify(extracted.summaryPayload) },
  ];
  for (const img of extracted.images) {
    content.push({ type: "image", data: img.pngBase64, mimeType: "image/png" });
  }
  return { content, isError: false };
};

/** Answers a method of an in-process MCP server without introducing a `zod` dependency. */
export const setMcpHandler = (
  { instance }: McpSdkServerConfigWithInstance,
  method: string,
  handler: (request: unknown, extra: unknown) => Promise<unknown>,
) => {
  const setHandler: unknown = Reflect.get(instance.server, "setRequestHandler");
  if (typeof setHandler === "function") {
    Reflect.apply(setHandler, instance.server, [makeMcpMethodSchema(method), handler]);
  }
};

/** Builds an in-process Claude Agent SDK MCP server exposing the run's Studio tools. */
export const makeStudioDocumentSdkMcpServer = (
  input: StudioToolsInput,
): McpSdkServerConfigWithInstance => {
  const mcpServer = createSdkMcpServer({
    name: studioDocumentMcpServerName,
    version: "1.0.0",
    tools: [],
  });
  setMcpHandler(mcpServer, "tools/list", async () => ({ tools: listStudioTools(input) }));
  setMcpHandler(mcpServer, "tools/call", async (rawRequest) => {
    const reqObj = isRecord(rawRequest) ? rawRequest : {};
    const params = isRecord(reqObj.params) ? reqObj.params : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = params.arguments ?? {};
    const result = await dispatchStudioToolCall(input, toolName, toolArgs);
    return formatMcpToolCallResult(result);
  });
  return mcpServer;
};

export interface CodexDynamicToolFunctionSpec {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export type CodexDynamicToolContentItem =
  | { readonly type: "inputText"; readonly text: string }
  | { readonly type: "inputImage"; readonly imageUrl: string };

export interface CodexDynamicToolCallResponse {
  readonly contentItems: ReadonlyArray<CodexDynamicToolContentItem>;
  readonly success: boolean;
}

/**
 * Formats the run's Studio tools as Codex `app-server` `DynamicToolSpec`
 * function entries for `thread/start`.
 */
export const buildCodexDynamicTools = (
  input: StudioToolsInput,
): ReadonlyArray<CodexDynamicToolFunctionSpec> =>
  listStudioTools(input).map(({ name, description, inputSchema }) => ({
    type: "function" as const,
    name,
    description,
    inputSchema,
  }));

export const formatCodexDynamicToolCallResponse = (
  response: StudioToolResponse,
): CodexDynamicToolCallResponse => {
  const extracted = extractPreviewImages(response);
  if (extracted === null) {
    return {
      contentItems: [{ type: "inputText", text: JSON.stringify(response) }],
      success: response.ok,
    };
  }
  const contentItems: Array<CodexDynamicToolContentItem> = [
    { type: "inputText", text: JSON.stringify(extracted.summaryPayload) },
  ];
  for (const img of extracted.images) {
    contentItems.push({
      type: "inputImage",
      imageUrl: `data:image/png;base64,${img.pngBase64}`,
    });
  }
  return { contentItems, success: true };
};

/**
 * Inspects an incoming JSON-RPC server request (used by both Codex `app-server`
 * and Antigravity ACP) and dispatches calls to Studio's tools uniformly through
 * the run's bridges. Returns `undefined` for any other request so callers
 * preserve existing fail-closed handling.
 */
export const tryHandleStudioToolRpcRequest = (
  input: StudioToolsInput,
  request: JsonRpcServerRequest,
): Promise<unknown> | undefined => {
  const params = isRecord(request.params) ? request.params : {};
  if (request.method === "studio/document_op") {
    if (input.documentOps === undefined) {
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Document operations bridge is unavailable for this run.",
      });
    }
    const payload = isRecord(params.request) ? params.request : params;
    return input.documentOps.execute(payload);
  }
  if (request.method === "item/tool/call") {
    const toolName =
      typeof params.tool === "string"
        ? params.tool
        : typeof params.name === "string"
          ? params.name
          : undefined;
    if (
      toolName === undefined ||
      !(isStudioDocumentToolName(toolName) || isZekeToolOf(input, toolName))
    ) {
      return undefined;
    }
    const rawArgs = params.arguments ?? params.input ?? {};
    return dispatchStudioToolCall(input, toolName, rawArgs).then(
      formatCodexDynamicToolCallResponse,
    );
  }
  if (request.method === "tools/call") {
    const toolName =
      typeof params.name === "string"
        ? params.name
        : typeof params.tool === "string"
          ? params.tool
          : undefined;
    if (
      toolName === undefined ||
      !(isStudioDocumentToolName(toolName) || isZekeToolOf(input, toolName))
    ) {
      return undefined;
    }
    const rawArgs = params.arguments ?? params.input ?? {};
    return dispatchStudioToolCall(input, toolName, rawArgs).then(formatMcpToolCallResult);
  }
  return undefined;
};
