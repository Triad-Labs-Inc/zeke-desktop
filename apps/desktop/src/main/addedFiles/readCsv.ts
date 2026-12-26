import { type CsvCellInput, parseCsvText, type ParseCsvOptions } from "@zeke/shared";

/**
 * How a CSV file is read. Nothing in one says what parts its fields, whether
 * `1,234` is a thousand or one and a bit, or whether `02/03/2024` is in
 * February or in March, and the sheets engine reads all of it the American
 * way. So the whole file is looked at first: where the other values of a
 * column settle a question, or those of the file when the column says
 * nothing, a value is rewritten as the engine reads it (`1234.56`,
 * `2024-03-02`); where nothing does, it stays the words it was, and is
 * counted. A wrong number that looks right is worse than none.
 */

type Delimiter = NonNullable<ParseCsvOptions["delimiter"]>;

export interface ReadCsv {
  /** The file's text without its `sep=` line. */
  readonly text: string;
  readonly delimiter: Delimiter;
  /** What a cell of a column (from 0) is given to the engine as; `null` leaves it to the sheet's own import. */
  readonly inputOf: (value: string, column: number) => CsvCellInput | null;
  /** How many values are kept as text as they can be read two ways, once each went through `inputOf`. */
  readonly keptAsText: () => number;
}

/** In the order a draw is settled. */
const delimiters: ReadonlyArray<Delimiter> = ["\t", ";", "|", ","];
/** How much of a file says what parts its fields. */
const judgedCharacters = 64 * 1024;
const judgedLines = 50;
/** No number or date is longer: nothing past it is looked at. */
const longestValue = 48;
/**
 * The engine counts with 15 digits, as Excel does. A longer whole number is a
 * code, whose last digits matter. Decimals may be longer, as programs write
 * them (`0.30000000000000004`): the cell keeps them all, and as text they would
 * add up to nothing.
 */
const exactDigits = 15;

/** The line Excel reads what parts the fields from. */
const separatorLine = /^\uFEFF?sep=([,;\t|])[ \t]*(?:\r\n|\r|\n|$)/i;

/** In how many lines `mark` stands equally often. */
const linesAlike = (lines: ReadonlyArray<string>, mark: Delimiter): number => {
  const linesWith = new Map<number, number>();
  for (const line of lines) {
    const count = line.split(mark).length - 1;
    if (count > 0) linesWith.set(count, (linesWith.get(count) ?? 0) + 1);
  }
  return Math.max(0, ...linesWith.values());
};

/**
 * What parts the fields: whatever stands as often in the most lines. A
 * title over the table, or a comma in one field, then decides nothing.
 */
