/**
 * Campaign audience authoring from CSV.
 *
 * ## Why this parser exists rather than a dependency
 *
 * The requirement is not "parse CSV". It is "turn an operator's spreadsheet into an ordered
 * audience, and when a row cannot become a contact, say which row and why in a sentence they
 * can act on". A general parser gives back cells; the errors are the hard part, and they have
 * to survive being shown next to row 4,312 of a 10,000-row upload.
 *
 * It is also a security boundary. This input decides who gets phoned, and every value in it
 * eventually reaches a variable bag, a webhook body and a dialer. Parsing it with something
 * whose failure modes we have not read would be an odd place to save an afternoon.
 *
 * ## The browser parses too, and its answer does not count
 *
 * The dashboard parses the same file to draw a preview. That parse is a convenience and is
 * never trusted: the file is uploaded and re-parsed here, and THIS result is what becomes
 * contacts. A preview that disagrees with the server is a preview bug, not a contact.
 *
 * ## Column semantics
 *
 *     number      required, exact lowercase header
 *     name        optional, exact lowercase header
 *     everything else, when the cell is non-empty, becomes a dynamic variable
 *
 * Headers are preserved EXACTLY -- case, spaces, punctuation and all. They are not
 * lowercased, trimmed into snake_case or otherwise tidied, because the header is the variable
 * name the operator wrote in their prompt. Silently renaming `Appointment Date` to
 * `appointment_date` would make `{{Appointment Date}}` stop resolving with no error anywhere.
 *
 * An empty cell OMITS the key rather than setting it to "". Those are different: a missing
 * key can fall back to a campaign-level default, and an empty string overwrites one.
 */

import {
  MAX_CAMPAIGN_CONTACTS,
  MAX_CONTACT_VARIABLE_CHARS,
} from "./campaign.schemas.js";

/** The dashboard upload ceiling, in bytes. */
export const MAX_CAMPAIGN_CSV_BYTES = 5 * 1024 * 1024;

/** A name longer than this is a pasted sentence, not a name. */
export const MAX_CSV_NAME_LENGTH = 40;

/** After normalization. Three characters is the shortest thing that could be an extension. */
export const MIN_CSV_NUMBER_LENGTH = 3;
export const MAX_CSV_NUMBER_LENGTH = 40;

/** One cell. Generous enough for a long note, small enough that 10,000 of them stay bounded. */
export const MAX_CSV_FIELD_LENGTH = 8 * 1024;

/** Guards against a pathological single-row file with thousands of columns. */
export const MAX_CSV_COLUMNS = 200;

export const CSV_NUMBER_HEADER = "number";
export const CSV_NAME_HEADER = "name";

export type CampaignCsvRow = {
  /** 1-based, and it counts DATA rows, not file lines. A quoted newline does not advance it,
   * which is what makes the number match what the operator sees in their spreadsheet. */
  rowNumber: number;
  number: string;
  name?: string;
  /** Non-empty extra columns, keyed by their exact header text. */
  variableValues: Record<string, string>;
};

export type CampaignCsvError = {
  /** Absent for problems with the file as a whole rather than one row. */
  rowNumber?: number;
  column?: string;
  code: CampaignCsvErrorCode;
  message: string;
};

export type CampaignCsvErrorCode =
  | "csv.empty"
  | "csv.too_large"
  | "csv.too_many_rows"
  | "csv.too_many_columns"
  | "csv.missing_number_header"
  | "csv.duplicate_header"
  | "csv.blank_header"
  | "csv.unterminated_quote"
  | "csv.field_too_long"
  | "csv.row_too_wide"
  | "csv.number_empty"
  | "csv.number_length"
  | "csv.name_too_long"
  | "csv.variables_too_large";

export type CampaignCsvResult = {
  /** Exactly as they appeared, in file order. */
  headers: string[];
  rows: CampaignCsvRow[];
  errors: CampaignCsvError[];
};

