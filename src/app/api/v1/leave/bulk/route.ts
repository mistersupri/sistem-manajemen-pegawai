import { z } from 'zod';
import { body, route } from '@/lib/api';
import { bulkDecideLeave } from '@/lib/services/leave';

export const POST = route({ perm: ['leave.approve', 'leave.manage'], rate: { key: 'bulkleave', limit: 30, windowMs: 600_000 } }, async ({ req, actor }) => bulkDecideLeave(actor, await body(req, z.unknown())));
