import type { Promo } from '@prisma/client'

type PromoRule = Pick<Promo, 'kind' | 'value' | 'minSpend' | 'startsAt' | 'endsAt' | 'maxUses' | 'usedCount' | 'active'>

/** Alasan promo tidak bisa dipakai (untuk ditampilkan ke kasir), atau null kalau boleh. */
export function promoProblem(promo: PromoRule | null, subtotal: number, now = new Date()): string | null {
  if (!promo) return 'Kode promo tidak ditemukan'
  if (!promo.active) return 'Promo sedang dimatikan'
  if (promo.startsAt && now < promo.startsAt) return 'Promo belum mulai'
  if (promo.endsAt && now > promo.endsAt) return 'Promo sudah berakhir'
  if (promo.maxUses != null && promo.usedCount >= promo.maxUses) return 'Kuota promo sudah habis'
  if (subtotal < promo.minSpend) return `Minimal belanja Rp${promo.minSpend.toLocaleString('id-ID')}`
  return null
}

/** Potongan rupiah dari promo, tidak pernah lebih dari subtotal. */
export function promoAmount(promo: Pick<Promo, 'kind' | 'value'>, subtotal: number): number {
  const raw = promo.kind === 'PERSEN' ? Math.round((subtotal * promo.value) / 100) : promo.value
  return Math.max(0, Math.min(raw, subtotal))
}

/** Diskon total nota = diskon member (%) + promo, dibatasi subtotal. */
export function orderDiscount(subtotal: number, memberPct: number, promo: number): number {
  return Math.min(subtotal, Math.round((subtotal * memberPct) / 100) + promo)
}
