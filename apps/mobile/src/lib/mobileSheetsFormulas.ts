import {
  colLettersToIndex,
  formatA1Ref,
  studioMaxSheetCols,
  studioMaxSheetRangeExpand,
  studioMaxSheetRows,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";

/**
 * The phone's own calculation of a workbook's formulas, plain ES2022 so
 * Hermes runs it: the desktop calculates with IronCalc in its main
 * process, which the phone does not have, and calculated values are never
 * in the doc (`spaceWorkbook.ts` on the desktop). It knows arithmetic,
 * comparisons, `&`, references (`B4`, `$B$4`, `Budget!B4`,
 * `'Q1 plan'!A1:B3`), and the common functions below; anything else
 * reads as `#NAME?`, never as a wrong number. A formula that refers to
 * itself reads `#CIRC!`.
 */

/** A cell's calculated value: a number, text, a truth value, nothing, or an error. */
export type SheetValue =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly value: string };

const empty: SheetValue = { kind: "empty" };
const num = (value: number): SheetValue =>
  Number.isFinite(value) ? { kind: "number", value } : { kind: "error", value: "#NUM!" };
const text = (value: string): SheetValue => ({ kind: "text", value });
const bool = (value: boolean): SheetValue => ({ kind: "bool", value });
const error = (value: string): SheetValue => ({ kind: "error", value });

const numberPattern = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;

/** A typed input that is not a formula, as a value: a number when it reads as one. */
export const literalValue = (input: string): SheetValue => {
  const trimmed = input.trim();
  if (trimmed === "") return empty;
  if (numberPattern.test(trimmed)) return num(Number(trimmed));
  const upper = trimmed.toUpperCase();
  if (upper === "TRUE" || upper === "FALSE") return bool(upper === "TRUE");
  return text(input);
};

// --- Tokens ---------------------------------------------------------------

type Token =
  | { readonly t: "num"; readonly v: number }
  | { readonly t: "str"; readonly v: string }
  | { readonly t: "err"; readonly v: string }
  | { readonly t: "ref"; readonly sheet: string | null; readonly col: number; readonly row: number }
  | { readonly t: "name"; readonly v: string }
  | { readonly t: "op"; readonly v: string };

const refBody = /^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})/;

