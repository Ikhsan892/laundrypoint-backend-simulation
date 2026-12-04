import assert from 'node:assert/strict'
import { finishAt, pickDay, startOfTodayWIB, sumLoad } from './quota.js'

assert.deepEqual(
  sumLoad([
    { qty: 5.25, unit: 'kg', pkg: 'reguler' },
    { qty: 2, unit: 'pcs', pkg: 'sameday' },
    { qty: 1, unit: 'm', pkg: 'sameday' },
    { qty: 9, unit: 'kg', pkg: null },
  ]),
  { reguler: { kg: 5.3, pcs: 0 }, sameday: { kg: 0, pcs: 3 } },
)
// 4 Des 20.00 UTC = 5 Des 03.00 WIB → hari ini mulai 4 Des 17.00 UTC
assert.equal(startOfTodayWIB(new Date('2026-12-04T20:00:00Z')).toISOString(), '2026-12-04T17:00:00.000Z')
// Jadwal: hari ini penuh → besok; nota raksasa → hari kosong pertama.
const q = { kg: 100, pcs: 10 }
assert.equal(pickDay({ kg: 5, pcs: 0 }, q, [{ kg: 98, pcs: 0 }, { kg: 10, pcs: 0 }]), 1)
assert.equal(pickDay({ kg: 5, pcs: 1 }, q, [{ kg: 0, pcs: 10 }, { kg: 0, pcs: 0 }]), 1)
assert.equal(pickDay({ kg: 2, pcs: 0 }, q, [{ kg: 98, pcs: 0 }]), 0)
assert.equal(pickDay({ kg: 150, pcs: 0 }, q, [{ kg: 1, pcs: 0 }, { kg: 0, pcs: 0 }]), 1)
assert.equal(pickDay({ kg: 5, pcs: 0 }, q, [{ kg: 99, pcs: 0 }]), 1) // di luar horizon
const now = new Date('2026-12-04T03:00:00Z') // 10.00 WIB
const tomorrow = new Date('2026-12-04T17:00:00Z') // 5 Des 00.00 WIB
assert.equal(finishAt('sameday', 0, tomorrow, now, 0).toISOString(), '2026-12-04T07:00:00.000Z')
assert.equal(finishAt('sameday', 1, tomorrow, now, 0).toISOString(), '2026-12-05T05:00:00.000Z') // 5 Des 12.00
assert.equal(finishAt('reguler', 0, tomorrow, now, 0).toISOString(), '2026-12-06T03:00:00.000Z')
assert.equal(finishAt('reguler', 1, tomorrow, now, 3).toISOString(), '2026-12-08T05:00:00.000Z')
console.log('quota ok')
