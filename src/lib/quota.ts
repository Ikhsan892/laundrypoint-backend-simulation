export interface Load {
  kg: number
  pcs: number
}
export type Pkg = 'reguler' | 'sameday'
export const DAY_MS = 24 * 3600_000

/** Muat di hari itu? Nota yang lebih besar dari kuota sehari boleh mengambil hari yang masih kosong. */
export function fitsDay(load: Load, quota: Load, used: Load): boolean {
  const ok = (u: keyof Load) => load[u] === 0 || used[u] === 0 || quota[u] - used[u] >= load[u]
  return ok('kg') && ok('pcs')
}

/** Index hari pertama yang masih muat (0 = hari ini). */
export function pickDay(load: Load, quota: Load, usedByDay: Load[]): number {
  const i = usedByDay.findIndex((used) => fitsDay(load, quota, used))
  return i === -1 ? usedByDay.length : i
}

/**
 * Estimasi selesai. Hari ini: Sameday +4 jam, Reguler +2 hari (atau durasi layanan terlama).
 * Digeser ke hari lain: dihitung dari jam 12.00 WIB hari cucinya.
 * ponytail: jam buka dianggap 08.00 (+4 jam = 12.00); jadikan pengaturan kalau jam buka outlet beda.
 */
export function finishAt(pkg: Pkg, dayIndex: number, washDay: Date, now: Date, extraDays: number): Date {
  const base = dayIndex === 0 ? now : new Date(washDay.getTime() + 12 * 3600_000)
  if (pkg === 'sameday' && extraDays === 0) return dayIndex === 0 ? new Date(now.getTime() + 4 * 3600_000) : base
  return new Date(base.getTime() + Math.max(pkg === 'reguler' ? 2 : 0, extraDays) * DAY_MS)
}


/** Jumlahkan item nota per paket: unit kg → kg, selain itu (pcs/m/psg) → pcs. 3rd party (paket null) tidak dihitung. */
export function sumLoad(items: { qty: number; unit: string; pkg: string | null }[]): { reguler: Load; sameday: Load } {
  const out = { reguler: { kg: 0, pcs: 0 }, sameday: { kg: 0, pcs: 0 } }
  for (const it of items) {
    if (it.pkg !== 'reguler' && it.pkg !== 'sameday') continue
    if (it.unit === 'kg') out[it.pkg].kg += it.qty
    else out[it.pkg].pcs += it.qty
  }
  out.reguler.kg = Math.round(out.reguler.kg * 10) / 10
  out.sameday.kg = Math.round(out.sameday.kg * 10) / 10
  return out
}

/** 00.00 WIB hari ini (server prod bisa UTC). */
export function startOfTodayWIB(now = new Date()): Date {
  return new Date(`${now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })}T00:00:00+07:00`)
}
