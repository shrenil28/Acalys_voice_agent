import { describe, expect, it } from "vitest";
import { detectFormat, fileExtension, isPlausibleDeclaredMimeType, safeDisplayFilename } from "../../src/modules/files/file-content.js";
import { assertSafeStorageKey, buildStorageKey, storageKeyPrefix } from "../../src/modules/files/storage/object-storage.js";

describe("uploaded filename safety", () => {
  it("reduces a path to its final component", () => {
    expect(safeDisplayFilename("../../../etc/passwd")).toBe("passwd");
    expect(safeDisplayFilename("/var/log/syslog")).toBe("syslog");
    // Windows separators too: an uploaded name is a label, never a location.
    expect(safeDisplayFilename("C:\\Users\\alice\\report.docx")).toBe("report.docx");
    expect(safeDisplayFilename("nested/dir/notes.md")).toBe("notes.md");
  });

  it("rejects names that are only traversal segments or empty", () => {
    expect(safeDisplayFilename("..")).toBeNull();
    expect(safeDisplayFilename(".")).toBeNull();
    expect(safeDisplayFilename("   ")).toBeNull();
    expect(safeDisplayFilename("")).toBeNull();
    expect(safeDisplayFilename("../")).toBeNull();
    expect(safeDisplayFilename(null)).toBeNull();
    expect(safeDisplayFilename(42)).toBeNull();
  });

  it("strips control characters that would corrupt a log line", () => {
    expect(safeDisplayFilename("report\u0000.txt")).toBe("report.txt");
    expect(safeDisplayFilename("a\u001bb\u007fc.md")).toBe("abc.md");
    // A newline in a filename could forge a second log entry, so it is removed outright
    // rather than folded to a space -- there is no reading in which it was meant as one.
    expect(safeDisplayFilename("evil\nINFO: fake log line.txt")).toBe("evilINFO: fake log line.txt");
  });

  it("refuses a name longer than the column allows", () => {
    expect(safeDisplayFilename(`${"a".repeat(256)}.txt`)).toBeNull();
    expect(safeDisplayFilename(`${"a".repeat(240)}.txt`)).not.toBeNull();
  });
});

describe("format detection", () => {
  const pdf = Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1");

  it("decides on bytes, never on the declared type or the extension", () => {
    // A PDF named .txt is a PDF.
    expect(detectFormat(pdf, "notes.txt")).toMatchObject({ supported: true, format: "pdf" });
    // Prose named .pdf is text.
    expect(detectFormat(Buffer.from("just some prose"), "invoice.pdf")).toMatchObject({ supported: true, format: "text" });
  });

  it("names the container it refused, so the dashboard can explain it", () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(16)]);
    const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(16)]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(16)]);
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(16)]);

    // .docx is a ZIP; refusing it as "archive" is accurate and actionable.
    expect(detectFormat(zip, "report.docx")).toMatchObject({ supported: false, code: "unsupported_archive_format" });
    expect(detectFormat(ole, "old.doc")).toMatchObject({ supported: false, code: "unsupported_office_format" });
    expect(detectFormat(png, "chart.png")).toMatchObject({ supported: false, code: "unsupported_binary_format" });
    expect(detectFormat(elf, "payload")).toMatchObject({ supported: false, code: "unsupported_binary_format" });
    expect(detectFormat(Buffer.alloc(0), "empty.txt")).toMatchObject({ supported: false, code: "empty_file" });
  });

  it("treats a NUL byte as decisive evidence that content is not text", () => {
    const withNul = Buffer.concat([Buffer.from("looks like text "), Buffer.from([0x00]), Buffer.from(" but is not")]);
    expect(detectFormat(withNul, "data.txt")).toMatchObject({ supported: false, code: "unsupported_binary_format" });
  });

  it("keeps non-Latin prose as text rather than mistaking it for binary", () => {
    for (const sample of ["日本語のドキュメントです。返金は30日以内。", "Документ о возврате средств.", "مستند حول السياسة"]) {
      expect(detectFormat(Buffer.from(sample, "utf8"), "doc.txt")).toMatchObject({ supported: true, format: "text" });
    }
  });

  it("uses the extension only to pick between text dialects", () => {
    const text = Buffer.from("a,b,c\n1,2,3\n");
    expect(detectFormat(text, "data.csv")).toMatchObject({ format: "csv" });
    expect(detectFormat(text, "data.md")).toMatchObject({ format: "markdown" });
    expect(detectFormat(Buffer.from('{"a":1}'), "data.json")).toMatchObject({ format: "json" });
    // An unrecognized extension degrades to plain text rather than being refused.
    expect(detectFormat(text, "data.weird")).toMatchObject({ format: "text" });
    expect(detectFormat(text, "noextension")).toMatchObject({ format: "text" });
  });

  it("normalizes the extension it reads", () => {
    expect(fileExtension("REPORT.PDF")).toBe("pdf");
    expect(fileExtension("archive.tar.gz")).toBe("gz");
    expect(fileExtension("noextension")).toBe("");
  });

  it("accepts only syntactically valid declared media types", () => {
    expect(isPlausibleDeclaredMimeType("text/plain")).toBe(true);
    expect(isPlausibleDeclaredMimeType("application/vnd.api+json")).toBe(true);
    expect(isPlausibleDeclaredMimeType("text/plain; charset=utf-8")).toBe(false);
    expect(isPlausibleDeclaredMimeType("../../etc/passwd")).toBe(false);
    expect(isPlausibleDeclaredMimeType("text")).toBe(false);
  });
});

describe("storage keys", () => {
  it("derives a tenant-scoped, non-guessable key", () => {
    const key = buildStorageKey("org_01abc", "file_01xyz");
    expect(key.startsWith(storageKeyPrefix("org_01abc", "file_01xyz"))).toBe(true);
    // 128 bits of entropy: knowing a file id is not enough to address the object.
    expect(key).toMatch(/\/[0-9a-f]{32}$/);
    expect(buildStorageKey("org_01abc", "file_01xyz")).not.toBe(key);
  });

  it("refuses to build a key from anything that is not a safe identifier", () => {
    for (const bad of ["../org", "org/../..", "org 1", "", "org\u0000"]) {
      expect(() => buildStorageKey(bad, "file_01xyz")).toThrow();
      expect(() => buildStorageKey("org_01abc", bad)).toThrow();
    }
  });

  it("refuses to address storage with a key it did not derive", () => {
    for (const bad of [
      "org/org_1/files/file_1/../../../etc/passwd",
      "org/org_1/files/file_1/",
      "org/org_1/files/file_1/NOTHEX00000000000000000000000000",
      "/etc/passwd",
      // 31 hex characters: one short of the derived suffix.
      "org/org_1/files/file_1/0011223344556677889900aabbccdde",
    ]) {
      expect(() => assertSafeStorageKey(bad)).toThrow(/server-derived/);
    }
    // A genuinely derived key passes through unchanged.
    const derived = buildStorageKey("org_1", "file_1");
    expect(assertSafeStorageKey(derived)).toBe(derived);
  });
});
