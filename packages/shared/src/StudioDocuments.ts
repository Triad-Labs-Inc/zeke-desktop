import { Schema } from "effect";
import {
  StudioFileId,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioNonEmptyId,
  StudioNonNegativeInt,
  StudioVersionId,
} from "./DesktopStudio.ts";
import {
  studioChartKinds,
  studioChartLegendPositions,
  studioChartMaxCategories,
  studioChartMaxIdLength,
  studioChartMaxLabelLength,
  studioChartMaxSeries,
  studioChartMaxTitleLength,
  studioChartMaxUnitLength,
  studioChartValueFormats,
  validateStudioChartSpec,
} from "./studioCharts.ts";
import {
  isSafeDocumentId,
  studioAgentDocumentKinds,
  studioDocumentElementKinds,
  studioDocumentExportFormats,
  studioDocumentFailureCodes,
  studioDocumentHistoryMaxLimit,
  studioDocumentKinds,
  studioDocumentSchemaVersion,
  studioMaxDocumentDiagnosticItems,
  studioMaxDocumentTitleLength,
  studioMaxBoardItemsRead,
  studioMaxDocumentValidationIssues,
  studioMaxPreviewSheetCols,
  studioMaxPreviewSheetRows,
  studioMaxPreviewSlides,
} from "./studioDocumentContracts.ts";
import { isValidSheetName } from "./studioSheetsTypes.ts";
import { studioMaxSlides } from "./studioSlidesTypes.ts";

/**
 * Effect 4 `Schema` wire contracts for Agentic Studio's shared document
 * operations (`create`, `read`, `patch`, `export`) and canonical chart specs.
 *
 * Pure Effect-free types, limits, and JSON-Schema tool definitions live in
 * `studioDocumentContracts.ts` and `studioCharts.ts` so Electron's renderer
 * can import them without bundling Effect.
 */

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const StudioDocumentId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.makeFilter((value) => isSafeDocumentId(value), { title: "StudioDocumentId" }),
);
export type StudioDocumentId = typeof StudioDocumentId.Type;

/**
 * Accepts either a canonical `fileId` or a unique scoped `relativePath` /
 * `displayName` (up to 512 chars); `studioDocumentOps` strictly validates
 * containment and rejects traversal, host paths, and ambiguous matches.
 */
export const StudioDocumentFileRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.makeFilter((value) => value.isWellFormed(), { title: "WellFormedUnicode" }),
);
export type StudioDocumentFileRef = typeof StudioDocumentFileRef.Type;

export const StudioDocumentKindSchema = Schema.Literals(studioDocumentKinds);
export type StudioDocumentKind = typeof StudioDocumentKindSchema.Type;

export const StudioAgentDocumentKindSchema = Schema.Literals(studioAgentDocumentKinds);

export const StudioDocumentElementKindSchema = Schema.Literals(studioDocumentElementKinds);
export type StudioDocumentElementKind = typeof StudioDocumentElementKindSchema.Type;

export const StudioDocumentExportFormatSchema = Schema.Literals(studioDocumentExportFormats);
export type StudioDocumentExportFormat = typeof StudioDocumentExportFormatSchema.Type;

export const StudioDocumentFailureCodeSchema = Schema.Literals(studioDocumentFailureCodes);
export type StudioDocumentFailureCode = typeof StudioDocumentFailureCodeSchema.Type;

export const StudioChartValueAxisSchema = Schema.Struct({
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  step: Schema.optionalKey(Schema.Finite),
  unit: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(studioChartMaxUnitLength))),
  format: Schema.optionalKey(Schema.Literals(studioChartValueFormats)),
});

export const StudioChartSeriesSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(studioChartMaxIdLength)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(studioChartMaxLabelLength)),
  values: Schema.Array(Schema.NullOr(Schema.Finite)).check(
    Schema.isMaxLength(studioChartMaxCategories),
  ),
  color: Schema.optionalKey(Schema.String.check(Schema.isMinLength(7), Schema.isMaxLength(7))),
});

