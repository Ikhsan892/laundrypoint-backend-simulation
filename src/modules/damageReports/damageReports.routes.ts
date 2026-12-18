import { Router } from 'express'
import { z } from 'zod'
import type { DamageReport, Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/auth.js'
import { actorName } from '../../utils/actor.js'

export const damageReportsRouter = Router()

function serialize(d: DamageReport) {
  return {
    id: d.id,
    orderId: d.orderId,
    description: d.description,
    photo: d.photo,
    photos: [d.photo, ...d.morePhotos].filter((x): x is string => !!x),
    afterPhoto: d.afterPhoto,
    afterByName: d.afterByName,
    afterAt: d.afterAt,
    station: d.station,
    status: d.status,
    reportedById: d.reportedById,
    reportedByName: d.reportedByName,
    createdAt: d.createdAt,
  }
}

const photoSchema = z
  .string()
  .regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar')
  .max(8_000_000, 'Foto terlalu besar')

const listQuery = z.object({
  orderId: z.string().optional(),
  status: z.enum(['open', 'resolved']).optional(),
})

const createSchema = z.object({
  orderId: z.string().optional(),
  description: z.string().optional(),
  photo: photoSchema.optional(),
  photos: z.array(photoSchema).max(10, 'Maksimal 10 foto').optional(),
  station: z.string().optional(),
  reportedById: z.string().optional(),
  reportedByName: z.string().optional(),
})

// GET /api/damage-reports?orderId=&status=
damageReportsRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { orderId, status } = req.query as z.infer<typeof listQuery>
    const where: Prisma.DamageReportWhereInput = {
      ...(orderId ? { orderId } : {}),
      ...(status ? { status } : {}),
    }
    const items = await prisma.damageReport.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    res.json({ data: items.map(serialize) })
  }),
)

// POST /api/damage-reports — report damage (optionally with a photo).
damageReportsRouter.post(
  '/',
  requireAuth,
  validate({ body: createSchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>
    if (body.orderId) {
      const order = await prisma.order.findUnique({ where: { id: body.orderId }, select: { id: true } })
      if (!order) throw ApiError.notFound('Order')
    }
    const item = await prisma.damageReport.create({
      data: {
        orderId: body.orderId,
        description: body.description?.trim() || 'Laporan kerusakan',
        photo: body.photos?.[0] ?? body.photo,
        morePhotos: body.photos?.slice(1) ?? [],
        station: body.station,
        reportedById: body.reportedById,
        reportedByName: body.reportedByName ?? (await actorName(req)),
      },
    })
    res.status(201).json({ data: serialize(item) })
  }),
)

// PATCH /api/damage-reports/:id — mark resolved / update.
damageReportsRouter.patch(
  '/:id',
  requireAuth,
  validate({ body: z.object({ status: z.enum(['open', 'resolved']).optional(), afterPhoto: photoSchema.optional() }) }),
  asyncHandler(async (req, res) => {
    const body = req.body as { status?: string; afterPhoto?: string }
    const item = await prisma.damageReport.update({
      where: { id: req.params.id },
      data: {
        status: body.status,
        // Foto sesudah (before/after noda) — dicatat siapa & kapan.
        ...(body.afterPhoto ? { afterPhoto: body.afterPhoto, afterByName: await actorName(req), afterAt: new Date() } : {}),
      },
    })
    res.json({ data: serialize(item) })
  }),
)
