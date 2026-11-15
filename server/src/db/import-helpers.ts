/*
 * Reading a previous software's exports: CSV, or the web-page table YoActiv saves with an .xls name, and the
 * Indian date, phone, rupee and payment-mode formats in them. Shared by the member and YoActiv imports.
 */
import fs from 'node:fs';
import type { Method } from './member-records.js';

export function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows; // blank rows kept, so row numbers in the report match the spreadsheet's
}

export const MON: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
/** "Sept" is a month on its own; any other four letters ("Dece" of December) read as their first three. */
const month = (word: string) => MON[word.toLowerCase()] ?? MON[word.slice(0, 3).toLowerCase()];
export function iso(y: number, m: number, d: number) {
  if (y < 100) y += y > 50 ? 1900 : 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
    ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}
/** Indian exports write the day first: 05/03/2026 is 5 March. */
export function parseDate(raw: string) {
  const s = raw.trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) return iso(+m[3], +m[2], +m[1]) ?? iso(+m[3], +m[1], +m[2]);
  if ((m = s.match(/^(\d{1,2})[-\s/]?([A-Za-z]{3,4})[A-Za-z]*[-\s/,]*(\d{2,4})/))) return month(m[2]) ? iso(+m[3], month(m[2])!, +m[1]) : null;
  if ((m = s.match(/^([A-Za-z]{3,4})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})/))) return month(m[1]) ? iso(+m[3], month(m[1])!, +m[2]) : null;
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86_400_000).toISOString().slice(0, 10); // an Excel day number
  return null;
}
/** Reads the export: CSV, or the web-page table YoActiv saves with an .xls name. */
export function readTable(file: string): string[][] {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!/^\s*</.test(text) && !/<table/i.test(text.slice(0, 2000))) return parseCsv(text);
  const decode = (h: string) => h.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return [...text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => decode(c[1])));
}

/** YoActiv marks a second profile on the same phone or email with "~1", "~2"…: the value without it. */
export const unsuffix = (v: string) => v.replace(/~\d+\s*$/, '').trim();

export function parsePhone(raw: string) {
  const d = raw.replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return `+91${d}`;
  if (d.length === 11 && /^0[6-9]/.test(d)) return `+91${d.slice(1)}`;
  if (d.length === 12 && /^91[6-9]/.test(d)) return `+${d}`;
  return null;
}
export function parseRupees(raw: string) {
  const t = raw.replace(/[₹,\s]|rs\.?|inr|\/-/gi, '');
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : null;
}
export const METHOD = (s: string): Method => {
  const t = s.toLowerCase();
  return /upi|gpay|google ?pay|phone ?pe|phone ?pay|paytm|bhim/.test(t) ? 'upi' : /card|pos|swipe/.test(t) ? 'card' : /cash/.test(t) ? 'cash'
    : /bank|neft|imps|rtgs|transfer|cheque|check/.test(t) ? 'bank_transfer' : 'other';
};
export const GENDER = (s: string) => { const t = s.trim().toLowerCase(); return t.startsWith('m') ? 'male' : t.startsWith('f') ? 'female' : t ? 'other' : null; };
export const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
