// Jadwal cuci per nota menurut kuota harian (lihat lib/quota.ts).
import type { Prisma, PrismaClient } from '@prisma/client'
import { DAY_MS, finishAt, pickDay, startOfTodayWIB, sumLoad, type Load, type Pkg } from '../../lib/quota.js'

type Db = PrismaClient | Prisma.TransactionClient
export const HORIZON_DAYS = 30

/** Kuota per hari per paket (default kalau Owner belum pernah mengatur). */
export async function dailyQuota(db: Db): Promise<{ reguler: Load; sameday: Load }> {
  const q = (await db.washQuota.findUnique({ where: { id: 1 } })) ?? { regulerKg: 350, regulerPcs: 28, samedayKg: 150, samedayPcs: 12 }
  return { reguler: { kg: q.regulerKg, pcs: q.regulerPcs }, sameday: { kg: q.samedayKg, pcs: q.samedayPcs } }
}

/** Beban yang sudah terjadwal per hari (index 0 = hari ini WIB). Nota lama tanpa washDate dihitung di hari dibuat. */
export async function committedByDay(db: Db, start = startOfTodayWIB(), days = HORIZON_DAYS) {
  const end = new Date(start.getTime() + days * DAY_MS)
  const rows = await db.orderItem.findMany({
    where: {
      order: {
        package: { not: null },
        status: { not: 'BATAL' },
        OR: [{ washDate: { gte: start, lt: end } }, { washDate: null, createdAt: { gte: start, lt: new Date(start.getTime() + DAY_MS) } }],
      },
    },
    select: { qty: true, unit: true, order: { select: { package: true, washDate: true } } },
  })
  const out = { reguler: [] as Load[], sameday: [] as Load[] }
  for (let i = 0; i < days; i++) {
    out.reguler.push({ kg: 0, pcs: 0 })
    out.sameday.push({ kg: 0, pcs: 0 })
  }
  for (const r of rows) {
    const day = r.order.washDate ? Math.round((r.order.washDate.getTime() - start.getTime()) / DAY_MS) : 0
    const load = sumLoad([{ qty: r.qty, unit: r.unit.toLowerCase(), pkg: r.order.package!.toLowerCase() }])
    for (const pkg of ['reguler', 'sameday'] as const) {
      out[pkg][day]!.kg = Math.round((out[pkg][day]!.kg + load[pkg].kg) * 10) / 10
      out[pkg][day]!.pcs += load[pkg].pcs
    }
  }
  return out
}

const label = (d: Date, withTime: boolean) =>
  d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Jakarta' }) +
  (withTime ? ` · ${d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })}` : '')

/** Hari cuci & estimasi selesai untuk satu nota. Hari ini penuh → geser ke hari pertama yang masih muat. */
export async function scheduleNota(db: Db, pkg: Pkg, items: { qty: number; unit: string; duration?: string | null }[], now = new Date()) {
  const start = startOfTodayWIB(now)
  const [quota, committed] = await Promise.all([dailyQuota(db), committedByDay(db, start)])
  const load = sumLoad(items.map((i) => ({ qty: i.qty, unit: i.unit.toLowerCase(), pkg })))[pkg]
  const day = pickDay(load, quota[pkg], committed[pkg])
  const washDate = new Date(start.getTime() + day * DAY_MS)
  const extraDays = Math.max(0, ...items.map((i) => parseInt(i.duration ?? '') || 0))
  const estimatedAt = finishAt(pkg, day, washDate, now, extraDays)
  return { washDate, estimatedAt, estimasi: label(estimatedAt, pkg === 'sameday'), delayDays: day, washLabel: label(washDate, false) }
}
