import { describe, expect, it } from "vitest";
import { readCsv } from "../src/main/addedFiles/readCsv.ts";

/** What each value of a CSV file is read as; the engine's part is in `addedFiles.test.ts`. */
const read = (text: string) => {
  const csv = readCsv(text);
  return {
    delimiter: csv.delimiter,
    of: (value: string) => csv.inputOf(value, 0),
    /** What a value of each column is read as. */
    row: (...values: ReadonlyArray<string>) => values.map((value, at) => csv.inputOf(value, at)),
    kept: () => csv.keptAsText(),
  };
};

describe("what parts the fields of a CSV file", () => {
  it.each([
    ["commas", "a,b\n1,2\n", ","],
    ["semicolons, with commas in the numbers", "a;b\n1,5;2,5\n3,5;4,5\n", ";"],
    ["semicolons under a title", "Report 2024, final\n\nname;amount\nA;1,5\nB;2,5\n", ";"],
    ["commas under a title with a semicolon", "Costs; draft\na,b,c\n1,2,3\n4,5,6\n", ","],
    ["tabs, with commas in the text", "a, b\tc\nd, e\tf\n", "\t"],
    ["upright lines", "a|b\n1|2\n", "|"],
    ["marks in quotes, which say nothing", '"a;b;c",d\n"e;f;g",h\n', ","],
    ["commas in a draw, where one is in the text", "a,b;c\nd,e;f\n", ","],
    ["commas in a draw, where the first line has no other mark", "a1,2b\n1,2;3\n4,5|6;\n", ","],
    ["the same with Windows' line ends", "a1,2b\r\n1,2;3\r\n4,5|6;\r\n", ","],
    ["semicolons in a draw, where commas are all in numbers", "1,5;2\n3,5;4\n", ";"],
    ["one column of prices", "Price\n1,5\n12,75\n", ";"],
    ["nothing", "Name\nAda\n", ","],
  ])("is seen in the file: %s", (_name, text, delimiter) => {
    expect(readCsv(text).delimiter).toBe(delimiter);
  });

  it("is what the file's own sep= line says, which is no row", () => {
    expect(readCsv("sep=;\r\na,b;c\r\n")).toMatchObject({ delimiter: ";", text: "a,b;c\r\n" });
    expect(readCsv("\uFEFFSEP=\t\na\tb").text).toBe("a\tb");
    expect(readCsv("sep=wide\n1,2").text).toBe("sep=wide\n1,2");
  });
});

const shownAs = (input: string, numberFormat: string) => ({ input, numberFormat });