export const StudioChartSpecSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(studioChartMaxIdLength)),
  kind: Schema.Literals(studioChartKinds),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(studioChartMaxTitleLength))),
  subtitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(studioChartMaxTitleLength))),
  categories: Schema.Array(
    Schema.String.check(Schema.isMaxLength(studioChartMaxLabelLength)),
  ).check(Schema.isMaxLength(studioChartMaxCategories)),
  series: Schema.Array(StudioChartSeriesSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(studioChartMaxSeries),
  ),
  xValues: Schema.optionalKey(
    Schema.Array(Schema.Finite).check(Schema.isMaxLength(studioChartMaxCategories)),
  ),
  valueAxis: Schema.optionalKey(StudioChartValueAxisSchema),
  legendPosition: Schema.optionalKey(Schema.Literals(studioChartLegendPositions)),
  showDataLabels: Schema.optionalKey(Schema.Boolean),
  showGridlines: Schema.optionalKey(Schema.Boolean),
  stacked: Schema.optionalKey(Schema.Boolean),
  palette: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(7), Schema.isMaxLength(7))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(studioChartMaxSeries),
    ),
  ),
}).pipe(
  Schema.check(
    Schema.makeFilter((spec) => validateStudioChartSpec(spec).ok, {
      title: "ValidStudioChartSpec",
    }),
  ),
);

/**
 * Wire asset reference. `libraryFileId` is kept length-bounded on the wire so
 * `studioDocumentOps` can explicitly classify host paths, URLs, traversal, and
 * cross-scope IDs as `unauthorized_asset` rather than silently dropping frames.
 */
export const StudioDocumentAssetRefSchema = Schema.Struct({
  assetId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  libraryFileId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  mimeType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
  alt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type StudioDocumentAssetRefWire = typeof StudioDocumentAssetRefSchema.Type;

export const StudioDocumentElementSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  kind: StudioDocumentElementKindSchema,
  assetId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  chartId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  chart: Schema.optionalKey(StudioChartSpecSchema),
  content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200_000))),
  props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type StudioDocumentElementWire = typeof StudioDocumentElementSchema.Type;

export const StudioDocumentEnvelopeSchema = Schema.Struct({
  schemaVersion: Schema.Literal(studioDocumentSchemaVersion),
  kind: StudioDocumentKindSchema,
  docId: StudioDocumentId,
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(studioMaxDocumentTitleLength),
  ),
  elements: Schema.Array(StudioDocumentElementSchema),
  assets: Schema.Array(StudioDocumentAssetRefSchema),
  charts: Schema.Array(StudioChartSpecSchema),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  body: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type StudioDocumentEnvelopeWire = typeof StudioDocumentEnvelopeSchema.Type;

export const StudioDocumentPatchOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("set_title"),
    title: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(studioMaxDocumentTitleLength),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("upsert_element"),
    element: StudioDocumentElementSchema,
    index: Schema.optionalKey(StudioNonNegativeInt),
  }),
  Schema.Struct({
    op: Schema.Literal("remove_element"),
    elementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    op: Schema.Literal("reorder_elements"),
    elementIds: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  }),
  Schema.Struct({
    op: Schema.Literal("upsert_chart"),
    chart: StudioChartSpecSchema,
  }),
  Schema.Struct({
    op: Schema.Literal("remove_chart"),
    chartId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    op: Schema.Literal("upsert_asset"),
    asset: StudioDocumentAssetRefSchema,
  }),
  Schema.Struct({
    op: Schema.Literal("remove_asset"),
    assetId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    op: Schema.Literal("replace_body"),
    body: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({
    op: Schema.Literal("merge_body"),
    body: Schema.Record(Schema.String, Schema.Unknown),
  }),
]);
export type StudioDocumentPatchOpWire = typeof StudioDocumentPatchOpSchema.Type;

export const StudioDocumentVersionMetaSchema = Schema.Struct({
  versionId: StudioVersionId,
  versionNumber: PositiveInt,
});
export type StudioDocumentVersionMetaWire = typeof StudioDocumentVersionMetaSchema.Type;

export const StudioDocumentCreateRequestSchema = Schema.Struct({
  kind: StudioDocumentKindSchema,
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(studioMaxDocumentTitleLength),
  ),
  relativePath: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  ),
  initialDocument: Schema.optionalKey(StudioDocumentEnvelopeSchema),
  initialBody: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  initialAssets: Schema.optionalKey(Schema.Array(StudioDocumentAssetRefSchema)),
  chatId: Schema.optionalKey(StudioNonEmptyId),
});

const StudioBoardItemRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const StudioDocumentReadRequestSchema = Schema.Struct({
  fileId: StudioDocumentFileRef,
  versionNumber: Schema.optionalKey(PositiveInt),
  page: Schema.optionalKey(PositiveInt),
  itemIds: Schema.optionalKey(
    Schema.Array(StudioBoardItemRef).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(studioMaxBoardItemsRead),
    ),
  ),
});

