import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../lib/prisma.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validate } from '../../middleware/validate.js'
import { employeeName } from '../../utils/actor.js'
import { asyncHandler } from '../../utils/http.js'

export const expensesRouter = Router()
expensesRouter.use(requireAuth, requireRole('OWNER'))

export const EXPENSE_CATEGORIES = ['Listrik & Air', 'Sabun & Bahan', 'Gaji', 'Sewa', 'Perbaikan', 'Lainnya'] as const

const bodySchema = z.object({
  date: z.coerce.date(),
  category: z.enum(EXPENSE_CATEGORIES),
  note: z.string().trim().max(200).optional(),
  amount: z.number().int().positive('Jumlah harus lebih dari 0'),
})

// GET /api/expenses?from=&to= — pengeluaran dalam rentang tanggal (default: bulan ini).
expensesRouter.get(
  '/',
  validate({ query: z.object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() }) }),
  asyncHandler(async (req, res) => {
    const now = new Date()
    const from = req.query.from ? new Date(req.query.from as string) : new Date(now.getFullYear(), now.getMonth(), 1)
    const to = req.query.to ? new Date(req.query.to as string) : new Date(now.getFullYear(), now.getMonth() + 1, 1)
    const data = await prisma.expense.findMany({ where: { date: { gte: from, lt: to } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] })
    res.json({ data })
  }),
)

expensesRouter.post(
  '/',
  validate({ body: bodySchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof bodySchema>
    const data = await prisma.expense.create({
      data: { ...body, createdById: req.auth!.sub, createdByName: await employeeName(req.auth!.sub) },
    })
    res.status(201).json({ data })
  }),
)

expensesRouter.patch(
  '/:id',
  validate({ body: bodySchema.partial() }),
  asyncHandler(async (req, res) => {
    res.json({ data: await prisma.expense.update({ where: { id: req.params.id }, data: req.body as Partial<z.infer<typeof bodySchema>> }) })
  }),
)

expensesRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await prisma.expense.delete({ where: { id: req.params.id } })
    res.status(204).end()
  }),
)
