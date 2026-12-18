import { Router } from 'express'
import { scheduleNota } from './schedule.js'
import { z } from 'zod'
import { Prisma, type ServiceCategory, type ServiceUnit } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { orderDiscount, promoAmount, promoProblem } from '../../lib/promo.js'
import { asyncHandler, ApiError } from '../../utils/http.js'
import { serializeOrder } from '../../utils/serializers.js'
import { fromUiUnit, fromUiCategory } from '../../utils/serializers.js'
import { validate } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/auth.js'
import { generateNoNota } from '../../utils/nota.js'
import { closeWashLog } from '../washLogs/washLogs.routes.js'
import { actorName } from '../../utils/actor.js'

export const ordersRouter = Router()

const ORDER_STATUSES = [
  'ANTRIAN',
  'CUCI',
  'SETRIKA',
  'PACKING',
  'SIAP_AMBIL',
  'SELESAI',
  'BATAL',
] as const

const orderInclude = {
  items: true,
  payments: true,
  customer: true,
  cashier: true,
  adjustments: { orderBy: { createdAt: 'desc' }, take: 10 },
  checks: { select: { station: true, baskets: true, operatorName: true, checkedAt: true } }, // jejak hitungan Setrika / Packing
  _count: { select: { lostFound: true, brandedItems: true, damageReports: true } },
} satisfies Prisma.OrderInclude

// ── Schemas ───────────────────────────────────────────────────

const itemSchema = z.object({
  serviceId: z.string().optional(),
  name: z.string().min(1),
  subtitle: z.string().optional(),
  price: z.number().int().nonnegative(),
  unit: z.string().min(1), // 'kg' | 'pcs' | 'm' | 'psg'
  category: z.string().min(1), // 'kiloan' | 'non-kiloan' | '3rd-party'
  duration: z.string().optional(),
  qty: z.number().positive(),
})

const createSchema = z
  .object({
    // customer: either an existing id, or inline details to upsert by phone
    customerId: z.string().optional(),
    customer: z
      .object({
        name: z.string().min(1),
        phone: z.string().min(3),
        memberLabel: z.string().optional(),
        discountPct: z.number().int().min(0).max(100).default(0),
      })
      .optional(),
    cashierId: z.string().optional(),
    outletId: z.string().optional(),
    items: z.array(itemSchema).min(1, 'Minimal 1 item'),
    notes: z.string().optional(),
    delivery: z.boolean().default(false),
    pickedUp: z.boolean().default(false),
    package: z.enum(['reguler', 'sameday']).nullable().optional(), // 1 nota = 1 paket
    scalePhoto: z.string().optional(), // foto timbangan (base64)
    estimasi: z.string().optional(),
    estimatedAt: z.coerce.date().optional(),
    discountPct: z.number().int().min(0).max(100).optional(),
    promoCode: z.string().trim().min(1).optional(), // dicek ulang di server (lihat lib/promo)
    pickupId: z.string().optional(), // nota dari jemputan kurir → jemputan jadi 'diproses'
  })
  .refine((v) => v.customerId || v.customer, {
    message: 'customerId atau customer wajib diisi',
  })

const listQuery = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  paymentStatus: z.enum(['BELUM_BAYAR', 'LUNAS']).optional(),
  customerId: z.string().optional(),
  q: z.string().optional(), // nota search
  from: z.string().datetime().optional(), // rentang tanggal masuk nota
  to: z.string().datetime().optional(),
  ready: z.literal('1').optional(), // hanya nota yang sudah dipilah kasir (antrian station)
  short: z.literal('1').optional(), // hanya nota yang punya kekurangan (penyesuaian menunggu / disetujui)
  counted: z.literal('1').optional(), // sudah dipilah kasir DAN Cuci (bisa dibandingkan di Cek Selisih)
})

// Bayar: saldo pelanggan dulu (useBalance), sisanya lewat metode; kembalian tunai bisa dititip jadi saldo (keepChange).
const payFields = {
  method: z.enum(['CASH', 'QRIS_BTN', 'QRIS_GOPAY', 'TRANSFER']).optional(),
  cashReceived: z.number().int().nonnegative().optional(),
  useBalance: z.boolean().optional(),
  keepChange: z.boolean().optional(),
}
type PayBody = { method?: 'CASH' | 'QRIS_BTN' | 'QRIS_GOPAY' | 'TRANSFER'; cashReceived?: number; useBalance?: boolean; keepChange?: boolean }

const paymentSchema = z.object({ ...payFields, timing: z.enum(['NOW', 'PICKUP']).default('NOW') })

// ── Helpers ───────────────────────────────────────────────────

/** Yang sudah dibayar. Payment `PICKUP` hanya penanda "bayar saat ambil", belum ada uangnya. */
export const paidAmount = (payments: { timing: string; amount: number }[]) =>
  payments.filter((p) => p.timing === 'NOW').reduce((sum, p) => sum + p.amount, 0)

