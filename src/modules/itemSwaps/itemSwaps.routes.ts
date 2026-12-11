import { Router } from 'express'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import { restoreShortage, type Change, type Load } from '../../lib/returns.js'
import { prisma } from '../../lib/prisma.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/auth.js'
import { actorName } from '../../utils/actor.js'

export const itemSwapsRouter = Router()

// GET /api/item-swaps?orderId= — barang yang dipindah ke nota ini.
itemSwapsRouter.get(
  '/',
  validate({ query: z.object({ orderId: z.string().min(1) }) }),
  asyncHandler(async (req, res) => {
    const swaps = await prisma.itemSwap.findMany({
      where: { toOrderId: req.query.orderId as string },
      include: { fromOrder: { select: { noNota: true, customer: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
    })
    res.json({
      data: swaps.map(({ fromOrder, ...swap }) => ({
        ...swap,
        fromNota: fromOrder.noNota,
        fromCustomer: fromOrder.customer?.name ?? null,
      })),
    })
  }),
)

// POST /api/item-swaps — catat barang fisik yang dipindah antar nota. Jumlah tercatat (sortedLoad) tidak berubah.
itemSwapsRouter.post(
  '/',
  requireAuth,
  validate({
    body: z.object({
      fromOrderId: z.string().min(1),
      toOrderId: z.string().min(1),
      basket: z.enum(['putih', 'hitam', 'satuan']),
      qty: z.number().int().positive().max(999),
    }),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as { fromOrderId: string; toOrderId: string; basket: string; qty: number }
    if (body.fromOrderId === body.toOrderId) throw ApiError.badRequest('Nota asal dan tujuan sama')
    const orders = await prisma.order.findMany({ where: { id: { in: [body.fromOrderId, body.toOrderId] } }, select: { status: true } })
    if (orders.length !== 2) throw ApiError.notFound('Order')
    // Barang di nota yang sudah diserahkan / batal tidak bisa dipindah lagi.
    if (orders.some((o) => o.status === 'SELESAI' || o.status === 'BATAL')) throw ApiError.badRequest('Nota sudah selesai atau batal')
    const swap = await prisma.itemSwap.create({ data: { ...body, byName: await actorName(req) } })
    res.status(201).json({ data: swap })
  }),
)

// POST /api/item-swaps/return — pelanggan membalikin barang lebih (nota asal boleh sudah selesai).
// Barang masuk ke nota yang kurang: potongan penyesuaiannya dikembalikan & pilahnya ditambah lagi.
itemSwapsRouter.post(
  '/return',
  requireAuth,
  validate({
    body: z.object({
      fromOrderId: z.string().min(1),
      toOrderId: z.string().min(1),
      basket: z.enum(['putih', 'hitam', 'satuan']),
      qty: z.number().int().positive().max(999),
    }),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as { fromOrderId: string; toOrderId: string; basket: string; qty: number }
    if (body.fromOrderId === body.toOrderId) throw ApiError.badRequest('Nota asal dan tujuan sama')
    const [from, to] = await Promise.all([
      prisma.order.findUnique({ where: { id: body.fromOrderId }, select: { noNota: true } }),
      prisma.order.findUnique({
        where: { id: body.toOrderId },
        select: { noNota: true, status: true, sortedLoad: true, adjustments: { where: { status: { in: ['PENDING', 'APPROVED'] } }, orderBy: { createdAt: 'asc' } } },
      }),
    ])
    if (!from || !to) throw ApiError.notFound('Order')
    if (to.status === 'BATAL') throw ApiError.badRequest('Nota tujuan sudah batal')

    const load = to.sortedLoad as unknown as Load | null
    const adjs = to.adjustments.map((a) => ({ id: a.id, status: a.status, changes: a.changes as unknown as Change[] }))
    const { restored, touched } = restoreShortage(adjs, load, body.basket, body.qty)
    if (restored === 0) throw ApiError.badRequest(`Nota ${to.noNota} tidak kekurangan barang di basket ${body.basket}`)

    const byName = await actorName(req)
    const reason = (id: string) => to.adjustments.find((a) => a.id === id)?.reason ?? ''
    await prisma.$transaction([
      ...touched.map((t) =>
        prisma.orderAdjustment.update({
          where: { id: t.id },
          data: {
            changes: t.changes as unknown as Prisma.InputJsonValue,
            reason: `${reason(t.id)} · ${t.given} pcs kembali dari ${from.noNota}`.replace(/^ · /, ''),
            // Pending yang sudah tertutup semua tidak perlu disetujui lagi.
            ...(t.status === 'PENDING' && t.changes.every((c) => c.toQty >= c.fromQty)
              ? { status: 'REJECTED' as const, reviewedByName: 'Barang kembali', reviewedAt: new Date() }
              : {}),
          },
        }),
      ),
      ...(load && touched.some((t) => t.status === 'APPROVED')
        ? [prisma.order.update({ where: { id: body.toOrderId }, data: { sortedLoad: load as unknown as Prisma.InputJsonValue } })]
        : []),
      prisma.itemSwap.create({ data: { ...body, qty: restored, byName } }),
    ])
    res.status(201).json({ data: { restored } })
  }),
)
