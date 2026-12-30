import { z } from 'zod';
import { body, route } from '@/lib/api';
import { bulkReviewCorrections } from '@/lib/services/corrections';

export const POST = route({ perm: 'correction.review', rate: { key: 'bulkcorr', limit: 30, windowMs: 600_000 } }, async ({ req, actor }) => bulkReviewCorrections(actor, await body(req, z.unknown())));