export const StudioDocumentPatchRequestSchema = Schema.Struct({
  fileId: StudioDocumentFileRef,
  expectedBaseVersionId: Schema.optionalKey(StudioVersionId),
  expectedBaseVersionNumber: Schema.optionalKey(PositiveInt),
  ops: Schema.Array(StudioDocumentPatchOpSchema),
});

export const StudioDocumentExportRequestSchema = Schema.Struct({
  fileId: StudioDocumentFileRef,
  format: StudioDocumentExportFormatSchema,
  versionNumber: Schema.optionalKey(PositiveInt),
  chartId: Schema.optionalKey(StudioDocumentId),
  sheetId: Schema.optionalKey(StudioDocumentId),
});

const StudioDocumentTitleRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(studioMaxDocumentTitleLength),
  Schema.makeFilter((value) => value.isWellFormed(), { title: "WellFormedUnicode" }),
);

export const StudioDocumentHistoryListRequestSchema = Schema.Struct({
  fileId: Schema.optionalKey(StudioDocumentFileRef),
  title: Schema.optionalKey(StudioDocumentTitleRef),
  limit: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(studioDocumentHistoryMaxLimit),
    ),
  ),
});

export const StudioDocumentHistoryRestoreRequestSchema = Schema.Struct({
  fileId: Schema.optionalKey(StudioDocumentFileRef),
  title: Schema.optionalKey(StudioDocumentTitleRef),
  checkpointId: StudioNonEmptyId,
});

export const StudioDocumentGuideRequestSchema = Schema.Struct({
  kind: StudioAgentDocumentKindSchema,
});

/** Accepts either a canonical `sheetId` or a valid Excel-compatible worksheet tab name. */
const StudioDocumentSheetRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.makeFilter((value) => isSafeDocumentId(value) || isValidSheetName(value), {
    title: "StudioDocumentSheetRef",
  }),
);

export const StudioDocumentPreviewRequestSchema = Schema.Struct({
  fileId: StudioDocumentFileRef,
  versionNumber: Schema.optionalKey(PositiveInt),
  slideNumbers: Schema.optionalKey(
    Schema.Array(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(studioMaxSlides),
      ),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(studioMaxPreviewSlides)),
  ),
  sheetId: Schema.optionalKey(StudioDocumentSheetRef),
  maxRows: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(studioMaxPreviewSheetRows),
    ),
  ),
  maxCols: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(studioMaxPreviewSheetCols),
    ),
  ),
  frameId: Schema.optionalKey(StudioBoardItemRef),
});

export const StudioDocumentOpRequestSchema = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("guide"),
    ...StudioDocumentGuideRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("create"),
    ...StudioDocumentCreateRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("read"),
    ...StudioDocumentReadRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("patch"),
    ...StudioDocumentPatchRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("preview"),
    ...StudioDocumentPreviewRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("export"),
    ...StudioDocumentExportRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("history_list"),
    ...StudioDocumentHistoryListRequestSchema.fields,
  }),
  Schema.Struct({
    operation: Schema.Literal("history_restore"),
    ...StudioDocumentHistoryRestoreRequestSchema.fields,
  }),
]);
export type StudioDocumentOpRequestWire = typeof StudioDocumentOpRequestSchema.Type;

export const StudioDocumentValidationIssueSchema = Schema.Struct({
  path: Schema.String,
  code: StudioDocumentFailureCodeSchema,
  message: Schema.String,
});

export const StudioSlideOverflowIssueSchema = Schema.Struct({
  slideId: Schema.String,
  elementId: Schema.String,
  kind: Schema.Literals([
    "text_overflow",
    "table_overflow",
    "shape_label_overflow",
    "bounds_overflow",
  ]),
  severity: Schema.Literals(["warning", "error"]),
  message: Schema.String,
  estimatedHeight: Schema.Finite,
  availableHeight: Schema.Finite,
  overflowPx: Schema.Finite,
});

export const StudioSlidesDiagnosticsSchema = Schema.Struct({
  kind: Schema.Literal("slides"),
  slideCount: StudioNonNegativeInt,
  overflowIssueCount: StudioNonNegativeInt,
  overflowIssues: Schema.Array(StudioSlideOverflowIssueSchema).check(
    Schema.isMaxLength(studioMaxDocumentDiagnosticItems),
  ),
});

export const StudioSheetsFormulaErrorCellSchema = Schema.Struct({
  sheetId: Schema.String,
  sheetName: Schema.String,
  cell: Schema.String,
  input: Schema.String,
  error: Schema.String,
});

