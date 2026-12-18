import { Router } from 'express'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { serializeCustomer } from '../../utils/serializers.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'

export const customersRouter = Router()

const listQuery = z.object({
  q: z.string().optional(), // search name or phone
})

const bodySchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(3),
  address: z.string().optional(),
  area: z.string().trim().max(60).nullable().optional(),
  memberLabel: z.string().optional(),
  discountPct: z.number().int().min(0).max(100).default(0),
})

// GET /api/customers?q=
customersRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { q } = req.query as z.infer<typeof listQuery>
    const where: Prisma.CustomerWhereInput = q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { phone: { contains: q } },
          ],
        }
      : {}
    const customers = await prisma.customer.findMany({
      where,
      orderBy: { name: 'asc' },
      take: 50,
      include: { _count: { select: { orders: true } } },
    })
    res.json({ data: customers.map(serializeCustomer) })
  }),
)

// GET /api/customers/owner?q=&tag= — Owner: semua pelanggan + ringkasan belanja (nota batal tidak dihitung).
customersRouter.get(
  '/owner',
  requireAuth,
  requireRole('OWNER'),
  validate({ query: z.object({ q: z.string().optional(), tag: z.enum(['LOYAL', 'BLACKLIST']).optional() }) }),
  asyncHandler(async (req, res) => {
    const { q, tag } = req.query as { q?: string; tag?: 'LOYAL' | 'BLACKLIST' }
    const [customers, stats, unpaid] = await Promise.all([
      prisma.customer.findMany({
        where: {
          ...(tag ? { tag } : {}),
          ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }] } : {}),
        },
      }),
      prisma.order.groupBy({
        by: ['customerId'],
        where: { status: { not: 'BATAL' }, customerId: { not: null } },
        _count: { _all: true },
        _sum: { total: true },
        _max: { createdAt: true },
      }),
      prisma.order.groupBy({
        by: ['customerId'],
        where: { status: { not: 'BATAL' }, paymentStatus: 'BELUM_BAYAR', customerId: { not: null } },
        _count: { _all: true },
        _sum: { total: true },
      }),
    ])
    // ponytail: semua pelanggan dimuat sekaligus — tambah paginasi kalau pelanggan sudah puluhan ribu.
    const byId = new Map(stats.map((s) => [s.customerId, s]))
    const debt = new Map(unpaid.map((s) => [s.customerId, s]))
    const data = customers
      .map((c) => {
        const s = byId.get(c.id)
        const d = debt.get(c.id)
        return {
          ...serializeCustomer(c),
          orders: s?._count._all ?? 0,
          spent: s?._sum.total ?? 0,
          lastOrderAt: s?._max.createdAt ?? null,
          unpaidCount: d?._count._all ?? 0,
          unpaidAmount: d?._sum.total ?? 0,
          createdAt: c.createdAt,
        }
      })
      .sort((a, b) => b.spent - a.spent)
    res.json({ data })
  }),
)

// PUT /api/customers/:id/tag — Owner tandai LOYAL / BLACKLIST (null = hapus tanda).
customersRouter.put(
  '/:id/tag',
  requireAuth,
  requireRole('OWNER'),
  validate({ body: z.object({ tag: z.enum(['LOYAL', 'BLACKLIST']).nullable(), note: z.string().trim().max(200).optional() }) }),
  asyncHandler(async (req, res) => {
    const { tag, note } = req.body as { tag: 'LOYAL' | 'BLACKLIST' | null; note?: string }
    const customer = await prisma.customer.update({ where: { id: req.params.id }, data: { tag, tagNote: tag ? note || null : null } })
    res.json({ data: serializeCustomer(customer) })
  }),
)

// PUT /api/customers/:id/balance { balance } — hanya Owner yang boleh ubah saldo langsung
// (kasir cuma lewat pembayaran: titip kembalian / pakai saldo).
customersRouter.put(
  '/:id/balance',
  requireAuth,
  requireRole('OWNER'),
  validate({ body: z.object({ balance: z.number().int().min(0).max(100_000_000) }) }),
  asyncHandler(async (req, res) => {
    const customer = await prisma.customer.update({ where: { id: req.params.id }, data: { balance: (req.body as { balance: number }).balance } })
    res.json({ data: serializeCustomer(customer) })
  }),
)

// GET /api/customers/:id (with order history)
customersRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const customer = await prisma.customer.findUnique({
      where: { id: req.params.id },
      include: { orders: { orderBy: { createdAt: 'desc' }, take: 20 } },
    })
    if (!customer) throw ApiError.notFound('Pelanggan')
    res.json({ data: { ...serializeCustomer(customer), orders: customer.orders } })
  }),
)

// POST /api/customers
customersRouter.post(
  '/',
  requireAuth,
  validate({ body: bodySchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof bodySchema>
    const customer = await prisma.customer.create({
      data: {
        name: body.name,
        phone: body.phone,
        address: body.address,
        area: body.area || null,
        memberTier: body.memberLabel,
        discountPct: body.discountPct,
      },
    })
    res.status(201).json({ data: serializeCustomer({ ...customer, _count: { orders: 0 } }) })
  }),
)

// PATCH /api/customers/:id
customersRouter.patch(
  '/:id',
  requireAuth,
  validate({ body: bodySchema.partial() }),
  asyncHandler(async (req, res) => {
    const body = req.body as Partial<z.infer<typeof bodySchema>>
    const customer = await prisma.customer.update({
      where: { id: req.params.id },
      data: {
        name: body.name,
        phone: body.phone,
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.area !== undefined ? { area: body.area || null } : {}),
        memberTier: body.memberLabel,
        discountPct: body.discountPct,
      },
    })
    res.json({ data: serializeCustomer(customer) })
  }),
)