/** Baris item dari input kasir — harga resmi diambil dari Service kalau terhubung. */
async function buildLineItems(tx: Prisma.TransactionClient, items: z.infer<typeof itemSchema>[]) {
  return Promise.all(
    items.map(async (i) => {
      const unit = fromUiUnit(i.unit)
      const category = fromUiCategory(i.category)
      if (!unit) throw ApiError.badRequest(`Unit tidak valid: ${i.unit}`)
      if (!category) throw ApiError.badRequest(`Kategori tidak valid: ${i.category}`)
      const svc = i.serviceId ? await tx.service.findUnique({ where: { id: i.serviceId } }) : null
      const price = svc?.price ?? i.price
      return {
        serviceId: i.serviceId ?? null,
        name: i.name,
        subtitle: i.subtitle ?? null,
        price,
        unit: unit as ServiceUnit,
        category: category as ServiceCategory,
        duration: i.duration ?? null,
        qty: i.qty,
        lineTotal: Math.round(price * i.qty),
      }
    }),
  )
}

/** Resolve or create the customer for an order. */
async function resolveCustomer(
  tx: Prisma.TransactionClient,
  input: z.infer<typeof createSchema>,
) {
  if (input.customerId) {
    const existing = await tx.customer.findUnique({ where: { id: input.customerId } })
    if (!existing) throw ApiError.notFound('Pelanggan')
    return existing
  }
  const c = input.customer!
  // upsert by phone so repeat customers are not duplicated
  return tx.customer.upsert({
    where: { phone: c.phone },
    create: {
      name: c.name,
      phone: c.phone,
      memberTier: c.memberLabel,
      discountPct: c.discountPct,
    },
    update: { name: c.name, memberTier: c.memberLabel, discountPct: c.discountPct },
  })
}

// ── Routes ────────────────────────────────────────────────────

// GET /api/orders — list / kanban board.
ordersRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { status, paymentStatus, customerId, q, from, to, short, ready, counted } = req.query as z.infer<typeof listQuery>
    const where: Prisma.OrderWhereInput = {
      ...(status ? { status } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
      ...(customerId ? { customerId } : {}),
      ...(q ? { noNota: { contains: q, mode: 'insensitive' } } : {}),
      ...(from && to ? { createdAt: { gte: new Date(from), lt: new Date(to) } } : {}),
      // Belum dipilah kasir = belum masuk station. Data lama yang sudah dipilah di Cuci tetap lolos.
      ...(ready ? { OR: [{ NOT: { intakeCount: { equals: Prisma.AnyNull } } }, { NOT: { sortedLoad: { equals: Prisma.AnyNull } } }] } : {}),
      ...(counted
        ? { status: { not: 'BATAL' as const }, AND: [{ NOT: { intakeCount: { equals: Prisma.AnyNull } } }, { NOT: { sortedLoad: { equals: Prisma.AnyNull } } }] }
        : {}),
      ...(short ? { adjustments: { some: { status: { in: ['PENDING' as const, 'APPROVED' as const] } } } } : {}),
    }
    const orders = await prisma.order.findMany({
      where,
      include: orderInclude,
      orderBy: { createdAt: 'desc' },
      // Cek Selisih butuh semua tanggal. ponytail: batas 2000 nota, paginasi kalau datanya lewat itu.
      take: counted ? 2000 : 200,
    })
    res.json({ data: orders.map(serializeOrder) })
  }),
)

// GET /api/orders/:id
ordersRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: orderInclude,
    })
    if (!order) throw ApiError.notFound('Order')
    res.json({ data: serializeOrder(order) })
  }),
)

// POST /api/orders/estimate — estimasi selesai per nota (kasir, sebelum simpan) menurut kuota harian.
ordersRouter.post(
  '/estimate',
  requireAuth,
  validate({
    body: z.object({
      notas: z
        .array(
          z.object({
            package: z.enum(['reguler', 'sameday']).nullable(),
            items: z.array(z.object({ qty: z.number().positive(), unit: z.string().min(1), duration: z.string().nullish() })).min(1),
          }),
        )
        .max(5),
    }),
  }),
  asyncHandler(async (req, res) => {
    const notas = (req.body as { notas: { package: 'reguler' | 'sameday' | null; items: { qty: number; unit: string; duration?: string | null }[] }[] }).notas
    const data = await Promise.all(notas.map((n) => (n.package ? scheduleNota(prisma, n.package, n.items) : null)))
    res.json({ data })
  }),
)

