import { parseCsvText, type ParseCsvOptions } from "@zeke/shared";

/**
 * How a CSV file is read. Nothing in one says what parts its fields, whether
 * `1,234` is a thousand or one and a bit, or whether `02/03/2024` is in
 * February or in March, and the sheets engine reads all of it the American
 * way. So the whole file is looked at first: where its other values settle
 * a question, a value is rewritten as the engine reads it (`1234.56`,
 * `2024-03-02`); where nothing does, it stays the words it was, and is
 * counted. A wrong number that looks right is worse than none.
 */

type Delimiter = NonNullable<ParseCsvOptions["delimiter"]>;

export interface ReadCsv {
  /** The file's text without its `sep=` line. */
  readonly text: string;
  readonly delimiter: Delimiter;
  /** What a cell is given to the engine as; `null` leaves it to the sheet's own import. */
  readonly inputOf: (value: string) => string | null;
  /** How many values are kept as text as they can be read two ways, once each went through `inputOf`. */
  readonly keptAsText: () => number;
}

/** In the order a draw is settled: text has commas of its own, and hardly ever a tab. */
const delimiters: ReadonlyArray<Delimiter> = ["\t", ";", "|", ","];
/** How much of a file says what parts its fields. */
const judgedCharacters = 64 * 1024;
const judgedLines = 50;
/** No number or date is longer: nothing past it is looked at. */
const longestValue = 48;
/** The engine keeps 15 digits: a longer number is a code. */
const exactDigits = 15;

/** The line Excel reads what parts the fields from. */
const separatorLine = /^\uFEFF?sep=([,;\t|])[ \t]*(?:\r\n|\r|\n|$)/i;

/**
 * What parts the fields: whatever stands as often in the most lines. A
 * title over the table, or a comma in one field, then decides nothing.
 */
const delimiterOf = (text: string): Delimiter => {
  const lines = text
    .slice(0, judgedCharacters)
    .replace(/"[^"]*"/g, "")
    .split(/\r\n|\r|\n/)
    .filter((line) => line.trim() !== "")
    .slice(0, judgedLines);
  // One column of prices: its commas are in the numbers.
  const [first = "", ...others] = lines;
  const isPrices =
    others.length > 0 &&
    !first.includes(",") &&
    others.every((line) => /^\s*-?\d+,\d+\s*$/.test(line));
  let best: { readonly delimiter: Delimiter; readonly lines: number } = {
    delimiter: ",",
    lines: 0,
  };
  for (const delimiter of delimiters) {
    if (delimiter === "," && isPrices) continue;
    const linesWith = new Map<number, number>();
    for (const line of lines) {
      const count = line.split(delimiter).length - 1;
      if (count > 0) linesWith.set(count, (linesWith.get(count) ?? 0) + 1);
    }
    const alike = [...linesWith.values()].reduce((most, each) => Math.max(most, each), 0);
    if (alike > best.lines) best = { delimiter, lines: alike };
  }
  return isPrices && best.lines === 0 ? ";" : best.delimiter;
};

interface NumberParts {
  readonly sign: string;
  readonly currency: string;
  readonly digits: string;
  readonly percent: string;
}

const currencies = "€$£";

/** A value that is a number however its commas and points are read, apart from its sign and unit. */
const numberParts = (value: string): NumberParts | null => {
  const match = /^([+-]?) ?([€$£]?) ?(\d[\d.,\u0020\u00A0\u202F]*)([%€$£]?)$/.exec(value);
  if (match === null) return null;
  const [, sign = "", before = "", body = "", after = ""] = match;
  const unspaced = body.trim();
  // Some countries part the thousands with a space.
  const digits = /^\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d+)?$/.test(unspaced)
    ? unspaced.replace(/[ \u00A0\u202F]/g, "")
    : unspaced;
  const isNumber =
    /^\d+$/.test(digits) ||
    isThousand(digits) ||
    isClearly(digits, ",", ".") ||
    isClearly(digits, ".", ",");
  if (!isNumber) return null;
  const isUnit = currencies.includes(after);
  return {
    sign: sign === "-" ? "-" : "",
    currency: before !== "" ? before : isUnit ? after : "",
    digits,
    percent: after === "%" ? "%" : "",
  };
};

/** Whether `digits` can only be a number whose decimals follow `mark`, `other` parting its thousands. */
const isClearly = (digits: string, mark: "," | ".", other: "," | "."): boolean => {
  const [whole = "", decimals, ...more] = digits.split(mark);
  if (decimals === undefined) return whole.split(other).length > 2 && isGrouped(whole, other);
  if (more.length > 0 || !/^\d+$/.test(decimals)) return false;
  if (whole.includes(other)) return isGrouped(whole, other);
  // Three digits after one mark may be thousands, unless nothing would write those so.
  return /^\d+$/.test(whole) && (decimals.length !== 3 || whole.length > 3 || whole === "0");
};
const isGrouped = (whole: string, mark: "," | "."): boolean =>
  whole.split(mark).every((group, index) => (index === 0 ? /^\d{1,3}$/ : /^\d{3}$/).test(group));

