import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import {
  generateShortBookingRef,
  isUniqueBookingRefError,
  isValidPublicBookingRef,
} from '../common/utils/booking-ref.util';

export async function runBookingRefBackfill(
  prisma: Pick<PrismaClient, 'customerBooking'>,
  batchSize = 100,
): Promise<{ scanned: number; updated: number; skipped: number }> {
  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let cursorId: string | undefined;

  while (true) {
    const batch = await prisma.customerBooking.findMany({
      take: batchSize,
      ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      orderBy: { createdAt: 'asc' },
      select: { id: true, bookingRef: true },
    });

    if (!batch.length) break;

    for (const row of batch) {
      scanned += 1;
      if (isValidPublicBookingRef(row.bookingRef)) {
        skipped += 1;
        continue;
      }

      let assigned = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidateRef = generateShortBookingRef();
        try {
          await prisma.customerBooking.update({
            where: { id: row.id },
            data: { bookingRef: candidateRef },
          });
          updated += 1;
          assigned = true;
          break;
        } catch (err) {
          if (isUniqueBookingRefError(err) && attempt < 4) {
            continue;
          }
          throw err;
        }
      }
      if (!assigned) {
        throw new Error(`Failed to allocate unique bookingRef for booking ${row.id}`);
      }
    }

    cursorId = batch[batch.length - 1].id;
    if (batch.length < batchSize) break;
  }

  return { scanned, updated, skipped };
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const summary = await runBookingRefBackfill(prisma);
    console.log(
      `Booking ref backfill completed: scanned=${summary.scanned}, updated=${summary.updated}, skipped=${summary.skipped}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Booking ref backfill failed:', err);
    process.exit(1);
  });
}