/**
 * Strip the byte-order mark Excel writes on every "CSV UTF-8" save.
 *
 * Left in place it becomes part of the first header, so `number` arrives with an invisible
 * U+FEFF in front of it, the required-header check fails, and the operator is told their file
 * has no `number` column while looking straight at one.
 */
function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

/**
 * RFC 4180 with the tolerances real files need.
 *
 * Handles quoted separators, quoted newlines, doubled escaped quotes, CRLF and bare LF, and a
 * trailing newline. Returns rows of raw cells; every rule about what a cell MEANS lives above
 * this function, so the shape of the file and the shape of the audience stay separable.
 *
 * An unterminated quote is reported rather than guessed at. The alternative -- treating the
 * rest of the file as one field -- turns a typo on line 3 into a silent loss of 9,997
 * contacts.
 */
export function parseDelimitedRows(source: string): { rows: string[][]; unterminatedQuote: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let sawAnyChar = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;

    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
          continue;
        }
        inQuotes = false;
        continue;
      }
      field += char;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      sawAnyChar = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      sawAnyChar = true;
      continue;
    }
    if (char === "\r") {
      // Lone CR (classic Mac) is treated as a terminator too; the LF that usually follows is
      // consumed with it.
      if (source[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      sawAnyChar = false;
      continue;
    }
    if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      sawAnyChar = false;
      continue;
    }
    field += char;
    sawAnyChar = true;
  }

  // A trailing newline leaves an empty pending row, which is not a row. Anything else is.
  if (field.length > 0 || row.length > 0 || sawAnyChar) {
    row.push(field);
    rows.push(row);
  }

  return { rows, unterminatedQuote: inQuotes };
}

/** A row of nothing but empty cells is spreadsheet padding, not a contact. */
function isBlankRow(cells: string[]): boolean {
  return cells.every((cell) => cell.trim() === "");
}

/**
 * Remove the formatting people type into spreadsheets.
 *
 * `(415) 555-0100` and `+1 415-555-0100` are the same number to everybody except a strict
 * validator, and rejecting them would make the product feel broken for the most ordinary
 * possible input.
 *
 * Applied ONLY when E.164 checking is on. With it deliberately disabled the destination may
 * be a SIP user or an alphanumeric extension, where a dash or a dot can be significant, and
 * stripping characters would quietly dial somewhere else.
 */
