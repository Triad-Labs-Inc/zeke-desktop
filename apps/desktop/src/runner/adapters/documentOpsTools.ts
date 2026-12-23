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
} from "@zeke/shared";
import type { AdapterDocumentOpsBridge, AdapterRunInput } from "../HarnessAdapter.ts";
import { isRecord } from "./adapterUtils.ts";
import type { JsonRpcServerRequest } from "./jsonRpcTransport.ts";

/**
 * Shared provider-agnostic document-operation tool dispatch used across all
 * Studio harnesses (`claude-code`, `codex`, `antigravity`, `fake`).
 */

export const studioDocumentMcpServerName = "studio_documents" as const;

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

export const isStudioDocumentMcpToolName = (name: unknown): boolean =>
  typeof name === "string" &&
  name.startsWith(studioDocumentMcpToolPrefix) &&
  isStudioDocumentToolName(name.slice(studioDocumentMcpToolPrefix.length));

export const getStudioDocumentToolSchemas = (
  input?: Pick<AdapterRunInput, "documentToolSchemas">,
): ReadonlyArray<StudioDocumentToolSchema> =>
  input?.documentToolSchemas ?? studioDocumentToolSchemas;

export const dispatchStudioDocumentToolCall = async (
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
  response: StudioDocumentOpResponse,
): {
  readonly summaryPayload: unknown;
  readonly images: ReadonlyArray<{ readonly pngBase64: string }>;
} | null => {
  if (response.ok && response.operation === "preview" && response.data.kind === "whiteboard") {
    const { pngBase64, ...rest } = response.data;
    return {
      summaryPayload: { ...response, data: { ...rest, imageAttached: pngBase64 !== undefined } },
      images: pngBase64 === undefined ? [] : [{ pngBase64 }],
    };
  }
  if (!response.ok || response.operation !== "preview" || response.data.kind !== "slides") {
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
 * Formats a `StudioDocumentOpResponse` as an MCP `tools/call` result.
 * For Slides and whiteboard previews, moves PNG payloads out of the JSON text summary and
 * emits standard MCP `image` content blocks so multimodal agents see what was
 * rendered without blowing up text token budgets.
 */
export const formatMcpDocumentToolCallResult = (
  response: StudioDocumentOpResponse,
): McpToolCallResult => {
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

/**
 * Builds an in-process Claude Agent SDK MCP server exposing Studio's canonical
 * `studio_document_*` tools without introducing a `zod` dependency.
 */
export const makeStudioDocumentSdkMcpServer = (
  documentOps: AdapterDocumentOpsBridge,
  schemas: ReadonlyArray<StudioDocumentToolSchema> = studioDocumentToolSchemas,
): McpSdkServerConfigWithInstance => {
  const mcpServer = createSdkMcpServer({
    name: studioDocumentMcpServerName,
    version: "1.0.0",
    tools: [],
  });
  const setHandler: unknown = Reflect.get(mcpServer.instance.server, "setRequestHandler");
  if (typeof setHandler !== "function") {
    return mcpServer;
  }
  const register = (method: string, handler: (request: unknown) => Promise<unknown>) => {
    Reflect.apply(setHandler, mcpServer.instance.server, [makeMcpMethodSchema(method), handler]);
  };
  register("tools/list", async () => ({
    tools: schemas.map((schema) => ({
      name: schema.name,
      description: schema.description,
      inputSchema: schema.inputSchema,
    })),
  }));
  register("tools/call", async (rawRequest) => {
    const reqObj = isRecord(rawRequest) ? rawRequest : {};
    const params = isRecord(reqObj.params) ? reqObj.params : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = params.arguments ?? {};
    const result = await dispatchStudioDocumentToolCall(documentOps, toolName, toolArgs);
    return formatMcpDocumentToolCallResult(result);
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
 * Formats Studio's canonical document tool schemas as Codex `app-server`
 * `DynamicToolSpec` function entries for `thread/start`.
 */
export const buildCodexDynamicDocumentTools = (
  input?: Pick<AdapterRunInput, "documentToolSchemas">,
): ReadonlyArray<CodexDynamicToolFunctionSpec> =>
  getStudioDocumentToolSchemas(input).map((schema) => ({
    type: "function" as const,
    name: schema.name,
    description: schema.description,
    inputSchema: schema.inputSchema,
  }));

export const formatCodexDynamicToolCallResponse = (
  response: StudioDocumentOpResponse,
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
 * and Antigravity ACP) and dispatches Studio document operations uniformly
 * through `input.documentOps`. Returns `undefined` for non-document requests so
 * callers preserve existing fail-closed handling.
 */
export const tryHandleStudioDocumentRpcRequest = (
  input: Pick<AdapterRunInput, "documentOps">,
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
    if (toolName === undefined || !isStudioDocumentToolName(toolName)) {
      return undefined;
    }
    const rawArgs = params.arguments ?? params.input ?? {};
    return dispatchStudioDocumentToolCall(input.documentOps, toolName, rawArgs).then(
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
    if (toolName === undefined || !isStudioDocumentToolName(toolName)) {
      return undefined;
    }
    const rawArgs = params.arguments ?? params.input ?? {};
    return dispatchStudioDocumentToolCall(input.documentOps, toolName, rawArgs).then(
      formatMcpDocumentToolCallResult,
    );
  }
  return undefined;
};