// POST /api/orders — create from cart (the "Lanjut ke Pembayaran" flow).
ordersRouter.post(
  '/',
  requireAuth,
  validate({ body: createSchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>

    const order = await prisma.$transaction(async (tx) => {
      const customer = await resolveCustomer(tx, body)
      const discountPct = body.discountPct ?? customer.discountPct ?? 0

      // Routing flags — computed from the services in the cart.
      // Setrika Saja → needsWash false (skip Cuci); Cuci Saja / non-kiloan → needsIron false (skip Setrika).
      let needsWash = false
      let needsIron = false

      // Build line items — prefer the authoritative Service price when linked.
      const lineItems = await Promise.all(
        body.items.map(async (i) => {
          const unit = fromUiUnit(i.unit)
          const category = fromUiCategory(i.category)
          if (!unit) throw ApiError.badRequest(`Unit tidak valid: ${i.unit}`)
          if (!category) throw ApiError.badRequest(`Kategori tidak valid: ${i.category}`)

          let price = i.price
          if (i.serviceId) {
            const svc = await tx.service.findUnique({ where: { id: i.serviceId } })
            if (svc) {
              price = svc.price
              if (svc.needsWash) needsWash = true
              if (svc.needsIron) needsIron = true
            } else {
              needsWash = true
              needsIron = true
            }
          } else {
            // custom item without a service → assume full flow
            needsWash = true
            needsIron = true
          }
          const lineTotal = Math.round(price * i.qty)
          return {
            serviceId: i.serviceId ?? null,
            name: i.name,
            subtitle: i.subtitle ?? null,
            price,
            unit: unit as ServiceUnit,
            category: category as ServiceCategory,
            duration: i.duration ?? null,
            qty: i.qty,
            lineTotal,
          }
        }),
      )

      const subtotal = lineItems.reduce((s, i) => s + i.lineTotal, 0)
      let promoCode: string | null = null
      let promoDiscount = 0
      if (body.promoCode) {
        const promo = await tx.promo.findUnique({ where: { code: body.promoCode.toUpperCase() } })
        const problem = promoProblem(promo, subtotal)
        if (problem) throw ApiError.badRequest(problem)
        promoCode = promo!.code
        promoDiscount = promoAmount(promo!, subtotal)
        // ponytail: kuota dicek lalu ditambah tanpa lock — bisa lewat 1-2 kalau dua kasir bersamaan; pakai update bersyarat kalau kuota ketat.
        await tx.promo.update({ where: { id: promo!.id }, data: { usedCount: { increment: 1 } } })
      }
      const discount = orderDiscount(subtotal, discountPct, promoDiscount)
      const total = subtotal - discount
      const noNota = await generateNoNota()
      // Estimasi dari server mengikuti kuota harian (3rd party tetap pakai estimasi kasir).
      // ponytail: dua kasir bersamaan bisa sama-sama dapat slot terakhir; pakai advisory lock kalau sering lewat kuota.
      const sched = body.package ? await scheduleNota(tx, body.package, body.items) : null

      // Where the order enters the pipeline:
      //   needs wash → ANTRIAN (Cuci); else needs iron → SETRIKA; else straight to PACKING.
      const status = needsWash ? 'ANTRIAN' : needsIron ? 'SETRIKA' : 'PACKING'

      const created = await tx.order.create({
        data: {
          noNota,
          outletId: body.outletId,
          customerId: customer.id,
          cashierId: body.cashierId ?? req.auth!.sub,
          status,
          needsWash,
          needsIron,
          notes: body.notes,
          delivery: body.delivery,
          pickedUp: body.pickedUp || !!body.pickupId,
          package: body.package ? (body.package.toUpperCase() as 'REGULER' | 'SAMEDAY') : null,
          scalePhoto: body.scalePhoto,
          discountPct,
          promoCode,
          promoDiscount,
          subtotal,
          discount,
          total,
          estimasi: sched?.estimasi ?? body.estimasi,
          estimatedAt: sched?.estimatedAt ?? body.estimatedAt,
          washDate: sched?.washDate,
          items: { create: lineItems },
        },
        include: orderInclude,
      })
      // Jemputan kurir yang sudah ditaro → sekarang jadi nota.
      if (body.pickupId) {
        const done = await tx.pickup.updateMany({
          where: { id: body.pickupId, status: 'ditaro', orderId: null },
          data: { status: 'diproses', orderId: created.id },
        })
        if (done.count === 0) throw ApiError.badRequest('Jemputan sudah diproses / belum ditaro')
      }
      return created
    })

    res.status(201).json({ data: serializeOrder(order) })
  }),
)

