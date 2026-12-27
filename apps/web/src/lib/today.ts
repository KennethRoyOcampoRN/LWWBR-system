// "YYYY-MM-DD" for today in Asia/Manila, as a default for the date
// picker — 'en-CA' formats a plain date as ISO order, no locale parsing
// needed to build the string back up.
export function todayInManila(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}
