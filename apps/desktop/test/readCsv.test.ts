import { describe, expect, it } from "vitest";
import { readCsv } from "../src/main/addedFiles/readCsv.ts";

/** What each value of a CSV file is read as; the engine's part is in `addedFiles.test.ts`. */
const read = (text: string) => {
  const csv = readCsv(text);
  return {
    delimiter: csv.delimiter,
    of: (value: string) => csv.inputOf(value),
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
    expect(["1,5", "1.5", "1.234"].map(both.of)).toEqual(["'1,5", null, "'1.234"]);
    const quoted = read('a,b\n"1,5",x\n"1,234",y\n');
    expect(quoted.of("1,234")).toBe("'1,234");
  });

  it("keep the usual reading where commas part the fields or points are the decimals", () => {
    const usual = read('a,b\n"1,234",2.5\n');
    expect(["1,234", "2.5", "$1,234.50"].map(usual.of)).toEqual([null, null, null]);
    expect(read("a;b\n1.5;2\n").of("1,234")).toBeNull();
    expect(read('a,b\n"1,234",2\n').of("1,234")).toBeNull();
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
  csv.inputOf(`1${",1".repeat(4_000)}`);
  expect(performance.now() - started).toBeLessThan(2_000);
});