// PATCH /api/orders/:id/status — move kanban stage.
ordersRouter.patch(
  '/:id/status',
  requireAuth,
  validate({ body: z.object({ status: z.enum(ORDER_STATUSES) }) }),
  asyncHandler(async (req, res) => {
    const prev = await prisma.order.findUnique({ where: { id: req.params.id } })
    if (!prev) throw ApiError.notFound('Order')
    // Keluar dari station Cuci & Kering tanpa lewat mesin terakhir (mis. tombol "Oper") → tetap masuk laporan cuci.
    const leavesWash = prev.needsWash && ['ANTRIAN', 'CUCI'].includes(prev.status) && ['SETRIKA', 'PACKING'].includes(req.body.status)
    const operator = leavesWash ? await actorName(req) : null
    const order = await prisma.$transaction(async (tx) => {
      if (leavesWash) await closeWashLog(tx, prev.id, operator)
      return tx.order.update({
        where: { id: req.params.id },
        data: { status: req.body.status },
        include: orderInclude,
      })
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// PATCH /api/orders/:id/intake  { putih, hitam, satuan } — hitungan kasir saat terima cucian.
// Jadi titik awal hitungan yang dicek ulang di Cuci, Setrika, dan Packing.
ordersRouter.patch(
  '/:id/intake',
  requireAuth,
  validate({
    body: z.object({
      putih: z.number().int().min(0).max(999),
      hitam: z.number().int().min(0).max(999),
      satuan: z.number().int().min(0).max(999),
    }),
  }),
  asyncHandler(async (req, res) => {
    const intake = { ...(req.body as object), byName: await actorName(req), at: new Date().toISOString() }
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { intakeCount: intake as Prisma.InputJsonValue },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// PUT /api/orders/:id/workers  { station, employeeIds[] } — siapa yang mengerjakan nota ini di station tsb (boleh lebih dari satu).
ordersRouter.put(
  '/:id/workers',
  requireAuth,
  validate({ body: z.object({ station: z.string().trim().min(1).max(40), employeeIds: z.array(z.string().min(1)).max(10) }) }),
  asyncHandler(async (req, res) => {
    const { station, employeeIds } = req.body as { station: string; employeeIds: string[] }
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, select: { workers: true } })
    if (!order) throw ApiError.notFound('Order')
    const found = await prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, name: true } })
    const list = employeeIds.map((id) => found.find((e) => e.id === id)).filter(Boolean)
    const workers = { ...((order.workers as Record<string, unknown>) ?? {}), [station]: list }
    const updated = await prisma.order.update({
      where: { id: req.params.id },
      data: { workers: workers as Prisma.InputJsonValue },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(updated) })
  }),
)

// PUT /api/orders/:id/items  { items[] } — kasir mengubah isi nota yang masih berjalan; total dihitung ulang.
// Kalau total naik melebihi yang sudah dibayar, nota jadi belum lunas (sisanya ditagih saat serah terima).
ordersRouter.put(
  '/:id/items',
  requireAuth,
  validate({ body: z.object({ items: z.array(itemSchema).min(1, 'Minimal 1 item') }) }),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { payments: true } })
    if (!order) throw ApiError.notFound('Order')
    if (order.status === 'SELESAI' || order.status === 'BATAL') throw ApiError.badRequest('Nota sudah selesai / batal')
    const updated = await prisma.$transaction(async (tx) => {
      const lineItems = await buildLineItems(tx, (req.body as { items: z.infer<typeof itemSchema>[] }).items)
      const subtotal = lineItems.reduce((sum, item) => sum + item.lineTotal, 0)
      // Promo yang sudah dipakai tetap berlaku; persen dihitung ulang dari subtotal baru.
      const promo = order.promoCode ? await tx.promo.findUnique({ where: { code: order.promoCode } }) : null
      const promoDiscount = promo ? promoAmount(promo, subtotal) : Math.min(order.promoDiscount, subtotal)
      const discount = orderDiscount(subtotal, order.discountPct, promoDiscount)
      const total = subtotal - discount
      await tx.orderItem.deleteMany({ where: { orderId: order.id } })
      return tx.order.update({
        where: { id: order.id },
        data: {
          subtotal,
          promoDiscount,
          discount,
          total,
          paymentStatus: paidAmount(order.payments) >= total ? 'LUNAS' : 'BELUM_BAYAR',
          items: { create: lineItems },
        },
        include: orderInclude,
      })
    })
    res.json({ data: serializeOrder(updated) })
  }),
)