export function normalizeCsvNumber(raw: string, e164CheckEnabled: boolean): string {
  const trimmed = raw.trim();
  if (!e164CheckEnabled) return trimmed;
  // The unicode ranges are escaped rather than pasted: U+2010-U+2015 are the dashes Word and
  // Excel autocorrect a typed hyphen into, and U+00A0 is the non-breaking space a copied web
  // page carries. All of them are invisible in a diff as literals, and all of them make an
  // otherwise valid number fail E.164 validation.
  return trimmed.replace(/[()\s\-.'\u2010-\u2015\u00a0]/g, "");
}

export type ParseCampaignCsvOptions = {
  /**
   * Whether destinations in this file are held to E.164. Off means the file may carry SIP or
   * alphanumeric destinations, which also turns off number normalization.
   */
  numberE164CheckEnabled?: boolean;
  maxRows?: number;
  maxBytes?: number;
};

export function parseCampaignCsv(
  input: string | Buffer,
  options: ParseCampaignCsvOptions = {},
): CampaignCsvResult {
  const maxRows = options.maxRows ?? MAX_CAMPAIGN_CONTACTS;
  const maxBytes = options.maxBytes ?? MAX_CAMPAIGN_CSV_BYTES;
  const e164 = options.numberE164CheckEnabled ?? true;
  const errors: CampaignCsvError[] = [];

  const byteLength = Buffer.isBuffer(input) ? input.byteLength : Buffer.byteLength(input, "utf8");
  if (byteLength > maxBytes) {
    return {
      headers: [],
      rows: [],
      errors: [{
        code: "csv.too_large",
        message: `The file is ${formatBytes(byteLength)}. The limit is ${formatBytes(maxBytes)}.`,
      }],
    };
  }

  const text = stripBom(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  if (text.trim() === "") {
    return { headers: [], rows: [], errors: [{ code: "csv.empty", message: "The file is empty." }] };
  }

  const { rows: rawRows, unterminatedQuote } = parseDelimitedRows(text);
  if (unterminatedQuote) {
    return {
      headers: [],
      rows: [],
      errors: [{
        code: "csv.unterminated_quote",
        message: "A quoted field is never closed. Check for an unmatched \" character.",
      }],
    };
  }

  const headerCells = rawRows[0];
  if (!headerCells || isBlankRow(headerCells)) {
    return { headers: [], rows: [], errors: [{ code: "csv.empty", message: "The file has no header row." }] };
  }

  /* --- headers ----------------------------------------------------- */

  // Trimmed of surrounding whitespace only. Interior spaces and punctuation are preserved:
  // `Appointment Date` is a legitimate variable name and renaming it would break the prompt
  // that refers to it.
  const headers = headerCells.map((cell) => cell.trim());

  if (headers.length > MAX_CSV_COLUMNS) {
    return {
      headers,
      rows: [],
      errors: [{
        code: "csv.too_many_columns",
        message: `The file has ${headers.length} columns. The limit is ${MAX_CSV_COLUMNS}.`,
      }],
    };
  }

  const seenHeaders = new Map<string, number>();
  let fatalHeaderProblem = false;
  headers.forEach((header, index) => {
    if (header === "") {
      // Trailing empty columns are what a spreadsheet leaves behind, and they are harmless
      // only while nothing under them has data. That is checked per row below.
      if (index < headers.length - 1 || headers.some((other, otherIndex) => otherIndex > index && other !== "")) {
        errors.push({
          code: "csv.blank_header",
          column: `column ${index + 1}`,
          message: `Column ${index + 1} has no header. Every column with data needs a name.`,
        });
        fatalHeaderProblem = true;
      }
      return;
    }
    const previous = seenHeaders.get(header);
    if (previous !== undefined) {
      // Last-one-wins would make the value depend on column order nobody looks at, and
      // first-one-wins would silently drop a column the operator filled in.
      errors.push({
        code: "csv.duplicate_header",
        column: header,
        message: `The header "${header}" appears in columns ${previous + 1} and ${index + 1}. Column names must be unique.`,
      });
      fatalHeaderProblem = true;
      return;
    }
    seenHeaders.set(header, index);
  });

  const numberIndex = headers.indexOf(CSV_NUMBER_HEADER);
  if (numberIndex === -1) {
    errors.push({
      code: "csv.missing_number_header",
      message: `The file needs a "${CSV_NUMBER_HEADER}" column. Header names are case-sensitive and lowercase.`,
    });
    fatalHeaderProblem = true;
  }
  const nameIndex = headers.indexOf(CSV_NAME_HEADER);

  // Without trustworthy headers, per-row errors would be noise pointing at the wrong columns.
  if (fatalHeaderProblem) return { headers, rows: [], errors };

  /* --- rows -------------------------------------------------------- */

  const dataRows = rawRows.slice(1);
  const rows: CampaignCsvRow[] = [];
  let rowNumber = 0;

  for (const cells of dataRows) {
    if (isBlankRow(cells)) continue;
    rowNumber += 1;

    // Counted BEFORE parsing, and it stops rather than collecting ten thousand more errors
    // about a file that is already refused.
    if (rowNumber > maxRows) {
      errors.push({
        code: "csv.too_many_rows",
        message: `The file has more than ${maxRows} rows. A campaign may contain at most ${maxRows} contacts.`,
      });
      break;
    }

    if (cells.length > headers.length) {
      errors.push({
        rowNumber,
        code: "csv.row_too_wide",
        message: `Row ${rowNumber} has ${cells.length} values but the file has ${headers.length} columns.`,
      });
      continue;
    }

    const oversized = cells.findIndex((cell) => cell.length > MAX_CSV_FIELD_LENGTH);
    if (oversized !== -1) {
      errors.push({
        rowNumber,
        column: headers[oversized] ?? `column ${oversized + 1}`,
        code: "csv.field_too_long",
        message: `Row ${rowNumber} has a value longer than ${MAX_CSV_FIELD_LENGTH} characters.`,
      });
      continue;
    }

    const rawNumber = cells[numberIndex] ?? "";
    const number = normalizeCsvNumber(rawNumber, e164);
    if (number === "") {
      errors.push({
        rowNumber,
        column: CSV_NUMBER_HEADER,
        code: "csv.number_empty",
        message: `Row ${rowNumber} has no phone number.`,
      });
      continue;
    }
    if (number.length < MIN_CSV_NUMBER_LENGTH || number.length > MAX_CSV_NUMBER_LENGTH) {
      errors.push({
        rowNumber,
        column: CSV_NUMBER_HEADER,
        code: "csv.number_length",
        message: `Row ${rowNumber}: a phone number must be ${MIN_CSV_NUMBER_LENGTH}-${MAX_CSV_NUMBER_LENGTH} characters after formatting is removed.`,
      });
      continue;
    }

    let name: string | undefined;
    if (nameIndex !== -1) {
      const rawName = (cells[nameIndex] ?? "").trim();
      if (rawName.length > MAX_CSV_NAME_LENGTH) {
        errors.push({
          rowNumber,
          column: CSV_NAME_HEADER,
          code: "csv.name_too_long",
          message: `Row ${rowNumber}: a name may be at most ${MAX_CSV_NAME_LENGTH} characters.`,
        });
        continue;
      }
      if (rawName !== "") name = rawName;
    }

    const variableValues: Record<string, string> = {};
    for (let column = 0; column < headers.length; column += 1) {
      if (column === numberIndex || column === nameIndex) continue;
      const header = headers[column]!;
      if (header === "") continue;
      const value = (cells[column] ?? "").trim();
      // An empty cell omits the key. Setting it to "" would overwrite a campaign-level
      // default with nothing, which is a different and usually unwanted instruction.
      if (value === "") continue;
      variableValues[header] = value;
    }

    const serializedLength = JSON.stringify(variableValues).length;
    if (serializedLength > MAX_CONTACT_VARIABLE_CHARS) {
      errors.push({
        rowNumber,
        code: "csv.variables_too_large",
        message: `Row ${rowNumber} carries ${serializedLength} characters of variable data. The limit is ${MAX_CONTACT_VARIABLE_CHARS} per contact.`,
      });
      continue;
    }

    // Duplicate destinations are NOT removed. A row is an identity in an ordered audience,
    // and the same person can legitimately be owed two calls -- a reminder and a survey, say.
    // Silently collapsing them would drop work the operator asked for, and would do it
    // invisibly.
    rows.push({ rowNumber, number, ...(name !== undefined ? { name } : {}), variableValues });
  }

  return { headers, rows, errors };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The template offered by the dashboard's "Download template" action.
 *
 * Shows one extra column so the dynamic-variable behaviour is discoverable from the file
 * itself rather than only from the documentation.
 */
export function campaignCsvTemplate(): string {
  return [
    "number,name,appointment_date",
    "+14155550100,Ada Lovelace,2026-10-01",
    "+14155550101,Grace Hopper,2026-10-02",
  ].join("\r\n") + "\r\n";
}

/**
 * Make a cell safe to write into a file a spreadsheet will open.
 *
 * A cell beginning `=`, `+`, `-`, `@`, tab or CR is executed as a formula by Excel, Sheets and
 * LibreOffice, and `=HYPERLINK(...)` in a contact name is a working exfiltration primitive
 * against whoever opens the export. Prefixing with an apostrophe makes it text.
 *
 * Nothing exports contacts yet. This lives here so that when something does, the safe writer
 * is already the obvious one to reach for rather than something to remember to add.
 */
export function csvSafeCell(value: string): string {
  const dangerous = /^[=+\-@\t\r]/.test(value);
  const escaped = value.replace(/"/g, '""');
  const body = dangerous ? `'${escaped}` : escaped;
  return /[",\r\n]/.test(value) || dangerous ? `"${body}"` : body;
}
