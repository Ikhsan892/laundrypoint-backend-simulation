// Cek logika promo: `npx tsx src/lib/promo.check.ts` (tanpa DB).
import assert from 'node:assert/strict'
import { orderDiscount, promoAmount, promoProblem } from './promo.js'

const base = { kind: 'PERSEN', value: 10, minSpend: 0, startsAt: null, endsAt: null, maxUses: null, usedCount: 0, active: true }
const now = new Date('2026-12-04T10:00:00Z')

assert.equal(promoProblem(base, 50_000, now), null)
assert.equal(promoProblem(null, 50_000, now), 'Kode promo tidak ditemukan')
assert.equal(promoProblem({ ...base, active: false }, 50_000, now), 'Promo sedang dimatikan')
assert.equal(promoProblem({ ...base, startsAt: new Date('2026-12-05') }, 50_000, now), 'Promo belum mulai')
assert.equal(promoProblem({ ...base, endsAt: new Date('2026-12-01') }, 50_000, now), 'Promo sudah berakhir')
assert.equal(promoProblem({ ...base, maxUses: 3, usedCount: 3 }, 50_000, now), 'Kuota promo sudah habis')
assert.match(promoProblem({ ...base, minSpend: 60_000 }, 50_000, now)!, /Minimal belanja/)

assert.equal(promoAmount({ kind: 'PERSEN', value: 10 }, 45_500), 4_550)
assert.equal(promoAmount({ kind: 'POTONGAN', value: 10_000 }, 45_500), 10_000)
assert.equal(promoAmount({ kind: 'POTONGAN', value: 10_000 }, 6_000), 6_000) // tidak minus

assert.equal(orderDiscount(100_000, 5, 10_000), 15_000) // member 5% + promo
assert.equal(orderDiscount(8_000, 50, 10_000), 8_000) // dibatasi subtotal

console.log('promo ok')