// PATCH /api/orders/:id/sort — save the "Cek & Pilah Cucian" result (baskets).
ordersRouter.patch(
  '/:id/sort',
  requireAuth,
  validate({ body: z.object({ sortedLoad: z.any(), sortNote: z.string().max(200).optional() }) }),
  asyncHandler(async (req, res) => {
    const current = await prisma.order.findUnique({ where: { id: req.params.id }, select: { intakeCount: true, sortedLoad: true } })
    if (!current) throw ApiError.notFound('Order')
    if (current.intakeCount === null && current.sortedLoad === null) throw ApiError.badRequest('Nota belum dipilah di kasir')
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: {
        sortedLoad: req.body.sortedLoad as Prisma.InputJsonValue,
        ...(req.body.sortNote !== undefined ? { sortNote: req.body.sortNote || null } : {}),
      },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// POST /api/orders/:id/payment — record payment (the "Selesaikan & cetak" flow).
ordersRouter.post(
  '/:id/payment',
  requireAuth,
  validate({ body: paymentSchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof paymentSchema>
    const order = await prisma.order.findUnique({ where: { id: req.params.id } })
    if (!order) throw ApiError.notFound('Order')

    // Pelanggan baru (belum pernah order sebelumnya) wajib bayar di awal.
    if (body.timing === 'PICKUP' && order.customerId) {
      const prior = await prisma.order.count({
        where: { customerId: order.customerId, id: { not: order.id }, createdAt: { lt: order.createdAt } },
      })
      if (prior === 0) throw ApiError.badRequest('Pelanggan baru wajib bayar di awal')
      const c = await prisma.customer.findUnique({ where: { id: order.customerId }, select: { tag: true } })
      if (c?.tag === 'BLACKLIST') throw ApiError.badRequest('Pelanggan blacklist wajib bayar di awal')
    }

    let change: number | null = null
    const updated = await prisma.$transaction(async (tx) => {
      // Bayar nanti: cuma penanda, metode dipilih saat pelanggan bayar.
      if (body.timing === 'PICKUP') await tx.payment.create({ data: { orderId: order.id, timing: 'PICKUP', amount: order.total } })
      else change = await collect(tx, order, order.total, body)
      return tx.order.update({
        where: { id: order.id },
        data: { paymentStatus: body.timing === 'NOW' ? 'LUNAS' : 'BELUM_BAYAR' },
        include: orderInclude,
      })
    })

    res.status(201).json({ data: serializeOrder(updated), change })
  }),
)

// POST /api/orders/:id/pack — packing done → ready for pickup (SIAP_AMBIL) + rack.
ordersRouter.post(
  '/:id/pack',
  requireAuth,
  validate({
    body: z.object({
      rackLabel: z.string().max(40).optional(),
      packPhoto: z
        .string()
        .regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar')
        .max(8_000_000)
        .optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as { rackLabel?: string; packPhoto?: string }
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { status: 'SIAP_AMBIL', rackLabel: body.rackLabel, packPhoto: body.packPhoto },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// PATCH /api/orders/:id/notes — catatan nota (kasir / owner), tampil di semua station.
ordersRouter.patch(
  '/:id/notes',
  requireAuth,
  validate({ body: z.object({ notes: z.string().max(500) }) }),
  asyncHandler(async (req, res) => {
    const notes = (req.body as { notes: string }).notes.trim()
    const exists = await prisma.order.findUnique({ where: { id: req.params.id }, select: { id: true } })
    if (!exists) throw ApiError.notFound('Order')
    const order = await prisma.order.update({ where: { id: req.params.id }, data: { notes: notes || null }, include: orderInclude })
    res.json({ data: serializeOrder(order) })
  }),
)

// PATCH /api/orders/:id/delivery-mode { delivery, pickedUp } — kasir ubah antar / jemput nota yang sudah jadi.
ordersRouter.patch(
  '/:id/delivery-mode',
  requireAuth,
  validate({ body: z.object({ delivery: z.boolean(), pickedUp: z.boolean() }) }),
  asyncHandler(async (req, res) => {
    const body = req.body as { delivery: boolean; pickedUp: boolean }
    const found = await prisma.order.findUnique({ where: { id: req.params.id }, select: { status: true, deliveryStage: true } })
    if (!found) throw ApiError.notFound('Order')
    if (found.status === 'SELESAI' || found.status === 'BATAL') throw ApiError.badRequest('Nota sudah selesai')
    if (!body.delivery && found.deliveryStage) throw ApiError.badRequest('Cucian sudah dibawa kurir — antar tidak bisa dibatalkan')
    const order = await prisma.order.update({ where: { id: req.params.id }, data: body, include: orderInclude })
    res.json({ data: serializeOrder(order) })
  }),
)

// PATCH /api/orders/:id/rack — re-racking: pindahkan lokasi rak tanpa ubah status.
ordersRouter.patch(
  '/:id/rack',
  requireAuth,
  validate({ body: z.object({ rackLabel: z.string().min(1).max(40) }) }),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { rackLabel: (req.body as { rackLabel: string }).rackLabel },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// POST /api/orders/:id/iron-photo — "Foto Hasil" documentation photo at Setrika.
// GET /api/orders/:id/history — bahan timeline nota (Owner): status/rak, cuci, cek station, bayar, laporan barang.
// Foto-foto ada di /:id/gallery.
ordersRouter.get(
  '/:id/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = req.params.id!
    const [events, washLog, checks, payments, lostFound, branded, damage, swaps] = await Promise.all([
      prisma.orderEvent.findMany({ where: { orderId: id }, orderBy: { at: 'asc' } }),
      prisma.washLog.findUnique({ where: { orderId: id } }),
      prisma.stationCheck.findMany({ where: { orderId: id }, orderBy: { checkedAt: 'asc' }, select: { station: true, operatorName: true, checkedAt: true, baskets: true } }),
      prisma.payment.findMany({ where: { orderId: id }, orderBy: { paidAt: 'asc' } }),
      prisma.lostFound.findMany(reportQuery(id)),
      prisma.brandedItem.findMany(reportQuery(id)),
      prisma.damageReport.findMany(reportQuery(id)),
      prisma.itemSwap.findMany({
        where: { OR: [{ fromOrderId: id }, { toOrderId: id }] },
        include: { fromOrder: { select: { noNota: true } }, toOrder: { select: { noNota: true } } },
        orderBy: { createdAt: 'asc' },
      }),
    ])
    const report = (r: Report) => ({
      id: r.id,
      description: r.description,
      station: r.station,
      status: r.status,
      byName: r.reportedByName,
      at: r.createdAt,
      photos: [r.photo, ...r.morePhotos].filter(Boolean) as string[],
    })
    res.json({
      data: {
        events: events.map((e) => ({ status: e.status, rackLabel: e.rackLabel, at: e.at })),
        washLog: washLog && { washers: washLog.washers, operatorName: washLog.operatorName, finishedAt: washLog.finishedAt, notes: washLog.notes },
        checks,
        payments: payments.map((p) => ({ method: p.method, timing: p.timing, amount: p.amount, at: p.paidAt })),
        lostFound: lostFound.map(report),
        branded: branded.map(report),
        damage: damage.map(report),
        swaps: swaps.map((s) => ({ from: s.fromOrder.noNota, to: s.toOrder.noNota, basket: s.basket, qty: s.qty, byName: s.byName, at: s.createdAt, out: s.fromOrderId === id })),
      },
    })
  }),
)
const reportQuery = (orderId: string) => ({
  where: { orderId },
  orderBy: { createdAt: 'asc' as const },
  select: { id: true, description: true, station: true, status: true, reportedByName: true, createdAt: true, photo: true, morePhotos: true },
})
type Report = { id: string; description: string; station: string | null; status: string; reportedByName: string | null; createdAt: Date; photo: string | null; morePhotos: string[] }

ordersRouter.post(
  '/:id/iron-photo',
  requireAuth,
  validate({
    body: z.object({
      photo: z
        .string()
        .regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar')
        .max(8_000_000),
    }),
  }),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { ironPhoto: (req.body as { photo: string }).photo },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

// POST /api/orders/:id/wash-photo — foto cucian setelah Cek & Pilah di station Cuci & Kering.
ordersRouter.post(
  '/:id/wash-photo',
  requireAuth,
  validate({
    body: z.object({
      photo: z
        .string()
        .regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar')
        .max(8_000_000),
    }),
  }),
  asyncHandler(async (req, res) => {
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { washPhoto: (req.body as { photo: string }).photo },
      include: orderInclude,
    })
    res.json({ data: serializeOrder(order) })
  }),
)

const resultPhoto = z.string().regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto harus data URL gambar').max(8_000_000)
/** Kolom foto lama per station — diisi foto pertama supaya penanda "sudah difoto" tetap jalan. */
const LEGACY_PHOTO = { 'Cuci & Kering': 'washPhoto', Setrika: 'ironPhoto', Packing: 'packPhoto' } as const

// POST /api/orders/:id/photos  { station, photos[] } — foto hasil (bisa banyak) di station tsb.
ordersRouter.post(
  '/:id/photos',
  requireAuth,
  validate({
    body: z.object({
      station: z.enum(['Cuci & Kering', 'Setrika', 'Packing']),
      photos: z.array(resultPhoto).min(1).max(10, 'Maksimal 10 foto'),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { station, photos } = req.body as { station: keyof typeof LEGACY_PHOTO; photos: string[] }
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, select: { id: true, washPhoto: true, ironPhoto: true, packPhoto: true } })
    if (!order) throw ApiError.notFound('Order')
    const byName = await actorName(req)
    const field = LEGACY_PHOTO[station]
    await prisma.$transaction([
      prisma.orderPhoto.createMany({ data: photos.map((photo) => ({ orderId: order.id, station, photo, byName })) }),
      ...(order[field] ? [] : [prisma.order.update({ where: { id: order.id }, data: { [field]: photos[0] } })]),
    ])
    const updated = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude })
    res.status(201).json({ data: serializeOrder(updated) })
  }),
)

// DELETE /api/orders/:id/photos/:photoId — hapus satu foto hasil.
ordersRouter.delete(
  '/:id/photos/:photoId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await prisma.orderPhoto.deleteMany({ where: { id: req.params.photoId, orderId: req.params.id } })
    res.status(204).end()
  }),
)

// GET /api/orders/:id/gallery — semua foto nota di satu tempat: timbangan, hasil tiap station,
// barang customer, kerusakan, branded, kekurangan. Urut dari station awal.
ordersRouter.get(
  '/:id/gallery',
  asyncHandler(async (req, res) => {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { photos: { orderBy: { createdAt: 'asc' } }, lostFound: true, damageReports: true, brandedItems: true, adjustments: true },
    })
    if (!order) throw ApiError.notFound('Order')
    type Entry = { id: string; group: string; station: string | null; photo: string; caption: string | null; byName: string | null; at: Date }
    const entries: Entry[] = []
    if (order.scalePhoto) entries.push({ id: 'scale', group: 'Hasil', station: 'Kasir', photo: order.scalePhoto, caption: 'Foto timbangan', byName: null, at: order.createdAt })
    for (const [station, field] of Object.entries(LEGACY_PHOTO)) {
      const rows = order.photos.filter((p) => p.station === station)
      const legacy = order[field]
      // Foto lama (sebelum bisa banyak) hanya ditampilkan kalau belum ada foto baru di station itu.
      if (!rows.length && legacy) entries.push({ id: `${field}`, group: 'Hasil', station, photo: legacy, caption: null, byName: null, at: order.updatedAt })
      for (const p of rows) entries.push({ id: p.id, group: 'Hasil', station, photo: p.photo, caption: null, byName: p.byName, at: p.createdAt })
    }
    for (const p of order.photos.filter((x) => x.station.startsWith('Delivery'))) {
      entries.push({ id: p.id, group: 'Delivery', station: p.station, photo: p.photo, caption: p.station.replace('Delivery · ', ''), byName: p.byName, at: p.createdAt })
    }
    const reports = [
      ['Barang Customer', order.lostFound],
      ['Kerusakan', order.damageReports],
      ['Branded', order.brandedItems],
    ] as const
    for (const [group, items] of reports) {
      for (const r of items) {
        ;[r.photo, ...r.morePhotos].forEach((photo, i) => {
          if (photo) entries.push({ id: `${r.id}-${i}`, group, station: r.station, photo, caption: r.description, byName: r.reportedByName, at: r.createdAt })
        })
        if ('afterPhoto' in r && r.afterPhoto) {
          entries.push({ id: `${r.id}-after`, group, station: r.station, photo: r.afterPhoto, caption: `Sesudah · ${r.description}`, byName: r.afterByName, at: r.afterAt ?? r.createdAt })
        }
      }
    }
    for (const a of order.adjustments) {
      if (a.photo) entries.push({ id: a.id, group: 'Kekurangan', station: null, photo: a.photo, caption: a.reason, byName: a.requestedByName, at: a.createdAt })
    }
    res.json({ data: entries })
  }),
)