const readRef = (source: string, at: number, sheet: string | null) => {
  const match = refBody.exec(source.slice(at));
  if (match === null) return null;
  const col = colLettersToIndex(match[1] ?? "");
  const row = Number(match[2]);
  const next = source[at + match[0].length] ?? "";
  if (col === null || /[A-Za-z0-9_(.]/.test(next)) return null;
  return { token: { t: "ref" as const, sheet, col, row }, end: at + match[0].length };
};

const tokenize = (source: string): ReadonlyArray<Token> | null => {
  const tokens: Array<Token> = [];
  let at = 0;
  while (at < source.length) {
    const char = source[at] ?? "";
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (char === '"') {
      let value = "";
      at += 1;
      for (;;) {
        if (at >= source.length) return null;
        if (source[at] === '"') {
          if (source[at + 1] === '"') {
            value += '"';
            at += 2;
            continue;
          }
          at += 1;
          break;
        }
        value += source[at];
        at += 1;
      }
      tokens.push({ t: "str", v: value });
      continue;
    }
    if (char === "'") {
      // A quoted sheet name, then `!` and a reference.
      let name = "";
      at += 1;
      for (;;) {
        if (at >= source.length) return null;
        if (source[at] === "'") {
          if (source[at + 1] === "'") {
            name += "'";
            at += 2;
            continue;
          }
          at += 1;
          break;
        }
        name += source[at];
        at += 1;
      }
      if (source[at] !== "!") return null;
      const ref = readRef(source, at + 1, name);
      if (ref === null) return null;
      tokens.push(ref.token);
      at = ref.end;
      continue;
    }
    if (char === "#") {
      const match = /^#[A-Z0-9/]+[!?]?/i.exec(source.slice(at));
      if (match === null) return null;
      tokens.push({ t: "err", v: match[0].toUpperCase() });
      at += match[0].length;
      continue;
    }
    if (/[0-9.]/.test(char)) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(source.slice(at));
      if (match === null) return null;
      // `1:3` is a row range the phone does not calculate.
      tokens.push({ t: "num", v: Number(match[0]) });
      at += match[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const word = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(source.slice(at))?.[0] ?? "";
      if (word !== "" && source[at + word.length] === "!") {
        const ref = readRef(source, at + word.length + 1, word);
        if (ref === null) return null;
        tokens.push(ref.token);
        at = ref.end;
        continue;
      }
      const ref = readRef(source, at, null);
      if (ref !== null) {
        tokens.push(ref.token);
        at = ref.end;
        continue;
      }
      if (word === "") return null;
      tokens.push({ t: "name", v: word.toUpperCase() });
      at += word.length;
      continue;
    }
    const two = source.slice(at, at + 2);
    if (two === "<=" || two === ">=" || two === "<>") {
      tokens.push({ t: "op", v: two });
      at += 2;
      continue;
    }
    if ("+-*/^&=<>(),;:%".includes(char)) {
      tokens.push({ t: "op", v: char === ";" ? "," : char });
      at += 1;
      continue;
    }
    return null;
  }
  return tokens;
};

// --- Syntax ---------------------------------------------------------------

type Node =
  | { readonly n: "value"; readonly v: SheetValue }
  | { readonly n: "ref"; readonly sheet: string | null; readonly col: number; readonly row: number }
  | {
      readonly n: "range";
      readonly sheet: string | null;
      readonly col1: number;
      readonly row1: number;
      readonly col2: number;
      readonly row2: number;
    }
  | { readonly n: "call"; readonly name: string; readonly args: ReadonlyArray<Node> }
  | { readonly n: "unary"; readonly op: string; readonly arg: Node }
  | { readonly n: "percent"; readonly arg: Node }
  | { readonly n: "binary"; readonly op: string; readonly left: Node; readonly right: Node };

/** Calculation budgets so shared or malicious workbooks never hang or crash a phone. */
export const maxFormulaDepth = 64;
export const maxFormulaSteps = 100_000;
/** Excel's per-cell text limit: stops exponential CONCAT / `&` growth. */
export const maxFormulaTextLength = 32_767;
/** Maximum decimals passed to `Number.prototype.toFixed` (JS throws past 100). */
const maxFormatDecimals = 20;

const parse = (tokens: ReadonlyArray<Token>): Node | null => {
  let at = 0;
  let depth = 0;
  const peek = () => tokens[at];
  const isOp = (value: string) => {
    const token = peek();
    return token?.t === "op" && token.v === value;
  };
  const take = () => tokens[at++];

  const levels: ReadonlyArray<ReadonlyArray<string>> = [
    ["=", "<>", "<", ">", "<=", ">="],
    ["&"],
    ["+", "-"],
    ["*", "/"],
    ["^"],
  ];

  const binary = (level: number): Node | null => {
    if (level >= levels.length) return unary();
    let left = binary(level + 1);
    if (left === null) return null;
    for (;;) {
      const token = peek();
      if (token?.t !== "op" || !(levels[level] ?? []).includes(token.v)) return left;
      take();
      const right = binary(level + 1);
      if (right === null) return null;
      left = { n: "binary", op: token.v, left, right };
    }
  };

  const unary = (): Node | null => {
    if (isOp("-") || isOp("+")) {
      if (depth >= maxFormulaDepth) return null;
      depth += 1;
      const sign = take();
      const op = sign?.t === "op" ? sign.v : "+";
      const arg = unary();
      depth -= 1;
      return arg === null ? null : { n: "unary", op, arg };
    }
    let node = primary();
    while (node !== null && isOp("%")) {
      take();
      node = { n: "percent", arg: node };
    }
    return node;
  };

  const primary = (): Node | null => {
    const token = take();
    if (token === undefined) return null;
    switch (token.t) {
      case "num":
        return { n: "value", v: num(token.v) };
      case "str":
        return { n: "value", v: text(token.v) };
      case "err":
        return { n: "value", v: error(token.v) };
      case "ref": {
        if (isOp(":")) {
          take();
          const end = take();
          if (end?.t !== "ref") return null;
          return {
            n: "range",
            sheet: token.sheet,
            col1: Math.min(token.col, end.col),
            row1: Math.min(token.row, end.row),
            col2: Math.max(token.col, end.col),
            row2: Math.max(token.row, end.row),
          };
        }
        return { n: "ref", sheet: token.sheet, col: token.col, row: token.row };
      }
      case "name": {
        if (token.v === "TRUE" || token.v === "FALSE") {
          if (isOp("(")) {
            take();
            if (!isOp(")")) return null;
            take();
          }
          return { n: "value", v: bool(token.v === "TRUE") };
        }
        if (!isOp("(")) return { n: "value", v: error("#NAME?") };
        if (depth >= maxFormulaDepth) return null;
        depth += 1;
        take();
        const args: Array<Node> = [];
        if (isOp(")")) {
          take();
          depth -= 1;
          return { n: "call", name: token.v, args };
        }
        for (;;) {
          const arg = binary(0);
          if (arg === null) {
            depth -= 1;
            return null;
          }
          args.push(arg);
          if (isOp(",")) {
            take();
            continue;
          }
          if (isOp(")")) {
            take();
            depth -= 1;
            return { n: "call", name: token.v, args };
          }
          depth -= 1;
          return null;
        }
      }
      default: {
        if (token.v !== "(") return null;
        if (depth >= maxFormulaDepth) return null;
        depth += 1;
        const inner = binary(0);
        depth -= 1;
        if (inner === null || !isOp(")")) return null;
        take();
        return inner;
      }
    }
  };

  const root = binary(0);
  return root === null || at !== tokens.length ? null : root;
};

// --- Values -----------------------------------------------------------------

const toNumber = (value: SheetValue): number | SheetValue => {
  switch (value.kind) {
    case "number":
      return value.value;
    case "bool":
      return value.value ? 1 : 0;
    case "empty":
      return 0;
    case "text": {
      const trimmed = value.value.trim();
      return numberPattern.test(trimmed) ? Number(trimmed) : error("#VALUE!");
    }
    default:
      return value;
  }
};

const toText = (value: SheetValue): string => {
  switch (value.kind) {
    case "number":
      return formatNumber(value.value);
    case "bool":
      return value.value ? "TRUE" : "FALSE";
    case "empty":
      return "";
    default:
      return value.value;
  }
};

const toBool = (value: SheetValue): boolean | SheetValue => {
  switch (value.kind) {
    case "bool":
      return value.value;
    case "number":
      return value.value !== 0;
    case "empty":
      return false;
    case "text": {
      const upper = value.value.trim().toUpperCase();
      return upper === "TRUE" ? true : upper === "FALSE" ? false : error("#VALUE!");
    }
    default:
      return value;
  }
};

/** A number as a cell shows it with no format: at most 10 significant digits, no trailing fractional zeros. */
export const formatNumber = (value: number): string => {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const fixed = value.toPrecision(10);
  if (fixed.includes("e")) return fixed;
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
};

const compare = (left: SheetValue, right: SheetValue): number => {
  const rank = (value: SheetValue) =>
    value.kind === "number" || value.kind === "empty" ? 0 : value.kind === "text" ? 1 : 2;
  const a = left.kind === "empty" && right.kind === "text" ? text("") : left;
  const b = right.kind === "empty" && left.kind === "text" ? text("") : right;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.kind === "text" && b.kind === "text") {
    const x = a.value.toLowerCase();
    const y = b.value.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = toNumber(a);
  const y = toNumber(b);
  return typeof x === "number" && typeof y === "number" ? x - y : 0;
};

// --- The workbook -----------------------------------------------------------

/** Calculated values of every cell with an input, by sheet id, then by canonical address. */
export type WorkbookValues = ReadonlyMap<string, ReadonlyMap<string, SheetValue>>;

const isFormula = (input: string) => input.startsWith("=") && input.length > 1;

/** Calculates every cell of `workbook` that holds an input. */
export const calculateWorkbook = (workbook: StudioSheetsWorkbook): WorkbookValues => {
  const sheetByName = new Map(
    workbook.sheets.map((sheet) => [sheet.name.toLowerCase(), sheet.sheetId]),
  );
  const inputs = new Map(
    workbook.sheets.map((sheet) => [
      sheet.sheetId,
      new Map(Object.entries(sheet.cells).map(([address, cell]) => [address, cell.input])),
    ]),
  );
  const done = new Map<string, Map<string, SheetValue>>(
    workbook.sheets.map((sheet) => [sheet.sheetId, new Map()]),
  );
  const visiting = new Set<string>();
  const parsed = new Map<string, Node | null>();
  let steps = 0;

  const sheetOf = (name: string | null, from: string) =>
    name === null ? from : (sheetByName.get(name.toLowerCase()) ?? null);

  const cellValue = (sheetId: string, col: number, row: number): SheetValue => {
    if (row < 1 || row > studioMaxSheetRows || col < 1 || col > studioMaxSheetCols) {
      return error("#REF!");
    }
    const address = formatA1Ref(row, col);
    const known = done.get(sheetId)?.get(address);
    if (known !== undefined) return known;
    const input = inputs.get(sheetId)?.get(address);
    if (input === undefined) return empty;
    const key = `${sheetId}\u0000${address}`;
    if (visiting.has(key)) return error("#CIRC!");
    if (visiting.size >= maxFormulaDepth || steps >= maxFormulaSteps) {
      const err = error("#ERROR!");
      if (visiting.size === 0) done.get(sheetId)?.set(address, err);
      return err;
    }
    steps += 1;
    visiting.add(key);
    const value = isFormula(input) ? evaluateFormula(input, sheetId) : literalValue(input);
    visiting.delete(key);
    done.get(sheetId)?.set(address, value);
    return value;
  };

  const evaluateFormula = (input: string, sheetId: string): SheetValue => {
    let node = parsed.get(input);
    if (!parsed.has(input)) {
      const tokens = tokenize(input.slice(1));
      node = tokens === null ? null : parse(tokens);
      parsed.set(input, node);
    }
    if (node === null || node === undefined) return error("#ERROR!");
    const value = evaluate(node, sheetId, 0);
    return isList(value) ? (value[0] ?? empty) : value;
  };

  type Evaluated = SheetValue | ReadonlyArray<SheetValue>;

  const isList = (value: Evaluated): value is ReadonlyArray<SheetValue> => Array.isArray(value);

  const evaluate = (node: Node, sheetId: string, depth: number): Evaluated => {
    if (depth >= maxFormulaDepth || steps >= maxFormulaSteps) return error("#ERROR!");
    steps += 1;
    switch (node.n) {
      case "value":
        return node.v;
      case "ref": {
        const target = sheetOf(node.sheet, sheetId);
        return target === null ? error("#REF!") : cellValue(target, node.col, node.row);
      }
      case "range": {
        const target = sheetOf(node.sheet, sheetId);
        if (target === null) return error("#REF!");
        const size = (node.col2 - node.col1 + 1) * (node.row2 - node.row1 + 1);
        if (size > studioMaxSheetRangeExpand) return error("#REF!");
        if (steps + size > maxFormulaSteps) return error("#ERROR!");
        steps += size;
        const values: Array<SheetValue> = [];
        for (let row = node.row1; row <= node.row2; row += 1) {
          for (let col = node.col1; col <= node.col2; col += 1) {
            values.push(cellValue(target, col, row));
          }
        }
        return values;
      }
      case "unary": {
        const arg = scalar(evaluate(node.arg, sheetId, depth + 1));
        const value = toNumber(arg);
        if (typeof value !== "number") return value;
        return num(node.op === "-" ? -value : value);
      }
      case "percent": {
        const value = toNumber(scalar(evaluate(node.arg, sheetId, depth + 1)));
        return typeof value === "number" ? num(value / 100) : value;
      }
      case "binary":
        return binaryOf(
          node.op,
          scalar(evaluate(node.left, sheetId, depth + 1)),
          scalar(evaluate(node.right, sheetId, depth + 1)),
        );
      default:
        return call(node.name, node.args, sheetId, depth + 1);
    }
  };

  const scalar = (value: Evaluated): SheetValue =>
    isList(value) ? (value.length === 1 ? (value[0] ?? empty) : error("#VALUE!")) : value;

  const binaryOf = (op: string, left: SheetValue, right: SheetValue): SheetValue => {
    if (left.kind === "error") return left;
    if (right.kind === "error") return right;
    if (op === "&") {
      const a = toText(left);
      const b = toText(right);
      if (a.length + b.length > maxFormulaTextLength) return error("#VALUE!");
      return text(a + b);
    }
    if (["=", "<>", "<", ">", "<=", ">="].includes(op)) {
      const order = compare(left, right);
      switch (op) {
        case "=":
          return bool(order === 0);
        case "<>":
          return bool(order !== 0);
        case "<":
          return bool(order < 0);
        case ">":
          return bool(order > 0);
        case "<=":
          return bool(order <= 0);
        default:
          return bool(order >= 0);
      }
    }
    const a = toNumber(left);
    if (typeof a !== "number") return a;
    const b = toNumber(right);
    if (typeof b !== "number") return b;
    switch (op) {
      case "+":
        return num(a + b);
      case "-":
        return num(a - b);
      case "*":
        return num(a * b);
      case "/":
        return b === 0 ? error("#DIV/0!") : num(a / b);
      default:
        return num(a ** b);
    }
  };

  /** Every value the arguments name, ranges spread out. */
  const spread = (args: ReadonlyArray<Node>, sheetId: string, depth: number) =>
    args.flatMap((arg) => {
      const value = evaluate(arg, sheetId, depth);
      return isList(value)
        ? value.map((item) => ({ value: item, fromRange: true }))
        : [{ value, fromRange: arg.n === "ref" }];
    });

  /** The numbers among the arguments, as SUM reads them; the first error, if any. */
  const numbersOf = (
    args: ReadonlyArray<Node>,
    sheetId: string,
    depth: number,
  ): Array<number> | SheetValue => {
    const numbers: Array<number> = [];
    for (const { value, fromRange } of spread(args, sheetId, depth)) {
      if (value.kind === "error") return value;
      if (value.kind === "number") numbers.push(value.value);
      else if (!fromRange && value.kind !== "empty") {
        const read = toNumber(value);
        if (typeof read !== "number") return read;
        numbers.push(read);
      }
    }
    return numbers;
  };

  const one = (
    args: ReadonlyArray<Node>,
    index: number,
    sheetId: string,
    depth: number,
  ): SheetValue => {
    const arg = args[index];
    return arg === undefined ? empty : scalar(evaluate(arg, sheetId, depth));
  };

  const numberArg = (args: ReadonlyArray<Node>, index: number, sheetId: string, depth: number) =>
    toNumber(one(args, index, sheetId, depth));

  const rounding = (
    args: ReadonlyArray<Node>,
    sheetId: string,
    depth: number,
    mode: "near" | "up" | "down",
  ) => {
    const value = numberArg(args, 0, sheetId, depth);
    if (typeof value !== "number") return value;
    const places = args.length > 1 ? numberArg(args, 1, sheetId, depth) : 0;
    if (typeof places !== "number") return places;
    const factor = 10 ** Math.trunc(places);
    const scaled = Math.abs(value) * factor;
    const rounded =
      mode === "near"
        ? Math.round(scaled + 1e-9)
        : mode === "up"
          ? Math.ceil(scaled - 1e-9)
          : Math.floor(scaled + 1e-9);
    return num((Math.sign(value) * rounded) / factor);
  };

  const call = (
    name: string,
    args: ReadonlyArray<Node>,
    sheetId: string,
    depth: number,
  ): SheetValue => {
    switch (name) {
      case "SUM":
      case "AVERAGE":
      case "MIN":
      case "MAX":
      case "PRODUCT":
      case "MEDIAN": {
        const numbers = numbersOf(args, sheetId, depth);
        if (!Array.isArray(numbers)) return numbers;
        if (name === "SUM") return num(numbers.reduce((sum, value) => sum + value, 0));
        if (name === "PRODUCT") return num(numbers.reduce((product, value) => product * value, 1));
        if (numbers.length === 0) return name === "AVERAGE" ? error("#DIV/0!") : num(0);
        if (name === "AVERAGE") {
          return num(numbers.reduce((sum, value) => sum + value, 0) / numbers.length);
        }
        if (name === "MIN" || name === "MAX") {
          let best = numbers[0]!;
          for (let index = 1; index < numbers.length; index += 1) {
            const candidate = numbers[index]!;
            if (name === "MIN" ? candidate < best : candidate > best) best = candidate;
          }
          return num(best);
        }
        const sorted = [...numbers].sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        return num(
          sorted.length % 2 === 1
            ? (sorted[middle] ?? 0)
            : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2,
        );
      }
      case "COUNT":
        return num(
          spread(args, sheetId, depth).filter(({ value }) => value.kind === "number").length,
        );
      case "COUNTA":
        return num(
          spread(args, sheetId, depth).filter(({ value }) => value.kind !== "empty").length,
        );
      case "IF": {
        const test = toBool(one(args, 0, sheetId, depth));
        if (typeof test !== "boolean") return test;
        return test
          ? args.length > 1
            ? one(args, 1, sheetId, depth)
            : bool(true)
          : args.length > 2
            ? one(args, 2, sheetId, depth)
            : bool(false);
      }
      case "IFERROR": {
        const value = one(args, 0, sheetId, depth);
        return value.kind === "error" ? one(args, 1, sheetId, depth) : value;
      }
      case "AND":
      case "OR": {
        const values = spread(args, sheetId, depth).filter(({ value }) => value.kind !== "empty");
        let result = name === "AND";
        for (const { value } of values) {
          const read = toBool(value);
          if (typeof read !== "boolean") return read;
          result = name === "AND" ? result && read : result || read;
        }
        return bool(result);
      }
      case "NOT": {
        const read = toBool(one(args, 0, sheetId, depth));
        return typeof read === "boolean" ? bool(!read) : read;
      }
      case "ROUND":
        return rounding(args, sheetId, depth, "near");
      case "ROUNDUP":
        return rounding(args, sheetId, depth, "up");
      case "ROUNDDOWN":
        return rounding(args, sheetId, depth, "down");
      case "ABS":
      case "INT":
      case "SQRT": {
        const value = numberArg(args, 0, sheetId, depth);
        if (typeof value !== "number") return value;
        if (name === "ABS") return num(Math.abs(value));
        if (name === "INT") return num(Math.floor(value));
        return value < 0 ? error("#NUM!") : num(Math.sqrt(value));
      }
      case "POWER":
      case "MOD": {
        const a = numberArg(args, 0, sheetId, depth);
        if (typeof a !== "number") return a;
        const b = numberArg(args, 1, sheetId, depth);
        if (typeof b !== "number") return b;
        if (name === "POWER") return num(a ** b);
        return b === 0 ? error("#DIV/0!") : num(a - b * Math.floor(a / b));
      }
      case "CONCAT":
      case "CONCATENATE": {
        let out = "";
        for (const { value } of spread(args, sheetId, depth)) {
          if (value.kind === "error") return value;
          const part = toText(value);
          if (out.length + part.length > maxFormulaTextLength) return error("#VALUE!");
          out += part;
        }
        return text(out);
      }
      case "LEN":
      case "UPPER":
      case "LOWER":
      case "TRIM": {
        const value = one(args, 0, sheetId, depth);
        if (value.kind === "error") return value;
        const words = toText(value);
        if (name === "LEN") return num(words.length);
        if (name === "UPPER") return text(words.toUpperCase());
        if (name === "LOWER") return text(words.toLowerCase());
        return text(words.trim().replace(/ +/g, " "));
      }
      default:
        return error("#NAME?");
    }
  };

  for (const sheet of workbook.sheets) {
    for (const address of Object.keys(sheet.cells)) {
      const ref = /^([A-Z]{1,3})([0-9]+)$/.exec(address);
      const col = colLettersToIndex(ref?.[1] ?? "");
      if (ref === null || col === null) continue;
      cellValue(sheet.sheetId, col, Number(ref[2]));
    }
  }
  return done;
};

/** The simple numeric, currency, or percentage formats the phone formats directly. */
const simpleNumberFormatPattern = /^([$€£¥])?([#0,]+)(?:\.(0+))?(%)?$/;

/** A calculated value as its cell shows it, with its number format when it matches the supported subset. */
export const displayValue = (value: SheetValue, numberFormat?: string): string => {
  if (value.kind !== "number") return toText(value);
  if (numberFormat === undefined || numberFormat === "" || numberFormat === "General") {
    return formatNumber(value.value);
  }
  const match = simpleNumberFormatPattern.exec(numberFormat.trim());
  if (match === null) {
    return formatNumber(value.value);
  }
  const prefix = match[1] ?? "";
  const wholePattern = match[2] ?? "0";
  const decimals = Math.min(maxFormatDecimals, (match[3] ?? "").length);
  const percent = match[4] === "%";
  const grouped = wholePattern.includes(",");
  const shown = percent ? value.value * 100 : value.value;
  if (!Number.isFinite(shown)) return formatNumber(value.value);
  const fixed = Math.abs(shown).toFixed(decimals);
  const [whole = "0", fraction] = fixed.split(".");
  const wholeShown = grouped ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : whole;
  return `${shown < 0 ? "-" : ""}${prefix}${wholeShown}${fraction === undefined ? "" : `.${fraction}`}${percent ? "%" : ""}`;
};