export const StudioSheetsDiagnosticsSchema = Schema.Struct({
  kind: Schema.Literal("sheets"),
  sheetCount: StudioNonNegativeInt,
  cellCount: StudioNonNegativeInt,
  formulaErrorCount: StudioNonNegativeInt,
  formulaErrors: Schema.Array(StudioSheetsFormulaErrorCellSchema).check(
    Schema.isMaxLength(studioMaxDocumentDiagnosticItems),
  ),
});

export const StudioDocumentDiagnosticsSchema = Schema.Union([
  StudioSlidesDiagnosticsSchema,
  StudioSheetsDiagnosticsSchema,
]);
export type StudioDocumentDiagnosticsWire = typeof StudioDocumentDiagnosticsSchema.Type;

export const StudioDocumentGuideResultSchema = Schema.Struct({
  kind: StudioAgentDocumentKindSchema,
  schemaVersion: PositiveInt,
  summary: Schema.String,
  workflow: Schema.Array(Schema.String),
  contract: Schema.Record(Schema.String, Schema.Unknown),
  rules: Schema.Array(Schema.String),
  examples: Schema.Record(Schema.String, Schema.Unknown),
});
export type StudioDocumentGuideResultWire = typeof StudioDocumentGuideResultSchema.Type;

export const StudioSlidesPreviewSlideEntrySchema = Schema.Struct({
  slideNumber: PositiveInt,
  slideId: Schema.String,
  title: Schema.optionalKey(Schema.String),
  elementCount: StudioNonNegativeInt,
  textPreview: Schema.String,
  overflowCount: StudioNonNegativeInt,
  pngBase64: Schema.optionalKey(Schema.String),
  renderError: Schema.optionalKey(Schema.String),
});

export const StudioSlidesPreviewResultSchema = Schema.Struct({
  kind: Schema.Literal("slides"),
  fileId: StudioFileId,
  versionId: StudioVersionId,
  versionNumber: PositiveInt,
  title: Schema.String,
  slideCount: StudioNonNegativeInt,
  width: PositiveInt,
  height: PositiveInt,
  visualAvailable: Schema.Boolean,
  overflowIssueCount: StudioNonNegativeInt,
  overflowIssues: Schema.Array(StudioSlideOverflowIssueSchema).check(
    Schema.isMaxLength(studioMaxDocumentDiagnosticItems),
  ),
  slides: Schema.Array(StudioSlidesPreviewSlideEntrySchema),
});

