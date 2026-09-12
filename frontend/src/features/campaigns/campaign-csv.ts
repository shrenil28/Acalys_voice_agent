/**
 * CSV parsing for the Contacts step's PREVIEW.
 *
 * This parse is a convenience, and it is not authoritative. The same rules are implemented on
 * the server, the file's contents are sent there, and the server's answer is what becomes
 * contacts. Trusting a browser parse would mean the audience that gets phoned was decided by
 * code an attacker controls.
 *
 * It exists because an operator uploading ten thousand rows deserves to see what they are about
 * to launch, and to be told which row is broken before they press Launch rather than after.
 *
 * The rules mirror the server's deliberately:
 *
 *     number      required, exact lowercase header
 *     name        optional, exact lowercase header
 *     everything else, when the cell is non-empty, becomes a dynamic variable
 *
 * Headers are preserved exactly. `Appointment Date` is a legitimate variable name, and tidying
 * it into `appointment_date` would make `{{Appointment Date}}` stop resolving with no error.
 */

export const MAX_CAMPAIGN_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_CAMPAIGN_CONTACTS = 10_000;
export const MAX_CSV_NAME_LENGTH = 40;
export const MIN_CSV_NUMBER_LENGTH = 3;
export const MAX_CSV_NUMBER_LENGTH = 40;

export type ParsedContactRow = {
  rowNumber: number;
  number: string;
  name?: string;
  variableValues: Record<string, string>;
};

export type ParsedCsvError = { rowNumber?: number; message: string };

export type ParsedCsv = {
  headers: string[];
  /** Extra columns, in file order. Hidden from the preview table but carried into the campaign. */
  variableHeaders: string[];
  rows: ParsedContactRow[];
  errors: ParsedCsvError[];
};

function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

/** RFC 4180 with the tolerances real spreadsheet exports need. */
function parseRows(source: string): { rows: string[][]; unterminatedQuote: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let sawAnyChar = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1; continue; }
        inQuotes = false;
        continue;
      }
      field += char;
      continue;
    }
    if (char === '"') { inQuotes = true; sawAnyChar = true; continue; }
    if (char === ",") { row.push(field); field = ""; sawAnyChar = true; continue; }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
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
  if (field.length > 0 || row.length > 0 || sawAnyChar) { row.push(field); rows.push(row); }
  return { rows, unterminatedQuote: inQuotes };
}

/**
 * Remove the formatting people type into spreadsheets.
 *
 * `(415) 555-0100` is the same number as `+14155550100` to everybody except a strict
 * validator. The unicode ranges are the dashes Word and Excel autocorrect a typed hyphen into,
 * plus the non-breaking space a copied web page carries.
 */
export function normalizeNumber(raw: string): string {
  return raw.trim().replace(/[()\s\-.'‐-― ]/g, "");
}

export function parseContactsCsv(text: string): ParsedCsv {
  const errors: ParsedCsvError[] = [];
  const source = stripBom(text);
  if (source.trim() === "") return { headers: [], variableHeaders: [], rows: [], errors: [{ message: "The file is empty." }] };

  const { rows: raw, unterminatedQuote } = parseRows(source);
  if (unterminatedQuote) {
    return {
      headers: [], variableHeaders: [], rows: [],
      errors: [{ message: 'A quoted field is never closed. Check for an unmatched " character.' }],
    };
  }

  const headerCells = raw[0];
  if (!headerCells) return { headers: [], variableHeaders: [], rows: [], errors: [{ message: "The file has no header row." }] };
  const headers = headerCells.map((cell) => cell.trim());

  const seen = new Set<string>();
  for (const header of headers) {
    if (header === "") continue;
    if (seen.has(header)) {
      errors.push({ message: `The header "${header}" appears more than once. Column names must be unique.` });
    }
    seen.add(header);
  }

  const numberIndex = headers.indexOf("number");
  const nameIndex = headers.indexOf("name");
  if (numberIndex === -1) {
    errors.push({ message: 'The file needs a "number" column. Header names are case-sensitive and lowercase.' });
    return { headers, variableHeaders: [], rows: [], errors };
  }
  if (errors.length > 0) return { headers, variableHeaders: [], rows: [], errors };

  const variableHeaders = headers.filter((header, index) =>
    header !== "" && index !== numberIndex && index !== nameIndex);

  const rows: ParsedContactRow[] = [];
  let rowNumber = 0;

  for (const cells of raw.slice(1)) {
    if (cells.every((cell) => cell.trim() === "")) continue;
    rowNumber += 1;
    if (rowNumber > MAX_CAMPAIGN_CONTACTS) {
      errors.push({ message: `The file has more than ${MAX_CAMPAIGN_CONTACTS.toLocaleString()} rows. A campaign may contain at most that many contacts.` });
      break;
    }

    const number = normalizeNumber(cells[numberIndex] ?? "");
    if (number === "") {
      errors.push({ rowNumber, message: `Row ${rowNumber} has no phone number.` });
      continue;
    }
    if (number.length < MIN_CSV_NUMBER_LENGTH || number.length > MAX_CSV_NUMBER_LENGTH) {
      errors.push({ rowNumber, message: `Row ${rowNumber}: a phone number must be ${MIN_CSV_NUMBER_LENGTH}-${MAX_CSV_NUMBER_LENGTH} characters.` });
      continue;
    }

    let name: string | undefined;
    if (nameIndex !== -1) {
      const raw = (cells[nameIndex] ?? "").trim();
      if (raw.length > MAX_CSV_NAME_LENGTH) {
        errors.push({ rowNumber, message: `Row ${rowNumber}: a name may be at most ${MAX_CSV_NAME_LENGTH} characters.` });
        continue;
      }
      if (raw !== "") name = raw;
    }

    const variableValues: Record<string, string> = {};
    for (let column = 0; column < headers.length; column += 1) {
      if (column === numberIndex || column === nameIndex) continue;
      const header = headers[column]!;
      if (header === "") continue;
      const value = (cells[column] ?? "").trim();
      // An empty cell omits the key rather than setting it to "". A missing key falls back to a
      // campaign-level default; an empty string overwrites one.
      if (value !== "") variableValues[header] = value;
    }

    rows.push({ rowNumber, number, ...(name ? { name } : {}), variableValues });
  }

  return { headers, variableHeaders, rows, errors };
}

/** The file offered by "Download template". Shows an extra column so variables are discoverable. */
export const CSV_TEMPLATE = [
  "number,name,appointment_date",
  "+14155550100,Ada Lovelace,2026-10-01",
  "+14155550101,Grace Hopper,2026-10-02",
].join("\r\n") + "\r\n";
