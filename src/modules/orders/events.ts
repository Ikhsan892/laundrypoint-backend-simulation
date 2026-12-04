import type { PrismaClient } from '@prisma/client'

/**
 * Riwayat status & rak per nota dicatat oleh trigger Postgres, bukan kode aplikasi:
 * status diubah di banyak tempat (kasir, mesin, packing, serah terima…) dan trigger tidak bisa terlewat.
 * Dipasang ulang (idempoten) tiap server start, jadi `prisma db push` saja cukup.
 */
export async function ensureOrderEventTrigger(prisma: PrismaClient) {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION lp_order_event() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO "OrderEvent" (id, "orderId", status, "rackLabel", at)
        VALUES (gen_random_uuid()::text, NEW.id, NEW.status::text, NEW."rackLabel", now());
      ELSIF NEW.status IS DISTINCT FROM OLD.status OR NEW."rackLabel" IS DISTINCT FROM OLD."rackLabel" THEN
        INSERT INTO "OrderEvent" (id, "orderId", status, "rackLabel", at)
        VALUES (gen_random_uuid()::text, NEW.id, NEW.status::text,
                CASE WHEN NEW."rackLabel" IS DISTINCT FROM OLD."rackLabel" THEN NEW."rackLabel" END, now());
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
  `)
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS lp_order_event ON "Order"`)
  await prisma.$executeRawUnsafe(
    `CREATE TRIGGER lp_order_event AFTER INSERT OR UPDATE OF status, "rackLabel" ON "Order" FOR EACH ROW EXECUTE FUNCTION lp_order_event()`,
  )
}