/**
 * Terima pembayaran `due`: potong saldo pelanggan dulu (kalau useBalance), sisanya lewat metode.
 * Kembalian tunai bisa dititip jadi saldo (keepChange). Return kembalian yang diberikan ke pelanggan.
 */
async function collect(tx: Prisma.TransactionClient, order: { id: string; customerId: string | null }, due: number, body: PayBody) {
  if (due <= 0) return null
  const customer = order.customerId && (body.useBalance || body.keepChange)
    ? await tx.customer.findUnique({ where: { id: order.customerId }, select: { balance: true } })
    : null
  const fromBalance = body.useBalance ? Math.min(customer?.balance ?? 0, due) : 0
  const rest = due - fromBalance
  if (rest > 0 && !body.method) throw ApiError.badRequest('Belum lunas — pilih metode pembayaran')
  const cash = rest > 0 && body.method === 'CASH' && body.cashReceived != null
  if (cash && body.cashReceived! < rest) throw ApiError.badRequest('Uang diterima kurang dari tagihan')
  const change = cash ? body.cashReceived! - rest : null
  const toBalance = customer && body.keepChange && change ? change : 0
  if (fromBalance > 0) await tx.payment.create({ data: { orderId: order.id, method: 'SALDO', timing: 'NOW', amount: fromBalance } })
  if (rest > 0) {
    await tx.payment.create({
      data: { orderId: order.id, method: body.method, timing: 'NOW', amount: rest, cashReceived: cash ? body.cashReceived : undefined, change: change == null ? null : change - toBalance },
    })
  }
  if (fromBalance || toBalance) await tx.customer.update({ where: { id: order.customerId! }, data: { balance: { increment: toBalance - fromBalance } } })
  return change == null ? null : change - toBalance
}