interface DateParts {
  readonly first: number;
  readonly second: number;
  readonly year: number;
  readonly mark: string;
  readonly time: string;
}
const dateParts = (value: string): DateParts | null => {
  const match =
    /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?$/.exec(value) ??
    /^(\d{1,2})(\/)(\d{1,2})\2(\d{2})()$/.exec(value);
  if (match === null) return null;
  const year = Number(match[4]);
  return {
    first: Number(match[1]),
    second: Number(match[3]),
    // As Excel reads two digits.
    year: match[4]!.length === 4 ? year : year + (year < 30 ? 2000 : 1900),
    mark: match[2]!,
    time: match[5] ?? "",
  };
};
const isDate = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1900 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
/** Which of a date's numbers is the day, when only one of them can be. */
const dayOf = ({ first, second, mark }: DateParts): "first" | "second" | null =>
  first > 12 && second <= 12
    ? "first"
    : second > 12 && first <= 12
      ? "second"
      : // Only countries that write the day first part a date with points.
        mark === "."
        ? "first"
        : null;

const isAlone = (one: number, other: number) => one > 0 && other === 0;

const asText = (value: string) => `'${value}`;

const two = (number: number) => String(number).padStart(2, "0");

export const readCsv = (file: string): ReadCsv => {
  const separator = separatorLine.exec(file);
  const text = separator === null ? file : file.slice(separator[0].length);
  const named = delimiters.find((each) => each === separator?.[1]);
  const delimiter = named ?? delimiterOf(text);

  const clear = { comma: 0, point: 0, dayFirst: 0, monthFirst: 0 };
  const parsed = parseCsvText(text, { delimiter });
  for (const row of parsed.ok ? parsed.rows : []) {
    for (const cell of row) {
      const value = cell.trim();
      if (value === "" || value.length > longestValue) continue;
      const digits = numberParts(value)?.digits;
      if (digits !== undefined) {
        // A code says nothing of how numbers are written.
        if (isCode(digits)) continue;
        if (isClearly(digits, ",", ".")) clear.comma += 1;
        else if (isClearly(digits, ".", ",")) clear.point += 1;
        continue;
      }
      const date = dateParts(value);
      const day = date === null ? null : dayOf(date);
      if (day === "first") clear.dayFirst += 1;
      else if (day === "second") clear.monthFirst += 1;
    }
  }
  const hasDecimalCommas = delimiter !== "," && isAlone(clear.comma, clear.point);
  // Where commas part the fields, a number is written with points unless the file shows otherwise.
  const hasDecimalPoints =
    isAlone(clear.point, clear.comma) ||
    (delimiter === "," && clear.comma === 0 && clear.point === 0);
  // No country with decimal commas writes the month first.
  const isDayFirst =
    isAlone(clear.dayFirst, clear.monthFirst) || (hasDecimalCommas && clear.monthFirst === 0);
  const isMonthFirst = isAlone(clear.monthFirst, clear.dayFirst);

  let kept = 0;
  const unsettled = (value: string) => {
    kept += 1;
    return asText(value);
  };

  const numberInput = (value: string, { sign, currency, digits, percent }: NumberParts) => {
    // The engine would take its zeros off.
    if (isCode(digits)) return asText(value);
    if (/[.,]/.test(digits) && !hasDecimalCommas && !hasDecimalPoints) {
      return isClearly(digits, ".", ",") ? null : unsettled(value);
    }
    const plain = hasDecimalCommas
      ? digits.replaceAll(".", "").replace(",", ".")
      : digits.replaceAll(",", "");
    if (plain.replace(/\..*$/, "").length > exactDigits) return asText(value);
    // Written as the engine reads it.
    if (!hasDecimalCommas || `${sign}${plain}` === value) return null;
    // It knows only these two, and no sign before them.
    if (currency === "") return `${sign}${plain}${percent}`;
    return currency === "£" || sign !== "" ? asText(value) : `${currency}${plain}`;
  };

  const dateInput = (value: string, date: DateParts) => {
    const { first, second, year, time } = date;
    const day = dayOf(date) ?? (isDayFirst ? "first" : isMonthFirst ? "second" : null);
    if (day === null && first !== second) return unsettled(value);
    const [dayNumber, month] = day === "second" ? [second, first] : [first, second];
    if (!isDate(year, month, dayNumber)) return asText(value);
    // The month first is how the engine reads one, and shows it as it was.
    if (day === "second" && date.mark === "/" && time === "") return null;
    return `${year}-${two(month)}-${two(dayNumber)}${time === "" ? "" : ` ${time}`}`;
  };

  return {
    text,
    delimiter,
    inputOf: (cell) => {
      const value = cell.trim();
      if (value === "" || value.length > longestValue) return null;
      const number = numberParts(value);
      if (number !== null) return numberInput(value, number);
      const date = dateParts(value);
      return date === null ? null : dateInput(value, date);
    },
    keptAsText: () => kept,
  };
};

/** Digits with a zero before them, such as `007` and `00.50`. */
const isCode = (digits: string) => /^0\d/.test(digits);
const isThousand = (digits: string) => /^\d{1,3}[.,]\d{3}$/.test(digits);
