import { Router } from 'express'
import { prisma } from '../../lib/prisma.js'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validate } from '../../middleware/validate.js'
import { asyncHandler } from '../../utils/http.js'
import { DAY_MS, startOfTodayWIB, sumLoad } from '../../lib/quota.js'
import { committedByDay, dailyQuota } from '../orders/schedule.js'

export const reportsRouter = Router()

// GET /api/reports/pipeline — order counts by current status (all orders).
reportsRouter.get(
  '/pipeline',
  asyncHandler(async (_req, res) => {
    const groups = await prisma.order.groupBy({ by: ['status'], _count: { _all: true } })
    const byStatus: Record<string, number> = {}
    for (const g of groups) byStatus[g.status] = g._count._all
    res.json({ data: byStatus })
  }),
)

// GET /api/reports/today — shift summary for the current day.
reportsRouter.get(
  '/today',
  asyncHandler(async (_req, res) => {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const today = { gte: start, lt: end }

    const [ordersToday, statusGroups, paymentsAgg, openBills, newCustomers, completedToday] =
      await Promise.all([
        prisma.order.count({ where: { createdAt: today } }),
        prisma.order.groupBy({
          by: ['status'],
          _count: { _all: true },
          where: { createdAt: today },
        }),
        prisma.payment.aggregate({
          _sum: { amount: true },
          _count: { _all: true },
          where: { paidAt: today, timing: 'NOW' }, // PICKUP = penanda bayar nanti, belum ada uangnya
        }),
        prisma.order.aggregate({
          _sum: { total: true },
          _count: { _all: true },
          where: { paymentStatus: 'BELUM_BAYAR', status: { not: 'BATAL' } },
        }),
        prisma.customer.count({ where: { createdAt: today } }),
        prisma.order.count({ where: { status: 'SELESAI', updatedAt: today } }),
      ])

    const byStatus = Object.fromEntries(statusGroups.map((g) => [g.status, g._count._all]))

    res.json({
      data: {
        date: start.toISOString(),
        ordersToday,
        completedToday,
        byStatus,
        revenueToday: paymentsAgg._sum.amount ?? 0,
        paymentsToday: paymentsAgg._count._all,
        openBills: { count: openBills._count._all, amount: openBills._sum.total ?? 0 },
        newCustomersToday: newCustomers,
      },
    })
  }),
)

const dayKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }) // "2026-12-04" (WIB)

// GET /api/reports/summary?from=&to= — ringkasan Owner: pemasukan, pengeluaran, untung, per hari/layanan/cara bayar.
reportsRouter.get(
  '/summary',
  requireAuth,
  requireRole('OWNER'),
  validate({ query: z.object({ from: z.string().datetime(), to: z.string().datetime() }) }),
  asyncHandler(async (req, res) => {
    const range = { gte: new Date(req.query.from as string), lt: new Date(req.query.to as string) }
    const orderWhere = { createdAt: range, status: { not: 'BATAL' as const } }

    const [payments, orders, items, expenses] = await Promise.all([
      prisma.payment.findMany({ where: { paidAt: range, timing: 'NOW' }, select: { amount: true, method: true, paidAt: true } }),
      prisma.order.findMany({
        where: orderWhere,
        select: { total: true, discount: true, promoDiscount: true, promoCode: true, createdAt: true, customer: { select: { id: true, name: true, phone: true } } },
      }),
      prisma.orderItem.groupBy({
        by: ['name'],
        where: { order: orderWhere },
        _sum: { lineTotal: true, qty: true },
        _count: { _all: true },
      }),
      prisma.expense.findMany({ where: { date: range }, select: { amount: true, category: true, date: true } }),
    ])

    const sum = <T>(list: T[], pick: (x: T) => number) => list.reduce((s, x) => s + pick(x), 0)
    const add = (map: Record<string, number>, key: string, value: number) => (map[key] = (map[key] ?? 0) + value)

    const byDay: Record<string, { income: number; expense: number; orders: number }> = {}
    const day = (k: string) => (byDay[k] ??= { income: 0, expense: 0, orders: 0 })
    for (const p of payments) day(dayKey(p.paidAt)).income += p.amount
    for (const e of expenses) day(dayKey(e.date)).expense += e.amount
    for (const o of orders) day(dayKey(o.createdAt)).orders += 1

    const byMethod: Record<string, number> = {}
    for (const p of payments) add(byMethod, p.method ?? 'LAINNYA', p.amount)
    const byCategory: Record<string, number> = {}
    for (const e of expenses) add(byCategory, e.category, e.amount)
    const byPromo: Record<string, number> = {}
    for (const o of orders) if (o.promoCode) add(byPromo, o.promoCode, o.promoDiscount)

    const customers = new Map<string, { name: string; phone: string; orders: number; total: number }>()
    for (const o of orders) {
      if (!o.customer) continue
      const c = customers.get(o.customer.id) ?? { name: o.customer.name, phone: o.customer.phone, orders: 0, total: 0 }
      c.orders += 1
      c.total += o.total
      customers.set(o.customer.id, c)
    }

    const income = sum(payments, (p) => p.amount)
    const expense = sum(expenses, (e) => e.amount)
    res.json({
      data: {
        income,
        expense,
        profit: income - expense,
        orders: orders.length,
        orderValue: sum(orders, (o) => o.total),
        discount: sum(orders, (o) => o.discount),
        promoDiscount: sum(orders, (o) => o.promoDiscount),
        byDay: Object.entries(byDay)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, v]) => ({ date, ...v })),
        byMethod,
        byCategory,
        byPromo,
        byService: items
          .map((i) => ({ name: i.name, revenue: i._sum.lineTotal ?? 0, qty: i._sum.qty ?? 0, orders: i._count._all }))
          .sort((a, b) => b.revenue - a.revenue),
        topCustomers: [...customers.values()].sort((a, b) => b.total - a.total).slice(0, 5),
      },
    })
  }),
)