/** Serah terima: bayar sisa tagihan, tutup bawaan nota, nota → SELESAI. Dipakai Storage & antar kurir. */
async function closeOrder(
  tx: Prisma.TransactionClient,
  order: { id: string; customerId: string | null; total: number; payments: { timing: string; amount: number }[] },
  body: PayBody,
  extra: Prisma.OrderUpdateInput = {},
) {
  const change = await collect(tx, order, Math.max(0, order.total - paidAmount(order.payments)), body)
  // Barang customer, kerusakan & barang branded ikut diserahkan / diinformasikan ke pelanggan.
  await tx.lostFound.updateMany({ where: { orderId: order.id, status: 'open' }, data: { status: 'claimed' } })
  await tx.damageReport.updateMany({ where: { orderId: order.id, status: 'open' }, data: { status: 'resolved' } })
  await tx.brandedItem.updateMany({ where: { orderId: order.id, status: 'open' }, data: { status: 'resolved' } })
  const updated = await tx.order.update({ where: { id: order.id }, data: { status: 'SELESAI', paymentStatus: 'LUNAS', ...extra }, include: orderInclude })
  return { updated, change }
}

const DELIVERY_STEPS = { diambil: 'Ambil barang', dikirim: 'Kirim', diterima: 'Diterima' } as const
const DELIVERY_PREV: Record<keyof typeof DELIVERY_STEPS, string | null> = { diambil: null, dikirim: 'diambil', diterima: 'dikirim' }

