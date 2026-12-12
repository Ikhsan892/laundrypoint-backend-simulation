import { Router } from 'express'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { serializeLostFound } from '../../utils/serializers.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/auth.js'
import { actorName } from '../../utils/actor.js'

export const lostFoundRouter = Router()

// A data-URL image (base64), compressed on the client — keep the cap sane.
const photoSchema = z
  .string()
  .regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar')
  .max(8_000_000, 'Foto terlalu besar')

const listQuery = z.object({
  orderId: z.string().optional(),
  status: z.enum(['open', 'claimed']).optional(),
})

const createSchema = z.object({
  orderId: z.string().optional(),
  customerId: z.string().optional(),
  noNota: z.string().max(40).optional(), // nota diketik manual (boleh singkat, mis. "1112-7276")
  description: z.string().optional(),
  photo: photoSchema.optional(),
  photos: z.array(photoSchema).max(10, 'Maksimal 10 foto').optional(),
  station: z.string().optional(),
  reportedById: z.string().optional(),
  reportedByName: z.string().optional(),
})

// GET /api/lost-found?orderId=&status=
lostFoundRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { orderId, status } = req.query as z.infer<typeof listQuery>
    const where: Prisma.LostFoundWhereInput = {
      ...(orderId ? { orderId } : {}),
      ...(status ? { status } : {}),
    }
    const items = await prisma.lostFound.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        order: { select: { noNota: true, status: true, customer: { select: { name: true, phone: true } } } },
        customer: { select: { name: true, phone: true } },
      },
    })
    // Nota & pelanggan ikut — daftar "Barang customer di kasir".
    res.json({
      data: items.map(({ order, customer, ...item }) => ({
        ...serializeLostFound(item),
        noNota: order?.noNota ?? null,
        orderStatus: order?.status ?? null,
        customerName: customer?.name ?? order?.customer?.name ?? null,
        customerPhone: customer?.phone ?? order?.customer?.phone ?? null,
      })),
    })
  }),
)

// POST /api/lost-found — log a found item (optionally with a photo).
lostFoundRouter.post(
  '/',
  requireAuth,
  validate({ body: createSchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>
    let orderId = body.orderId
    if (orderId) {
      const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } })
      if (!order) throw ApiError.notFound('Order')
    } else if (body.noNota?.trim()) {
      const order = await prisma.order.findFirst({
        where: { noNota: { endsWith: body.noNota.trim().toUpperCase().replace(/^#/, '') } },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })
      if (!order) throw ApiError.badRequest(`Nota ${body.noNota.trim()} tidak ditemukan`)
      orderId = order.id
    }
    if (body.customerId && !(await prisma.customer.findUnique({ where: { id: body.customerId }, select: { id: true } }))) {
      throw ApiError.notFound('Pelanggan')
    }
    const item = await prisma.lostFound.create({
      data: {
        orderId,
        customerId: body.customerId,
        description: body.description?.trim() || 'Barang customer',
        photo: body.photos?.[0] ?? body.photo,
        morePhotos: body.photos?.slice(1) ?? [],
        station: body.station,
        reportedById: body.reportedById,
        reportedByName: body.reportedByName ?? (await actorName(req)),
      },
    })
    res.status(201).json({ data: serializeLostFound(item) })
  }),
)

// PATCH /api/lost-found/:id — mark claimed / update.
lostFoundRouter.patch(
  '/:id',
  requireAuth,
  validate({ body: z.object({ status: z.enum(['open', 'claimed']).optional() }) }),
  asyncHandler(async (req, res) => {
    const item = await prisma.lostFound.update({
      where: { id: req.params.id },
      data: { status: (req.body as { status?: string }).status },
    })
    res.json({ data: serializeLostFound(item) })
  }),
)
