import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../lib/prisma.js'
import { promoAmount, promoProblem } from '../../lib/promo.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validate } from '../../middleware/validate.js'
import { ApiError, asyncHandler } from '../../utils/http.js'

export const promosRouter = Router()
const owner = [requireAuth, requireRole('OWNER')]

const bodySchema = z.object({
  code: z
    .string()
    .trim()
    .min(3, 'Kode minimal 3 huruf')
    .max(20)
    .regex(/^[A-Za-z0-9]+$/, 'Kode hanya huruf & angka, tanpa spasi')
    .transform((s) => s.toUpperCase()),
  name: z.string().trim().min(1, 'Nama promo wajib diisi'),
  kind: z.enum(['PERSEN', 'POTONGAN']),
  value: z.number().int().positive(),
  minSpend: z.number().int().nonnegative().default(0),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
  maxUses: z.number().int().positive().nullable().optional(),
  active: z.boolean().default(true),
})

const percentOk = (b: { kind?: string; value?: number }) => b.kind !== 'PERSEN' || (b.value ?? 0) <= 100

// GET /api/promos — semua promo (Owner).
promosRouter.get(
  '/',
  ...owner,
  asyncHandler(async (_req, res) => {
    res.json({ data: await prisma.promo.findMany({ orderBy: { createdAt: 'desc' } }) })
  }),
)

// GET /api/promos/check?code=HEMAT10&subtotal=50000 — kasir cek kode sebelum bayar.
promosRouter.get(
  '/check',
  requireAuth,
  validate({ query: z.object({ code: z.string().min(1), subtotal: z.coerce.number().int().nonnegative() }) }),
  asyncHandler(async (req, res) => {
    const { code, subtotal } = req.query as unknown as { code: string; subtotal: number }
    const promo = await prisma.promo.findUnique({ where: { code: code.trim().toUpperCase() } })
    const problem = promoProblem(promo, subtotal)
    if (problem) throw ApiError.badRequest(problem)
    res.json({ data: { code: promo!.code, name: promo!.name, kind: promo!.kind, value: promo!.value, amount: promoAmount(promo!, subtotal) } })
  }),
)

// POST /api/promos
promosRouter.post(
  '/',
  ...owner,
  validate({ body: bodySchema.refine(percentOk, 'Persen maksimal 100') }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await prisma.promo.create({ data: req.body as z.infer<typeof bodySchema> }) })
  }),
)

// PATCH /api/promos/:id
promosRouter.patch(
  '/:id',
  ...owner,
  validate({ body: bodySchema.partial().refine(percentOk, 'Persen maksimal 100') }),
  asyncHandler(async (req, res) => {
    res.json({ data: await prisma.promo.update({ where: { id: req.params.id }, data: req.body as Partial<z.infer<typeof bodySchema>> }) })
  }),
)

// DELETE /api/promos/:id — nota lama tetap menyimpan kodenya (promoCode berupa teks).
promosRouter.delete(
  '/:id',
  ...owner,
  asyncHandler(async (req, res) => {
    await prisma.promo.delete({ where: { id: req.params.id } })
    res.status(204).end()
  }),
)