// POST /api/orders/:id/delivery { step, photo, method?, cashReceived? } — antar kurir, tiap langkah wajib foto.
// diambil (dari rak) → dikirim (di jalan) → diterima (di pelanggan: bayar COD, nota SELESAI).
ordersRouter.post(
  '/:id/delivery',
  requireAuth,
  validate({
    body: z.object({
      step: z.enum(['diambil', 'dikirim', 'diterima']),
      photo: z.string().regex(/^data:image\/(png|jpe?g|webp);base64,/, 'Foto wajib').max(8_000_000, 'Foto terlalu besar'),
      ...payFields,
    }),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as PayBody & { step: keyof typeof DELIVERY_STEPS; photo: string }
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { payments: true } })
    if (!order) throw ApiError.notFound('Order')
    if (!order.delivery) throw ApiError.badRequest('Nota ini tidak diantar')
    if (order.status !== 'SIAP_AMBIL') throw ApiError.badRequest('Nota belum siap / sudah selesai')
    if ((order.deliveryStage ?? null) !== DELIVERY_PREV[body.step]) {
      throw ApiError.badRequest(`Langkah "${DELIVERY_STEPS[body.step]}" belum bisa — selesaikan langkah sebelumnya dulu`)
    }
    const byName = await actorName(req)
    const { updated, change } = await prisma.$transaction(async (tx) => {
      await tx.orderPhoto.create({ data: { orderId: order.id, station: `Delivery · ${DELIVERY_STEPS[body.step]}`, photo: body.photo, byName } })
      if (body.step === 'diterima') return closeOrder(tx, order, body, { deliveryStage: 'diterima' })
      return { updated: await tx.order.update({ where: { id: order.id }, data: { deliveryStage: body.step }, include: orderInclude }), change: null }
    })
    res.json({ data: serializeOrder(updated), change })
  }),
)

// POST /api/orders/:id/settle — lunasi sisa tagihan.
ordersRouter.post(
  '/:id/settle',
  requireAuth,
  validate({ body: z.object(payFields) }),
  asyncHandler(async (req, res) => {
    // Lunasi sisa tagihan tanpa serah terima (dari beranda kasir).
    const body = req.body as PayBody
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { payments: true } })
    if (!order) throw ApiError.notFound('Order')
    if (order.status === 'BATAL') throw ApiError.badRequest('Nota sudah batal')
    const due = Math.max(0, order.total - paidAmount(order.payments))
    if (due === 0) throw ApiError.badRequest('Nota sudah lunas')
    let change: number | null = null
    const updated = await prisma.$transaction(async (tx) => {
      change = await collect(tx, order, due, body)
      return tx.order.update({ where: { id: order.id }, data: { paymentStatus: 'LUNAS' }, include: orderInclude })
    })
    res.json({ data: serializeOrder(updated), change })
  }),
)

// POST /api/orders/:id/handover — hand to customer → SELESAI, settling an open
// bill first if a payment method is provided.
ordersRouter.post(
  '/:id/handover',
  requireAuth,
  validate({
    body: z.object(payFields),
  }),
  asyncHandler(async (req, res) => {
    const body = req.body as PayBody
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { payments: true } })
    if (!order) throw ApiError.notFound('Order')
    if (order.deliveryStage === 'diambil' || order.deliveryStage === 'dikirim') {
      throw ApiError.badRequest('Cucian sedang diantar kurir — diselesaikan dari station Delivery')
    }
    const { updated, change } = await prisma.$transaction((tx) => closeOrder(tx, order, body))
    res.json({ data: serializeOrder(updated), change })
  }),
)