const delimiterOf = (
  text: string,
): {
  readonly delimiter: Delimiter;
  /** One column of values with a comma in each: decimals, or two numbers. */
  readonly isOneColumn: boolean;
} => {
  const judged = text.slice(0, judgedCharacters).replace(/"[^"]*"/g, "");
  const lines = judged
    .split(/\r\n|\r|\n/)
    .filter((line) => line.trim() !== "")
    .slice(0, judgedLines);
  const [first = "", ...others] = lines;
  if (
    others.length > 0 &&
    !/[,;\t|]/.test(first) &&
    others.every((line) => /^\s*-?\d[\d.]*,\d+\s*$/.test(line))
  ) {
    return { delimiter: ";", isOneColumn: true };
  }
  // A line with an empty one under it is a title.
  const table = /^[^\r\n]+(?:\r\n|\r(?!\n)|\n)[ \t]*[\r\n]/.test(judged) ? others : lines;
  const commas = linesAlike(lines, ",");
  // In a draw the commas part the fields, unless each can be a decimal one.
  const mayBeDecimals = !table.some((line) => /(?<!\d),|,(?!\d)/.test(line));
  let best: { readonly delimiter: Delimiter; readonly alike: number } = {
    delimiter: ",",
    alike: 0,
  };
  for (const delimiter of delimiters) {
    const alike = linesAlike(lines, delimiter);
    const isBeaten =
      alike === commas &&
      // Text has commas of its own, and hardly ever a tab.
      (delimiter === ";" || delimiter === "|") &&
      !(mayBeDecimals && table[0]?.includes(delimiter) === true);
    if (!isBeaten && alike > best.alike) best = { delimiter, alike };
  }
  return { delimiter: best.delimiter, isOneColumn: false };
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
/** `192.168.100.101`, whose thousands would read as those of one number. */
const isAddress = (value: string): boolean => {
  const match = /^(\d{1,3})([.,])(\d{3})\2(\d{3})\2(\d{3})$/.exec(value);
  return match !== null && [match[1], match[3], match[4], match[5]].every((n) => Number(n) <= 255);
};
const isGrouped = (whole: string, mark: "," | "."): boolean =>
  whole.split(mark).every((group, index) => (index === 0 ? /^\d{1,3}$/ : /^\d{3}$/).test(group));

interface DateParts {
  readonly first: number;
  readonly second: number;
  readonly year: number;
  readonly mark: string;
  readonly time: string;
  /** Whether it may as well be a year, a month and a day: `24/12/25`. */
  readonly mayStartWithYear: boolean;
}
const dateParts = (value: string): DateParts | null => {
  const match =
    /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?$/.exec(value) ??
    /^(\d{1,2})(\/)(\d{1,2})\2(\d{2})()$/.exec(value);
  if (match === null) return null;
  const [first, second, year] = [Number(match[1]), Number(match[3]), Number(match[4])];
  return {
    first,
    second,
    // As Excel reads two digits.
    year: match[4]!.length === 4 ? year : year + (year < 30 ? 2000 : 1900),
    mark: match[2]!,
    time: match[5] ?? "",
    mayStartWithYear:
      match[4]!.length === 2 && match[1]!.length === 2 && isDate(2000 + first, second, year),
  };
};
const isDate = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1900 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
/** Which of a date's numbers is the day, when only one of them can be. */
const dayOf = ({ first, second, mark, mayStartWithYear }: DateParts): "first" | "second" | null =>
  mayStartWithYear
    ? null
    : first > 12 && second <= 12
      ? "first"
      : second > 12 && first <= 12
        ? "second"
        : // Only countries that write the day first part a date with points.
          mark === "."
          ? "first"
          : null;

/** What the values of a column, or of the whole file, show of how it is written. */
class Evidence {
  /** Numbers whose decimals can only follow a comma, or a point, by that mark. */
  readonly #decimals = { ",": 0, ".": 0 };
  /** Of those, the ones with both marks, which can be nothing but one number. */
  readonly #certain = { ",": 0, ".": 0 };
  readonly #days = { first: 0, second: 0 };

  addNumber(digits: string) {
    const mark = decimalMarkIn(digits);
    if (mark === null) return;
    this.#decimals[mark] += 1;
    if (hasBothMarks(digits)) this.#certain[mark] += 1;
  }
  addDate(date: DateParts) {
    const day = dayOf(date);
    if (day !== null) this.#days[day] += 1;
  }

  /**
   * What the decimals follow: `null` when the values disagree, `undefined`
   * when none says. Where a comma may as well part two fields or two
   * numbers (`areCommasOpen`), only a number with both marks shows it.
   */
  decimalMark(areCommasOpen: boolean): DecimalMark | null | undefined {
    const certain = alone(this.#certain, ",", ".");
    if (certain !== undefined) return certain;
    const mark = alone(this.#decimals, ",", ".");
    return mark === "," && areCommasOpen ? null : mark;
  }
  day() {
    return alone(this.#days, "first", "second");
  }
}

/** The one of two that was counted; `null` when both were, `undefined` when neither. */
const alone = <Name extends string>(
  counts: Readonly<Record<Name, number>>,
  one: Name,
  other: Name,
): Name | null | undefined =>
  counts[one] > 0 ? (counts[other] > 0 ? null : one) : counts[other] > 0 ? other : undefined;

type DecimalMark = "," | ".";
const hasBothMarks = (digits: string) => digits.includes(",") && digits.includes(".");
/** What the decimals of `digits` follow when nothing else can be; `null` when it does not say. */
const decimalMarkIn = (digits: string): DecimalMark | null =>
  isClearly(digits, ",", ".") ? "," : isClearly(digits, ".", ",") ? "." : null;

const asText = (value: string) => `'${value}`;

const two = (number: number) => String(number).padStart(2, "0");

export const readCsv = (file: string): ReadCsv => {
  const separator = separatorLine.exec(file);
  const text = separator === null ? file : file.slice(separator[0].length);
  const named = delimiters.find((each) => each === separator?.[1]);
  const { delimiter, isOneColumn } =
    named === undefined ? delimiterOf(text) : { delimiter: named, isOneColumn: false };

  const whole = new Evidence();
  const columns: Array<Evidence> = [];
  const parsed = parseCsvText(text, { delimiter });
  for (const row of parsed.ok ? parsed.rows : []) {
    for (const [column, cell] of row.entries()) {
      const value = cell.trim();
      if (value === "" || value.length > longestValue || isAddress(value)) continue;
      const evidence = [whole, (columns[column] ??= new Evidence())];
      const digits = numberParts(value)?.digits;
      if (digits !== undefined) {
        // A code says nothing of how numbers are written.
        if (!isCode(digits)) for (const each of evidence) each.addNumber(digits);
        continue;
      }
      const date = dateParts(value);
      if (date !== null) for (const each of evidence) each.addDate(date);
    }
  }

  const areCommasOpen = delimiter === "," || isOneColumn;
  // Where commas part the fields, a number is written with points unless the file shows otherwise.
  const unsaid = delimiter === "," ? "." : null;
  const fileMark = whole.decimalMark(areCommasOpen);
  const markOf = (column: number): DecimalMark | null => {
    const mark = columns[column]?.decimalMark(areCommasOpen);
    if (mark !== undefined) return mark;
    return fileMark === undefined ? unsaid : fileMark;
  };
  const fileDay = whole.day();
  const dayIn = (column: number, { mayStartWithYear }: DateParts) => {
    const day = columns[column]?.day();
    if (day !== undefined) return day;
    // Another column does not say that this one has no year first.
    if (mayStartWithYear) return null;
    if (fileDay !== undefined) return fileDay;
    // No country with decimal commas writes the month first.
    return fileMark === "," ? "first" : null;
  };

  let kept = 0;
  const unsettled = (value: string) => {
    kept += 1;
    return asText(value);
  };

  const numberInput = (
    value: string,
    column: number,
    { sign, currency, digits, percent }: NumberParts,
  ): CsvCellInput | null => {
    // The engine would take its zeros off.
    if (isCode(digits)) return asText(value);
    const own = decimalMarkIn(digits);
    const mark = hasBothMarks(digits)
      ? own
      : /[.,]/.test(digits)
        ? // In a column of both, one with a point is what it is anywhere.
          (markOf(column) ?? (own === "." ? own : null))
        : ".";
    if (mark === null) return unsettled(value);
    // Written another way than its column.
    if (own !== null && own !== mark) return unsettled(value);
    const plain =
      mark === "," ? digits.replaceAll(".", "").replace(",", ".") : digits.replaceAll(",", "");
    if (plain.replace(/\..*$/, "").length > exactDigits) return asText(value);
    // As the engine reads it, or nothing to change.
    if (mark === "." && /^[$€]?\d[\d.,]*%?$/.test(value)) return null;
    if (`${sign}${plain}` === value) return null;
    if (currency === "") return `${sign}${plain}${percent}`;
    // It knows only these two, and no sign before them: any other is how the number is shown.
    return currency === "£" || sign !== ""
      ? {
          input: `${sign}${plain}`,
          numberFormat: `"${currency}"#,##0${plain.includes(".") ? ".00" : ""}`,
        }
      : `${currency}${plain}`;
  };

  const dateInput = (value: string, column: number, date: DateParts) => {
    const { first, second, year, time } = date;
    const day = dayOf(date) ?? dayIn(column, date);
    if (day === null && (first !== second || date.mayStartWithYear)) return unsettled(value);
    const [dayNumber, month] = day === "second" ? [second, first] : [first, second];
    if (!isDate(year, month, dayNumber)) return asText(value);
    // The month first is how the engine reads one, and shows it as it was.
    if (day === "second" && date.mark === "/" && time === "") return null;
    return `${year}-${two(month)}-${two(dayNumber)}${time === "" ? "" : ` ${time}`}`;
  };

  return {
    text,
    delimiter,
    inputOf: (cell, column) => {
      const value = cell.trim();
      if (value === "" || value.length > longestValue) return null;
      // Nobody writes one with commas: that may be a number after all.
      if (isAddress(value)) return value.includes(",") ? unsettled(value) : asText(value);
      const number = numberParts(value);
      if (number !== null) return numberInput(value, column, number);
      const date = dateParts(value);
      return date === null ? null : dateInput(value, column, date);
    },
    keptAsText: () => kept,
  };
};

/** Digits with a zero before them, such as `007` and `00.50`. */
const isCode = (digits: string) => /^0\d/.test(digits);
const isThousand = (digits: string) => /^\d{1,3}[.,]\d{3}$/.test(digits);