export const StudioSheetsPreviewResultSchema = Schema.Struct({
  kind: Schema.Literal("sheets"),
  fileId: StudioFileId,
  versionId: StudioVersionId,
  versionNumber: PositiveInt,
  title: Schema.String,
  sheets: Schema.Array(
    Schema.Struct({
      sheetId: Schema.String,
      name: Schema.String,
      index: StudioNonNegativeInt,
      cellCount: StudioNonNegativeInt,
      formulaErrorCount: StudioNonNegativeInt,
    }),
  ),
  selectedSheet: Schema.Struct({
    sheetId: Schema.String,
    name: Schema.String,
    totalRows: StudioNonNegativeInt,
    totalCols: StudioNonNegativeInt,
    shownRows: StudioNonNegativeInt,
    shownCols: StudioNonNegativeInt,
    truncated: Schema.Boolean,
    markdownTable: Schema.String,
    formulasSample: Schema.Array(
      Schema.Struct({
        cell: Schema.String,
        input: Schema.String,
        formatted: Schema.String,
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  formulaErrorCount: StudioNonNegativeInt,
  formulaErrors: Schema.Array(StudioSheetsFormulaErrorCellSchema).check(
    Schema.isMaxLength(studioMaxDocumentDiagnosticItems),
  ),
  charts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sheetId: Schema.String,
      kind: Schema.String,
      title: Schema.optionalKey(Schema.String),
      resolved: Schema.Boolean,
    }),
  ),
});

export const StudioBoardPreviewResultSchema = Schema.Struct({
  kind: Schema.Literal("whiteboard"),
  fileId: StudioFileId,
  versionId: StudioVersionId,
  versionNumber: PositiveInt,
  title: Schema.String,
  itemCount: StudioNonNegativeInt,
  area: Schema.NullOr(Schema.Array(Schema.Finite)),
  visualAvailable: Schema.Boolean,
  pngBase64: Schema.optionalKey(Schema.String),
  renderError: Schema.optionalKey(Schema.String),
});

export const StudioDocumentPreviewResultSchema = Schema.Union([
  StudioSlidesPreviewResultSchema,
  StudioSheetsPreviewResultSchema,
  StudioBoardPreviewResultSchema,
]);
export type StudioDocumentPreviewResultWire = typeof StudioDocumentPreviewResultSchema.Type;

export const StudioDocumentCreateResultSchema = Schema.Struct({
  file: StudioLibraryFile,
  version: StudioLibraryFileVersion,
  document: StudioDocumentEnvelopeSchema,
  diagnostics: Schema.optionalKey(StudioDocumentDiagnosticsSchema),
});
export type StudioDocumentCreateResult = typeof StudioDocumentCreateResultSchema.Type;

export const StudioDocumentReadResultSchema = Schema.Struct({
  file: StudioLibraryFile,
  version: StudioLibraryFileVersion,
  document: StudioDocumentEnvelopeSchema,
});
export type StudioDocumentReadResult = typeof StudioDocumentReadResultSchema.Type;

export const StudioDocumentPatchResultSchema = Schema.Struct({
  file: StudioLibraryFile,
  version: StudioLibraryFileVersion,
  document: StudioDocumentEnvelopeSchema,
  previousVersionNumber: PositiveInt,
  diagnostics: Schema.optionalKey(StudioDocumentDiagnosticsSchema),
});
export type StudioDocumentPatchResult = typeof StudioDocumentPatchResultSchema.Type;

export const StudioDocumentExportResultSchema = Schema.Struct({
  fileId: StudioFileId,
  versionId: StudioVersionId,
  versionNumber: PositiveInt,
  format: StudioDocumentExportFormatSchema,
  mimeType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  fileName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  encoding: Schema.optionalKey(Schema.Literals(["utf8", "base64"])),
  contentUtf8: Schema.optionalKey(Schema.String),
  contentBase64: Schema.optionalKey(Schema.String),
  byteLength: StudioNonNegativeInt,
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type StudioDocumentExportResultWire = typeof StudioDocumentExportResultSchema.Type;

/** What a file's history kind is: a Studio document's kind, or `file` for a text file. */
export const StudioDocumentHistoryKindSchema = Schema.Literals([...studioDocumentKinds, "file"]);

export const StudioDocumentCheckpointSchema = Schema.Struct({
  checkpointId: StudioNonEmptyId,
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  summary: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  uncompressedBytes: StudioNonNegativeInt,
  isCurrent: Schema.Boolean,
});
export type StudioDocumentCheckpoint = typeof StudioDocumentCheckpointSchema.Type;

export const StudioDocumentHistoryListResultSchema = Schema.Struct({
  fileId: StudioFileId,
  title: Schema.String,
  kind: StudioDocumentHistoryKindSchema,
  checkpoints: Schema.Array(StudioDocumentCheckpointSchema),
});
export type StudioDocumentHistoryListResult = typeof StudioDocumentHistoryListResultSchema.Type;

export const StudioDocumentHistoryRestoreResultSchema = Schema.Struct({
  fileId: StudioFileId,
  title: Schema.String,
  restoredCheckpointId: StudioNonEmptyId,
  summary: Schema.NullOr(Schema.String),
  /** Pictures the restored document names that are no longer in the library. */
  missingAssetCount: Schema.optionalKey(StudioNonNegativeInt),
});
export type StudioDocumentHistoryRestoreResult =
  typeof StudioDocumentHistoryRestoreResultSchema.Type;

export const StudioDocumentOpFailureSchema = Schema.Struct({
  ok: Schema.Literal(false),
  error: StudioDocumentFailureCodeSchema,
  message: Schema.String,
  latestVersion: Schema.optionalKey(StudioDocumentVersionMetaSchema),
  validationIssues: Schema.optionalKey(
    Schema.Array(StudioDocumentValidationIssueSchema).check(
      Schema.isMaxLength(studioMaxDocumentValidationIssues),
    ),
  ),
});
export type StudioDocumentOpFailureWire = typeof StudioDocumentOpFailureSchema.Type;

export const StudioDocumentOpResponseSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("guide"),
    data: StudioDocumentGuideResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("create"),
    data: StudioDocumentCreateResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("read"),
    data: StudioDocumentReadResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("patch"),
    data: StudioDocumentPatchResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("preview"),
    data: StudioDocumentPreviewResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("export"),
    data: StudioDocumentExportResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("history_list"),
    data: StudioDocumentHistoryListResultSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(true),
    operation: Schema.Literal("history_restore"),
    data: StudioDocumentHistoryRestoreResultSchema,
  }),
  StudioDocumentOpFailureSchema,
]);
export type StudioDocumentOpResponse = typeof StudioDocumentOpResponseSchema.Type;

export type StudioDocumentOpResult<T> =
  { readonly ok: true; readonly data: T } | StudioDocumentOpFailureWire;
