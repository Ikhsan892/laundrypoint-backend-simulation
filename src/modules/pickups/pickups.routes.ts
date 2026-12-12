import { Router } from 'express'
import { z } from 'zod'
import type { Customer, Pickup } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { serializeCustomer } from '../../utils/serializers.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { actorName } from '../../utils/actor.js'

export const pickupsRouter = Router()

const STATUSES = ['dijadwalkan', 'dijemput', 'ditaro', 'diproses', 'batal'] as const
/** Langkah kurir: dijadwalkan → dijemput → ditaro. Diproses diisi otomatis saat kasir buat nota. */
const NEXT: Record<string, string[]> = { dijadwalkan: ['dijemput', 'batal'], dijemput: ['ditaro', 'batal'], ditaro: ['batal'] }

const serialize = (p: Pickup & { customer: Customer; order?: { noNota: string } | null }) => ({
  id: p.id,
  customer: serializeCustomer(p.customer),
  package: p.package ? (p.package.toLowerCase() as 'reguler' | 'sameday') : null,
  notes: p.notes,
  location: p.location,
  returnDelivery: p.returnDelivery,
  status: p.status,
  createdByName: p.createdByName,
  courierName: p.courierName,
  pickedAt: p.pickedAt,
  droppedAt: p.droppedAt,
  orderId: p.orderId,
  noNota: p.order?.noNota ?? null,
  createdAt: p.createdAt,
})
const include = { customer: true, order: { select: { noNota: true } } } as const

// GET /api/pickups?status=ditaro,dijemput — default: yang belum selesai + 30 hari terakhir.
pickupsRouter.get(
  '/',
  requireAuth,
  validate({ query: z.object({ status: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    const status = (req.query.status as string | undefined)?.split(',').filter(Boolean)
    const since = new Date(Date.now() - 30 * 86_400_000)
    const items = await prisma.pickup.findMany({
      where: status?.length ? { status: { in: status } } : { OR: [{ status: { in: ['dijadwalkan', 'dijemput', 'ditaro'] } }, { createdAt: { gte: since } }] },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include,
    })
    res.json({ data: items.map(serialize) })
  }),
)

// GET /api/pickups/:id
pickupsRouter.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await prisma.pickup.findUnique({ where: { id: req.params.id }, include })
    if (!item) throw ApiError.notFound('Jemputan')
    res.json({ data: serialize(item) })
  }),
)

// POST /api/pickups — Owner menjadwalkan jemputan.
pickupsRouter.post(
  '/',
  requireAuth,
  requireRole('OWNER'),
  validate({
    body: z.object({
      customerId: z.string().min(1),
      package: z.enum(['reguler', 'sameday']).nullable(),
      notes: z.string().max(500).optional(),
      location: z.string().trim().min(3, 'Lokasi wajib diisi').max(300),
      returnDelivery: z.boolean().default(true),
    }),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as { customerId: string; package: 'reguler' | 'sameday' | null; notes?: string; location: string; returnDelivery: boolean }
    if (!(await prisma.customer.findUnique({ where: { id: body.customerId }, select: { id: true } }))) throw ApiError.notFound('Pelanggan')
    const item = await prisma.pickup.create({
      data: {
        customerId: body.customerId,
        package: body.package ? (body.package.toUpperCase() as 'REGULER' | 'SAMEDAY') : null,
        notes: body.notes?.trim() || null,
        location: body.location,
        returnDelivery: body.returnDelivery,
        createdByName: await actorName(req),
      },
      include,
    })
    res.status(201).json({ data: serialize(item) })
  }),
)

// PATCH /api/pickups/:id/status { status } — kurir: dijemput / ditaro; owner/kasir: batal.
pickupsRouter.patch(
  '/:id/status',
  requireAuth,
  validate({ body: z.object({ status: z.enum(STATUSES) }) }),
  asyncHandler(async (req, res) => {
    const next = (req.body as { status: string }).status
    const item = await prisma.pickup.findUnique({ where: { id: req.params.id } })
    if (!item) throw ApiError.notFound('Jemputan')
    if (!NEXT[item.status]?.includes(next)) throw ApiError.badRequest(`Jemputan berstatus "${item.status}" tidak bisa jadi "${next}"`)
    const name = await actorName(req)
    const updated = await prisma.pickup.update({
      where: { id: item.id },
      data: {
        status: next,
        ...(next === 'dijemput' ? { pickedAt: new Date(), courierName: name } : {}),
        ...(next === 'ditaro' ? { droppedAt: new Date(), courierName: item.courierName ?? name } : {}),
      },
      include,
    })
    res.json({ data: serialize(updated) })
  }),
)