describe("numbers in a CSV file", () => {
  it("are read with decimal commas where the file clearly has them", () => {
    const csv = read("a;b;c\n1,5;1.234,56;x\n1.234;1,234;y\n");
    expect(
      ["1,5", "1.234,56", "1.234", "1,234", "-3,5", "12,5%", "1.234,50 €", "1 234,5"].map(csv.of),
    ).toEqual(["1.5", "1234.56", "1234", "1.234", "-3.5", "12.5%", "€1234.50", "1234.5"]);
    // Read by the engine as they are, or no numbers at all.
    expect(["12", "-7", "1.2.3", "a,b", "TRUE"].map(csv.of)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(csv.kept()).toBe(0);
  });

  it("stay text where the file does not say which mark is which, and are counted", () => {
    const silent = read("a;b\n1.234;x\n1,234;y\n");
    expect(["1.234", "1,234"].map(silent.of)).toEqual(["'1.234", "'1,234"]);
    expect(silent.kept()).toBe(2);
    const both = read("a;b\n1,5;x\n1.5;y\n");
    expect(["1,5", "1.5", "1.234", "-1.5%"].map(both.of)).toEqual([
      "'1,5",
      null,
      "'1.234",
      "-1.5%",
    ]);
    const quoted = read('a,b\n"1,5",x\n"1,234",y\n');
    expect(quoted.of("1,234")).toBe("'1,234");
  });

  it("keep the usual reading where commas part the fields or points are the decimals", () => {
    const usual = read('a,b\n"1,234",2.5\n');
    expect(["1,234", "2.5", "$1,234.50"].map(usual.of)).toEqual([null, null, null]);
    expect(read("a;b\n1.5;2\n").of("1,234")).toBeNull();
    expect(read('a,b\n"1,234",2\n').of("1,234")).toBeNull();
  });

  it("are judged column by column, so an odd one says nothing of the others", () => {
    const csv = read("price;weight;total\n1,5;2,5;1.234\n1.5;3,5;2.345\n");
    // The weights are written one way; the prices two, and so is the file for the totals.
    expect(csv.row("2,5", "4,5", "1.234")).toEqual(["'2,5", "4.5", "'1.234"]);
    expect(csv.kept()).toBe(2);
    // In a column of decimal commas a point is neither.
    expect(read("a;b\n1.234,50;1\n2,5;1\n").row("1.5")).toEqual(["'1.5"]);
  });

  it("are settled by one with both marks, where commas part the fields too", () => {
    const csv = read('a,b\n"1.234,56",x\n"2,5",y\n1.234,z\n');
    expect(["1.234,56", "2,5", "1.234"].map(csv.of)).toEqual(["1234.56", "2.5", "1234"]);
    // Such a one says itself how it is written.
    const both = read("a;b\n1.234,56;x\n1,234.56;y\n");
    expect(["1.234,56", "1,234.56", "1.234"].map(both.of)).toEqual(["1234.56", null, "'1.234"]);
  });

  it("are not the parts of an address, nor shown by one how they are written", () => {
    const csv = read("host;size\n192.168.100.101;1.234\n");
    expect(csv.row("192.168.100.101", "1.234")).toEqual(["'192.168.100.101", "'1.234"]);
    expect(csv.kept()).toBe(1);
    expect(csv.of("1.234.567.890")).toBe("'1.234.567.890");
    expect(read("a;b\n1,5;x\n").of("1.234.567.890")).toBe("1234567890");
  });

  it("have their sign and currency, whichever way they are written", () => {
    const comma = read("a;b\n1,5;x\n");
    expect(["-5,00 €", "£3,20", "-1.234,5", "-5,5%", "£1.234"].map(comma.of)).toEqual([
      shownAs("-5.00", '"€"#,##0.00'),
      shownAs("3.20", '"£"#,##0.00'),
      "-1234.5",
      "-5.5%",
      shownAs("1234", '"£"#,##0'),
    ]);
    const point = read("a;b\n1.5;x\n");
    expect(["-$5.00", "£3.20", "-1,234.5", "-5.5%", "5.00 €", "-5.5"].map(point.of)).toEqual([
      shownAs("-5.00", '"$"#,##0.00'),
      shownAs("3.20", '"£"#,##0.00'),
      "-1234.5",
      "-5.5%",
      "€5.00",
      null,
    ]);
  });

  it("may be two in one column with nothing else, and stay text", () => {
    const csv = read("Points\n10,20\n30,40\n");
    expect(["10,20", "30,40"].map(csv.of)).toEqual(["'10,20", "'30,40"]);
    expect(csv.kept()).toBe(2);
    expect(read("Price\n1.234,50\n10,20\n").of("10,20")).toBe("10.20");
  });

  it("are codes, kept as they are, when long or with a zero before them", () => {
    const csv = read("a;b\n1,5;2\n");
    expect(["1234567890123456", "123456789012345", "007", "00,50"].map(csv.of)).toEqual([
      "'1234567890123456",
      null,
      "'007",
      "'00,50",
    ]);
    expect(csv.kept()).toBe(0);
    // Decimals of any length are a number, as a program wrote it.
    expect(["0.30000000000000004", "0,30000000000000004"].map(csv.of)).toEqual([
      "'0.30000000000000004",
      "0.30000000000000004",
    ]);
    // Nor do they say how the numbers beside them are written.
    expect(read("a;b\n1,5;00.50\n").of("1,5")).toBe("1.5");
  });
});

describe("dates in a CSV file", () => {
  it("have the day first where one date shows it, or the numbers have decimal commas", () => {
    const shown = read("d\n02/03/2024\n25/03/2024\n");
    expect(["02/03/2024", "25/03/2024", "3-4-2024", "02/03/2024 12:30"].map(shown.of)).toEqual([
      "2024-03-02",
      "2024-03-25",
      "2024-04-03",
      "2024-03-02 12:30",
    ]);
    expect(read("a;b\n1,5;02/03/2024\n").of("02/03/2024")).toBe("2024-03-02");
    expect(read("d\n02.03.2024\n").of("02.03.2024")).toBe("2024-03-02");
  });

  it("have the month first where one date shows it", () => {
    const csv = read("d\n02/03/2024\n03/25/2024\n");
    expect(["02/03/2024", "03/25/2024", "02-03-2024"].map(csv.of)).toEqual([
      null,
      null,
      "2024-02-03",
    ]);
  });

  it("stay text where nothing shows it, counted, unless both ways are the same day", () => {
    const csv = read("d,e\n02/03/2024,x\n04/04/2024,y\n");
    expect(["02/03/2024", "04/04/2024", "2/3/24"].map(csv.of)).toEqual([
      "'02/03/2024",
      "2024-04-04",
      "'2/3/24",
    ]);
    expect(csv.kept()).toBe(2);
    const mixed = read("d\n25/03/2024\n03/25/2024\n");
    expect(["25/03/2024", "02/03/2024"].map(mixed.of)).toEqual(["2024-03-25", "'02/03/2024"]);
  });

  it("stay text with a year of two digits that may come first, unless their column shows it", () => {
    const csv = read("d;n\n24/12/25;1,5\n25/12/24;2,5\n");
    expect(["24/12/25", "04/04/24", "25/12/98", "3/12/25"].map(csv.of)).toEqual([
      "'24/12/25",
      "'04/04/24",
      "1998-12-25",
      "2025-12-03",
    ]);
    expect(csv.kept()).toBe(2);
    expect(read("d,e\n02/03/24,x\n03/25/24,y\n").of("02/03/24")).toBeNull();
    expect(read("d,e\n24/12/25,x\n25/12/2024,y\n").of("24/12/25")).toBe("2025-12-24");
  });

  it("are judged column by column", () => {
    const csv = read("sent,due,paid\n25/03/2024,03/25/2024,02/03/2024\n");
    expect(csv.row("02/03/2024", "02/03/2024", "02/03/2024")).toEqual([
      "2024-03-02",
      null,
      "'02/03/2024",
    ]);
  });

  it("are no dates when no month has the day", () => {
    const csv = read("d\n31/02/2024\n1-2\n1/2\n2024-01-02\n");
    expect(["31/02/2024", "1-2", "1/2", "2024-01-02"].map(csv.of)).toEqual([
      "'31/02/2024",
      null,
      null,
      null,
    ]);
  });
});

it("reads a large file and very long cells in good time", () => {
  const started = performance.now();
  const spaces = " ".repeat(8_000);
  const csv = readCsv(
    `a;b\n${`1,5;${spaces}x\n`.repeat(200)}${"1.234,5;02/03/2024\n".repeat(20_000)}`,
  );
  csv.inputOf(`1${",1".repeat(4_000)}`, 0);
  expect(performance.now() - started).toBeLessThan(2_000);
});
