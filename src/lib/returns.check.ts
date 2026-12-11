import assert from 'node:assert/strict'
import { restoreShortage, type Load } from './returns.js'

const load: Load = { putih: { items: [{ id: 'a', name: 'Kaos', emoji: '👕', qty: 3, service: 'x' }] }, hitam: { items: [] } }
const adjs = [
  { id: 'p', status: 'PENDING', changes: [{ basket: 'hitam', itemId: 'b', name: 'Celana', fromQty: 2, toQty: 1 }] },
  { id: 'a1', status: 'APPROVED', changes: [{ basket: 'putih', itemId: 'a', name: 'Kaos', fromQty: 5, toQty: 3 }] },
]

// Basket lain tidak tersentuh; yang disetujui menambah pilah lagi.
const r = restoreShortage(adjs, load, 'putih', 5)
assert.equal(r.restored, 2)
assert.deepEqual(r.touched.map((t) => [t.id, t.given]), [['a1', 2]])
assert.equal(load.putih!.items[0]!.qty, 5)

// Pending: potongan saja yang berkurang, pilah tetap.
const h = restoreShortage(adjs, load, 'hitam', 1)
assert.equal(h.restored, 1)
assert.equal(h.touched[0]!.changes[0]!.toQty, 2)
assert.equal(load.hitam!.items.length, 0)

// Tidak kurang → 0.
assert.equal(restoreShortage([], load, 'putih', 1).restored, 0)
console.log('returns ok')
