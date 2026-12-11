// Barang lebih yang dibalikin pelanggan → dikembalikan ke nota yang kurang.
// Potongan di penyesuaian (adjustment) dikurangi; yang sudah disetujui Owner ikut menambah pilah (sortedLoad) lagi.

export interface Change {
  basket: string
  itemId: string
  name: string
  emoji?: string
  fromQty: number
  toQty: number
}
export interface Adj {
  id: string
  status: string
  changes: Change[]
}
interface Item {
  id: string
  name: string
  emoji: string
  qty: number
  service: string
}
export type Load = Record<string, { items: Item[] } | undefined>

/** Mengubah `load` di tempat. `touched` = penyesuaian yang berubah + perubahan barunya. */
export function restoreShortage(adjs: Adj[], load: Load | null, basket: string, qty: number) {
  let left = qty
  const touched: { id: string; status: string; given: number; changes: Change[] }[] = []
  for (const adj of adjs) {
    let given = 0
    const changes = adj.changes.map((c) => {
      const give = c.basket === basket ? Math.min(left, c.fromQty - c.toQty) : 0
      if (give <= 0) return c
      left -= give
      given += give
      const items = adj.status === 'APPROVED' ? load?.[basket]?.items : undefined
      if (items) {
        const item = items.find((i) => i.id === c.itemId)
        if (item) item.qty += give
        else items.push({ id: c.itemId, name: c.name, emoji: c.emoji ?? '👕', qty: give, service: '' })
      }
      return { ...c, toQty: c.toQty + give }
    })
    if (given > 0) touched.push({ id: adj.id, status: adj.status, given, changes })
  }
  return { restored: qty - left, touched }
}