// ── Kuota cucian harian (Reguler / Sameday) ─────────────────
// GET /api/reports/quota — kuota vs cucian yang dijadwalkan hari ini + 6 hari ke depan (nota tidak batal).
reportsRouter.get(
  '/quota',
  requireAuth,
  asyncHandler(async (_req, res) => {
    const start = startOfTodayWIB()
    const [quota, committed, waiting] = await Promise.all([
      dailyQuota(prisma),
      committedByDay(prisma, start, 7),
      // Antrian cuci dari hari-hari sebelumnya yang belum selesai dicuci.
      prisma.orderItem.findMany({
        where: {
          order: {
            status: { in: ['ANTRIAN', 'CUCI'] },
            needsWash: true,
            OR: [{ washDate: { lt: start } }, { washDate: null, createdAt: { lt: start } }],
          },
        },
        select: { qty: true, unit: true, order: { select: { package: true } } },
      }),
    ])
    const toLoad = (list: typeof waiting) => sumLoad(list.map((i) => ({ qty: i.qty, unit: i.unit.toLowerCase(), pkg: i.order.package?.toLowerCase() ?? null })))
    res.json({
      data: {
        quota,
        used: { reguler: committed.reguler[0], sameday: committed.sameday[0] },
        carryOver: toLoad(waiting),
        days: committed.reguler.map((reguler, i) => ({
          date: new Date(start.getTime() + i * DAY_MS).toISOString(),
          reguler,
          sameday: committed.sameday[i],
        })),
      },
    })
  }),
)

// PUT /api/reports/quota — Owner ubah kuota: { reguler: { kg, pcs }, sameday: { kg, pcs } }.
const loadSchema = z.object({ kg: z.number().int().min(0).max(100_000), pcs: z.number().int().min(0).max(100_000) })
reportsRouter.put(
  '/quota',
  requireAuth,
  requireRole('OWNER'),
  validate({ body: z.object({ reguler: loadSchema, sameday: loadSchema }) }),
  asyncHandler(async (req, res) => {
    const { reguler, sameday } = req.body as { reguler: { kg: number; pcs: number }; sameday: { kg: number; pcs: number } }
    const data = { regulerKg: reguler.kg, regulerPcs: reguler.pcs, samedayKg: sameday.kg, samedayPcs: sameday.pcs }
    await prisma.washQuota.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data })
    res.json({ data: { quota: await dailyQuota(prisma) } })
  }),
)
