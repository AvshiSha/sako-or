/**
 * CSV primitives shared by the product-catalogue feed exports (Meta, TikTok).
 *
 * Lifted out of `app/api/export/meta-catalog/route.ts` unchanged so a second
 * feed cannot drift on escaping or encoding — the two files disagreeing about
 * how a Hebrew title or a comma-bearing field is written would be invisible
 * until an ad platform rejected one of the two.
 */

/**
 * One CSV field, quoted only when it has to be.
 *
 * `null`/`undefined` become empty, which is how every optional feed column is
 * omitted — an empty field and an absent one mean the same thing to both Meta
 * and TikTok.
 */
export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return ''
  const s = String(value)
  if (/[",\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"'
  }
  return s
}

export function buildCsvRow(values: readonly (string | number | null | undefined)[]): string {
  return values.map(csvEscape).join(',')
}

/**
 * Prepended to every feed we serve so Excel reads Hebrew correctly. Both
 * platforms' parsers skip it; Excel without it renders mojibake, which is how
 * the merchant notices first.
 */
export const UTF8_BOM = '﻿'

/** Header row + data rows + BOM, ready to serve as `text/csv`. */
export function buildCsvDocument(
  headers: readonly string[],
  rows: ReadonlyArray<readonly (string | number | null | undefined)[]>
): string {
  const lines = [buildCsvRow(headers), ...rows.map(buildCsvRow)]
  return UTF8_BOM + lines.join('\n')
}
