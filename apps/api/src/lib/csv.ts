// Spec §8.4: "Every report renders on screen and exports to CSV." First
// CSV feature in this codebase — deliberately minimal (RFC 4198-ish, no
// dependency): a field is quoted whenever it contains a comma, quote, or
// newline, with embedded quotes doubled. Good enough for the flat,
// single-level report rows this module produces; not a general-purpose
// CSV library.
function csvField(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Typed text starting like a formula would be run by Excel when a manager
  // opens the file. A phone number such as +63 917 is left as it is.
  if (typeof value === 'string' && (/^[=@]/.test(str) || (/^[+-]/.test(str) && !/^[+-][\d\s().-]*$/.test(str)))) str = `'${str}`;
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// Excel reads a CSV as UTF-8 only when it starts with this mark. Without it,
// "Peña" and "₱" come out as garbage.
const EXCEL_UTF8 = '\uFEFF';

export function toCsv(columns: { key: string; label: string }[], rows: Record<string, unknown>[]): string {
  const header = columns.map((c) => csvField(c.label)).join(',');
  const lines = rows.map((row) => columns.map((c) => csvField(row[c.key])).join(','));
  return EXCEL_UTF8 + [header, ...lines].join('\r\n') + '\r\n';
}
