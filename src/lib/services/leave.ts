import { z } from 'zod';
import { clampPage, listSchema, pickPer } from '../list';
import type { Prisma } from '@/generated/prisma/client';
import { prisma } from '../db';
import { audit, diff } from '../audit';
import { assertCan, can, employeeScopeWhere, getEmployeeInScope, scopeOf, type Actor } from '../auth/actor';
import { conflict, forbidden, notFound, unprocessable } from '../errors';
import { getSettings } from '../settings';
import { addDays, dateRange, fmtTglPendek, fromDbDate, isValidDate, monthBounds, toDbDate, todayIn } from '../time';
import { loadPlanContext } from '../attendance/plan';
import { rebuildRange } from '../attendance/record';
import { notifyEmployee, notifyPermission, notifyUsers } from './notifications';

async function assertModuleOn() {
  if (!(await getSettings())['modules.leave']) throw forbidden('Modul cuti dan izin sedang dinonaktifkan.');
}

// Jenis cuti/izin
export const leaveTypeInput = z.object({
  code: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9_-]+$/, 'Hanya huruf/angka'),
  name: z.string().trim().min(2).max(100),
  attendanceStatus: z.enum(['CUTI', 'IZIN', 'SAKIT', 'DINAS_LUAR']),
  usesBalance: z.boolean(),
  defaultAnnualQuota: z.coerce.number().int().min(0).max(366).nullable().optional(),
  maxCarryOver: z.coerce.number().int().min(0).max(366).default(0),
  eligibleEmploymentStatuses: z.array(z.string().trim().min(1).max(50)).default([]),
  maxDaysPerRequest: z.coerce.number().int().min(1).max(366).nullable().optional(),
  minNoticeDays: z.coerce.number().int().min(0).max(90).default(0),
  approvalLevels: z.coerce.number().int().min(1).max(2),
  countWorkdaysOnly: z.boolean(),
  allowAttachment: z.boolean(),
  isActive: z.boolean().default(true),
});

export const listLeaveTypes = (includeInactive = false) =>
  prisma.leaveType.findMany({ where: includeInactive ? {} : { isActive: true }, orderBy: { name: 'asc' } });

export async function saveLeaveType(actor: Actor, id: string | null, raw: unknown) {
  assertCan(actor, 'leave.manage');
  const v = leaveTypeInput.parse(raw);
  const data = { ...v, defaultAnnualQuota: v.defaultAnnualQuota ?? null, maxDaysPerRequest: v.maxDaysPerRequest ?? null };
  if (!id) {
    if (await prisma.leaveType.findUnique({ where: { code: v.code } })) throw conflict('Kode sudah dipakai.', { code: 'Sudah dipakai' });
    const t = await prisma.leaveType.create({ data });
    await audit(actor, { action: 'leave_type.create', entityType: 'LeaveType', entityId: t.id, after: data });
    return t;
  }
  const cur = await prisma.leaveType.findUnique({ where: { id } });
  if (!cur) throw notFound();
  const d = diff(cur as unknown as Record<string, unknown>, data);
  const t = await prisma.leaveType.update({ where: { id }, data });
  if (d.changed) await audit(actor, { action: 'leave_type.update', entityType: 'LeaveType', entityId: id, before: d.before, after: d.after });
  return t;
}

// Saldo
/** Saldo per jenis yang memakai saldo: hak, terpakai (disetujui), dipesan (menunggu), sisa. */
export async function balancesFor(employeeId: string, year: number) {
  const types = await prisma.leaveType.findMany({ where: { usesBalance: true, isActive: true } });
  const balances = await prisma.leaveBalance.findMany({ where: { employeeId, year } });
  const reqs = await prisma.leaveRequest.findMany({
    where: { employeeId, status: { in: ['APPROVED', 'PENDING'] }, leaveType: { usesBalance: true }, startDate: { gte: toDbDate(`${year}-01-01`), lte: toDbDate(`${year}-12-31`) } },
    select: { leaveTypeId: true, days: true, status: true },
  });
  return types.map((t) => {
    const b = balances.find((x) => x.leaveTypeId === t.id);
    const entitled = b ? b.entitled + b.carriedOver + b.adjustment : 0;
    const used = reqs.filter((r) => r.leaveTypeId === t.id && r.status === 'APPROVED').reduce((n, r) => n + r.days, 0);
    const reserved = reqs.filter((r) => r.leaveTypeId === t.id && r.status === 'PENDING').reduce((n, r) => n + r.days, 0);
    return { leaveType: t, balanceId: b?.id ?? null, configured: !!b, entitled, base: b?.entitled ?? 0, carriedOver: b?.carriedOver ?? 0, adjustment: b?.adjustment ?? 0, used, reserved, remaining: entitled - used - reserved };
  });
}

export const balanceInput = z.object({
  employeeId: z.string().uuid(),
  leaveTypeId: z.string().uuid(),
  year: z.coerce.number().int().min(2000).max(2100),
  entitled: z.coerce.number().int().min(0).max(366),
  carriedOver: z.coerce.number().int().min(0).max(366),
  adjustment: z.coerce.number().int().min(-366).max(366),
  note: z.string().trim().max(300).optional().nullable(),
});

export async function setBalance(actor: Actor, raw: unknown) {
  assertCan(actor, 'leave.manage');
  const v = balanceInput.parse(raw);
  await getEmployeeInScope(actor, 'leave.manage', v.employeeId);
  const key = { employeeId_leaveTypeId_year: { employeeId: v.employeeId, leaveTypeId: v.leaveTypeId, year: v.year } };
  const before = await prisma.leaveBalance.findUnique({ where: key });
  const b = await prisma.leaveBalance.upsert({ where: key, update: { entitled: v.entitled, carriedOver: v.carriedOver, adjustment: v.adjustment, note: v.note ?? null }, create: { ...v, note: v.note ?? null } });
  await audit(actor, { action: 'leave_balance.set', entityType: 'LeaveBalance', entityId: b.id, before, after: v });
  return b;
}

/**
 * Sisa hak tahun lalu yang dibawa ke tahun ini: hak tahun lalu (termasuk bawaan dan penyesuaian) dikurangi
 * cuti disetujui, tidak kurang dari 0 dan tidak lebih dari batas jenis cuti.
 */
export function carryOverOf(prev: { entitled: number; carriedOver: number; adjustment: number } | undefined, usedDays: number, max: number) {
  if (!prev || max <= 0) return 0;
  return Math.min(max, Math.max(0, prev.entitled + prev.carriedOver + prev.adjustment - usedDays));
}

/**
 * Buat saldo tahun tertentu dari kuota bawaan jenis cuti untuk pegawai yang memenuhi syarat.
 * Jenis cuti dengan batas bawa-sisa menambahkan sisa tahun lalu (maksimal batas itu) ke hak tahun ini.
 * Saldo yang sudah ada tidak diubah, kecuali sisa tahun lalunya masih 0 dan belum diatur manual.
 */
export async function generateBalances(actor: Actor, year: number) {
  assertCan(actor, 'leave.manage');
  const types = await prisma.leaveType.findMany({ where: { usesBalance: true, isActive: true, defaultAnnualQuota: { not: null } } });
  const emps = await prisma.employee.findMany({ where: { AND: [{ deletedAt: null, isActive: true }, employeeScopeWhere(actor, 'leave.manage')] }, select: { id: true, employmentStatus: true } });
  const prevBalances = await prisma.leaveBalance.findMany({ where: { year: year - 1, leaveTypeId: { in: types.map((t) => t.id) } } });
  const used = await prisma.leaveRequest.groupBy({
    by: ['employeeId', 'leaveTypeId'],
    where: { status: 'APPROVED', leaveTypeId: { in: types.map((t) => t.id) }, startDate: { gte: toDbDate(`${year - 1}-01-01`), lte: toDbDate(`${year - 1}-12-31`) } },
    _sum: { days: true },
  });
  const usedOf = new Map(used.map((u) => [`${u.employeeId}:${u.leaveTypeId}`, u._sum.days ?? 0]));
  const prevOf = new Map(prevBalances.map((b) => [`${b.employeeId}:${b.leaveTypeId}`, b]));
  const existing = await prisma.leaveBalance.findMany({ where: { year, leaveTypeId: { in: types.map((t) => t.id) } }, select: { id: true, employeeId: true, leaveTypeId: true, carriedOver: true, note: true } });
  const existingOf = new Map(existing.map((b) => [`${b.employeeId}:${b.leaveTypeId}`, b]));
  let created = 0;
  let carried = 0;
  for (const t of types) {
    for (const e of emps) {
      if (t.eligibleEmploymentStatuses.length && !t.eligibleEmploymentStatuses.includes(e.employmentStatus ?? '')) continue;
      const k = `${e.id}:${t.id}`;
      const carry = carryOverOf(prevOf.get(k), usedOf.get(k) ?? 0, t.maxCarryOver);
      const cur = existingOf.get(k);
      if (!cur) {
        await prisma.leaveBalance.create({ data: { employeeId: e.id, leaveTypeId: t.id, year, entitled: t.defaultAnnualQuota!, carriedOver: carry } });
        created += 1;
        if (carry) carried += 1;
      } else if (cur.carriedOver === 0 && !cur.note && carry > 0) {
        await prisma.leaveBalance.update({ where: { id: cur.id }, data: { carriedOver: carry } });
        carried += 1;
      }
    }
  }
  await audit(actor, { action: 'leave_balance.generate', entityType: 'LeaveBalance', meta: { year, created, carried } });
  return { created, carried };
}

// Pengajuan
export const requestInput = z.object({
  leaveTypeId: z.string().uuid('Pilih jenis cuti/izin'),
  startDate: z.string().refine(isValidDate, 'Tanggal tidak valid'),
  endDate: z.string().refine(isValidDate, 'Tanggal tidak valid'),
  reason: z.string().trim().min(5, 'Alasan minimal 5 karakter').max(1000),
}).refine((v) => v.endDate >= v.startDate, { message: 'Tanggal selesai harus sama atau setelah tanggal mulai', path: ['endDate'] });

/** Jumlah hari yang dihitung: hari kerja terjadwal atau hari kalender. */
export async function countLeaveDays(employeeId: string, from: string, to: string, workdaysOnly: boolean) {
  const days = dateRange(from, to);
  if (!workdaysOnly) return days.length;
  const ctx = await loadPlanContext([employeeId], from, to);
  return days.filter((d) => {
    const p = ctx.planFor(employeeId, d);
    return !p.isOffDay && (p.schedule || p.source === 'TANPA_JADWAL');
  }).length;
}

export async function requestLeave(actor: Actor, raw: unknown, attachmentPath: string | null) {
  await assertModuleOn();
  if (!can(actor, 'leave.request') || !actor.employeeId) throw forbidden();
  const v = requestInput.parse(raw);
  const emp = await prisma.employee.findUniqueOrThrow({ where: { id: actor.employeeId }, include: { supervisor: { include: { user: true } } } });
  const type = await prisma.leaveType.findFirst({ where: { id: v.leaveTypeId, isActive: true } });
  if (!type) throw unprocessable('Jenis cuti/izin tidak tersedia.', { leaveTypeId: 'Pilih jenis lain' });
  if (type.eligibleEmploymentStatuses.length && !type.eligibleEmploymentStatuses.includes(emp.employmentStatus ?? '')) {
    throw unprocessable(`${type.name} tidak berlaku untuk status kepegawaian Anda.`, { leaveTypeId: 'Tidak memenuhi syarat' });
  }
  if (attachmentPath && !type.allowAttachment) throw unprocessable('Jenis ini tidak menerima lampiran.');
  const today = todayIn((await getSettings())['org.timezone']);
  if (type.minNoticeDays && v.startDate < addDays(today, type.minNoticeDays)) {
    throw unprocessable(`${type.name} diajukan paling lambat ${type.minNoticeDays} hari sebelumnya.`, { startDate: `Minimal ${addDays(today, type.minNoticeDays)}` });
  }
  const days = await countLeaveDays(emp.id, v.startDate, v.endDate, type.countWorkdaysOnly);
  if (days < 1) throw unprocessable('Rentang tanggal tidak berisi hari kerja.', { endDate: 'Tidak ada hari kerja' });
  if (type.maxDaysPerRequest && days > type.maxDaysPerRequest) throw unprocessable(`Maksimal ${type.maxDaysPerRequest} hari per pengajuan.`, { endDate: 'Terlalu panjang' });
  const overlap = await prisma.leaveRequest.findFirst({ where: { employeeId: emp.id, status: { in: ['PENDING', 'APPROVED'] }, startDate: { lte: toDbDate(v.endDate) }, endDate: { gte: toDbDate(v.startDate) } } });
  if (overlap) throw conflict('Tanggal tersebut bertabrakan dengan pengajuan lain yang menunggu atau disetujui.');
  if (type.usesBalance) {
    const year = Number(v.startDate.slice(0, 4));
    if (v.endDate.slice(0, 4) !== v.startDate.slice(0, 4)) throw unprocessable('Pengajuan yang memakai saldo tidak boleh melewati pergantian tahun. Ajukan terpisah per tahun.');
    const bal = (await balancesFor(emp.id, year)).find((b) => b.leaveType.id === type.id);
    if (!bal?.configured) throw unprocessable(`Saldo ${type.name} tahun ${year} belum diatur. Hubungi admin kepegawaian.`);
    if (bal.remaining < days) throw unprocessable(`Sisa saldo ${type.name} ${bal.remaining} hari, pengajuan ${days} hari.`);
  }
  const supervisorUser = emp.supervisor?.user && emp.supervisor.user.isActive ? emp.supervisor.user : null;
  const req = await prisma.leaveRequest.create({
    data: {
      employeeId: emp.id, leaveTypeId: type.id, startDate: toDbDate(v.startDate), endDate: toDbDate(v.endDate), days, reason: v.reason, attachmentPath, requestedById: actor.userId,
      approvals: {
        create: [
          { level: 1, approverKind: 'ATASAN', approverUserId: supervisorUser?.id ?? null },
          ...(type.approvalLevels >= 2 ? [{ level: 2, approverKind: 'ADMIN_KEPEGAWAIAN' }] : []),
        ],
      },
    },
  });
  await audit(actor, { action: 'leave.request', entityType: 'LeaveRequest', entityId: req.id, after: { ...v, days, type: type.code } });
  const n = { type: 'leave_pending', title: `${type.name} dari ${emp.fullName}`, body: `${fmtTglPendek(v.startDate)} sampai ${fmtTglPendek(v.endDate)} (${days} hari)`, link: `/cuti/${req.id}` };
  if (supervisorUser) await notifyUsers([supervisorUser.id], n);
  else await notifyPermission('leave.approve', emp.unitId, n, actor.userId);
  return req;
}

/** Filter persetujuan yang sedang menunggu tindakan pengguna ini. */
export async function pendingLeaveApprovalWhere(actor: Actor): Promise<Prisma.LeaveApprovalWhereInput> {
  const or: Prisma.LeaveApprovalWhereInput[] = [{ approverKind: 'ATASAN', approverUserId: actor.userId }];
  const ap = scopeOf(actor, 'leave.approve');
  if (ap) or.push({ approverKind: 'ATASAN', approverUserId: null, request: { employee: ap.all ? {} : { unitId: { in: ap.unitIds } } } });
  const mg = scopeOf(actor, 'leave.manage');
  if (mg) or.push({ approverKind: 'ADMIN_KEPEGAWAIAN', request: { employee: mg.all ? {} : { unitId: { in: mg.unitIds } } } });
  return {
    decision: 'PENDING',
    request: { status: 'PENDING', ...(actor.employeeId ? { NOT: { employeeId: actor.employeeId } } : {}) },
    // Hanya tingkat yang sedang berjalan (tingkat 2 menunggu sampai tingkat 1 disetujui).
    AND: [{ OR: or }, { OR: [{ level: 1, request: { currentLevel: 1 } }, { level: 2, request: { currentLevel: 2 } }] }],
  };
}

async function currentApprovalFor(actor: Actor, requestId: string) {
  const req = await prisma.leaveRequest.findUnique({ where: { id: requestId }, include: { approvals: true, leaveType: true, employee: true } });
  if (!req) throw notFound('Pengajuan tidak ditemukan.');
  const current = req.approvals.find((a) => a.level === req.currentLevel && a.decision === 'PENDING');
  if (!current || req.status !== 'PENDING') return { req, current: null };
  const ok = await prisma.leaveApproval.count({ where: { id: current.id, ...(await pendingLeaveApprovalWhere(actor)) } });
  return { req, current: ok ? current : null };
}

export async function decideLeave(actor: Actor, requestId: string, raw: unknown) {
  await assertModuleOn();
  const v = z.object({ approve: z.boolean(), note: z.string().trim().max(1000).optional().nullable() }).parse(raw);
  const { req, current } = await currentApprovalFor(actor, requestId);
  if (!current) throw forbidden('Pengajuan ini tidak sedang menunggu persetujuan Anda.');
  if (!v.approve && !v.note) throw unprocessable('Tuliskan alasan penolakan.', { note: 'Wajib diisi saat menolak' });
  const last = req.approvals.every((a) => a.level <= current.level);
  await prisma.$transaction(async (tx) => {
    const done = await tx.leaveApproval.updateMany({ where: { id: current.id, decision: 'PENDING' }, data: { decision: v.approve ? 'APPROVED' : 'REJECTED', decidedById: actor.userId, decidedAt: new Date(), note: v.note ?? null } });
    if (!done.count) throw conflict('Pengajuan ini sudah diputuskan.');
    if (!v.approve) await tx.leaveRequest.update({ where: { id: req.id }, data: { status: 'REJECTED' } });
    else if (last) await tx.leaveRequest.update({ where: { id: req.id }, data: { status: 'APPROVED' } });
    else await tx.leaveRequest.update({ where: { id: req.id }, data: { currentLevel: current.level + 1 } });
    await audit(actor, { action: v.approve ? 'leave.approve' : 'leave.reject', entityType: 'LeaveRequest', entityId: req.id, meta: { level: current.level, note: v.note } }, tx);
  });
  const period = `${fmtTglPendek(fromDbDate(req.startDate))} sampai ${fmtTglPendek(fromDbDate(req.endDate))}`;
  if (!v.approve) {
    await notifyUsers([req.requestedById], { type: 'leave', title: `${req.leaveType.name} ditolak`, body: v.note ?? period, link: `/cuti/${req.id}` });
  } else if (last) {
    await rebuildRange([req.employeeId], fromDbDate(req.startDate), fromDbDate(req.endDate));
    await notifyUsers([req.requestedById], { type: 'leave', title: `${req.leaveType.name} disetujui`, body: period, link: `/cuti/${req.id}` });
  } else {
    await notifyPermission('leave.manage', req.employee.unitId, { type: 'leave_pending', title: `${req.leaveType.name} ${req.employee.fullName} menunggu persetujuan kepegawaian`, body: period, link: `/cuti/${req.id}` }, actor.userId);
  }
}

export const bulkLeaveDecisionInput = z.object({
  ids: z.array(z.string().uuid()).min(1, 'Pilih minimal satu pengajuan').max(100, 'Maksimal 100 pengajuan sekali proses'),
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional().nullable(),
});

/**
 * Setujui atau tolak banyak pengajuan cuti/izin sekaligus pada tahap yang sedang menunggu Anda. Tiap pengajuan
 * diputuskan seperti keputusan satuan; yang bukan giliran Anda atau sudah diputuskan dilewati beserta alasannya.
 */
export async function bulkDecideLeave(actor: Actor, raw: unknown) {
  const v = bulkLeaveDecisionInput.parse(raw);
  if (!v.approve && !v.note) throw unprocessable('Tuliskan alasan penolakan.', { note: 'Wajib diisi saat menolak' });
  const ids = [...new Set(v.ids)];
  const rows = await prisma.leaveRequest.findMany({ where: { id: { in: ids } }, select: { id: true, employee: { select: { fullName: true } }, leaveType: { select: { name: true } } } });
  const label = new Map(rows.map((r) => [r.id, `${r.employee.fullName}, ${r.leaveType.name}`]));
  const out: { done: number; skipped: { name: string; reason: string }[] } = { done: 0, skipped: [] };
  for (const id of ids) {
    try {
      await decideLeave(actor, id, { approve: v.approve, note: v.note ?? null });
      out.done += 1;
    } catch (err) {
      out.skipped.push({ name: label.get(id) ?? 'Pengajuan', reason: (err as Error).message });
    }
  }
  await audit(actor, { action: v.approve ? 'leave.bulk_approve' : 'leave.bulk_reject', entityType: 'LeaveRequest', meta: { requested: ids.length, done: out.done, skipped: out.skipped.length } });
  return out;
}

export async function cancelLeave(actor: Actor, requestId: string, reason: string) {
  const req = await prisma.leaveRequest.findUnique({ where: { id: requestId }, include: { leaveType: true } });
  if (!req) throw notFound('Pengajuan tidak ditemukan.');
  const own = req.requestedById === actor.userId;
  const manager = !own && can(actor, 'leave.manage');
  if (manager) await getEmployeeInScope(actor, 'leave.manage', req.employeeId);
  if (!own && !manager) throw notFound('Pengajuan tidak ditemukan.');
  if (!['PENDING', 'APPROVED'].includes(req.status)) throw conflict('Pengajuan ini tidak bisa dibatalkan.');
  const today = todayIn((await getSettings())['org.timezone']);
  // Pegawai hanya bisa membatalkan cuti disetujui yang belum dimulai; admin kepegawaian kapan saja.
  if (own && req.status === 'APPROVED' && fromDbDate(req.startDate) <= today) throw conflict('Cuti yang sudah berjalan hanya bisa dibatalkan admin kepegawaian.');
  if (!reason || reason.trim().length < 3) throw unprocessable('Tuliskan alasan pembatalan.', { reason: 'Wajib diisi' });
  await prisma.leaveRequest.update({ where: { id: requestId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason.trim() } });
  await audit(actor, { action: 'leave.cancel', entityType: 'LeaveRequest', entityId: requestId, before: { status: req.status }, meta: { reason } });
  if (req.status === 'APPROVED') await rebuildRange([req.employeeId], fromDbDate(req.startDate), fromDbDate(req.endDate));
  if (!own) await notifyEmployee(req.employeeId, { type: 'leave', title: `${req.leaveType.name} dibatalkan admin`, body: reason, link: `/cuti/${req.id}` });
}

export const leaveQuery = z.object({
  view: z.enum(['saya', 'persetujuan', 'semua']).default('saya'),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL']).catch('ALL').default('ALL'),
  typeId: z.string().uuid().optional().or(z.literal('')).catch(undefined).transform((v) => v || undefined),
  q: z.string().trim().max(100).optional().or(z.literal('')).transform((v) => v || undefined),
  from: z.string().refine(isValidDate).optional().catch(undefined),
  to: z.string().refine(isValidDate).optional().catch(undefined),
}).and(listSchema(['diajukan', 'mulai', 'nama', 'lama', 'status'] as const, { sort: 'diajukan', dir: 'desc' }));

const LEAVE_ORDER: Record<string, (d: 'asc' | 'desc') => Prisma.LeaveRequestOrderByWithRelationInput[]> = {
  diajukan: (d) => [{ createdAt: d }, { id: 'asc' }],
  mulai: (d) => [{ startDate: d }, { id: 'asc' }],
  nama: (d) => [{ employee: { fullName: d } }, { startDate: 'desc' }, { id: 'asc' }],
  lama: (d) => [{ days: d }, { startDate: 'desc' }, { id: 'asc' }],
  status: (d) => [{ status: d }, { createdAt: 'desc' }, { id: 'asc' }],
};

export async function listLeave(actor: Actor, raw: unknown) {
  const q = leaveQuery.parse(raw);
  let where: Prisma.LeaveRequestWhereInput;
  if (q.view === 'persetujuan') {
    const ids = (await prisma.leaveApproval.findMany({ where: await pendingLeaveApprovalWhere(actor), select: { leaveRequestId: true, level: true, request: { select: { currentLevel: true } } } }))
      .filter((a) => a.level === a.request.currentLevel).map((a) => a.leaveRequestId);
    where = { id: { in: ids } };
  } else if (q.view === 'semua') {
    if (!can(actor, 'leave.manage') && !can(actor, 'leave.approve')) throw forbidden();
    where = { employee: employeeScopeWhere(actor, can(actor, 'leave.manage') ? 'leave.manage' : 'leave.approve') };
    if (q.status !== 'ALL') where = { ...where, status: q.status };
  } else {
    if (!actor.employeeId) return { total: 0, page: 1, pageSize: q.per, sort: q.sort, dir: q.dir, rows: [] };
    where = { employeeId: actor.employeeId };
    if (q.status !== 'ALL') where = { ...where, status: q.status };
  }
  const and: Prisma.LeaveRequestWhereInput[] = [where];
  if (q.typeId) and.push({ leaveTypeId: q.typeId });
  // Rentang tanggal: pengajuan yang beririsan dengan rentang.
  if (q.from) and.push({ endDate: { gte: toDbDate(q.from) } });
  if (q.to) and.push({ startDate: { lte: toDbDate(q.to) } });
  if (q.q) and.push({ employee: { OR: [{ fullName: { contains: q.q, mode: 'insensitive' } }, { employeeNumber: { contains: q.q } }] } });
  where = { AND: and };
  const size = q.per;
  const total = await prisma.leaveRequest.count({ where });
  const page = clampPage(q.page, size, total);
  const rows = await prisma.leaveRequest.findMany({ where, include: { leaveType: true, employee: { select: { id: true, fullName: true, employeeNumber: true, unit: { select: { name: true } } } }, approvals: { orderBy: { level: 'asc' } } }, orderBy: LEAVE_ORDER[q.sort](q.dir), skip: (page - 1) * size, take: size });
  return { total, page, pageSize: size, sort: q.sort, dir: q.dir, rows };
}

export async function getLeave(actor: Actor, id: string) {
  const req = await prisma.leaveRequest.findUnique({ where: { id }, include: { leaveType: true, employee: { include: { unit: true } }, approvals: { orderBy: { level: 'asc' } } } });
  if (!req) throw notFound('Pengajuan tidak ditemukan.');
  const own = req.employeeId === actor.employeeId || req.requestedById === actor.userId;
  const { current } = await currentApprovalFor(actor, id);
  if (!own && !current) await getEmployeeInScope(actor, can(actor, 'leave.manage') ? 'leave.manage' : 'leave.approve', req.employeeId);
  const userIds = req.approvals.flatMap((a) => [a.decidedById, a.approverUserId]).filter(Boolean) as string[];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true, employee: { select: { fullName: true } } } });
  const name = (uid?: string | null) => { const u = users.find((x) => x.id === uid); return u ? u.employee?.fullName ?? u.username : null; };
  const today = todayIn((await getSettings())['org.timezone']);
  return {
    ...req,
    approvals: req.approvals.map((a) => ({ ...a, decidedByName: name(a.decidedById), approverName: name(a.approverUserId) })),
    canDecide: !!current,
    canCancel: (own && (req.status === 'PENDING' || (req.status === 'APPROVED' && fromDbDate(req.startDate) > today))) || (!own && can(actor, 'leave.manage') && ['PENDING', 'APPROVED'].includes(req.status)),
  };
}

/** Kalender cuti: pengajuan disetujui dan menunggu yang beririsan dengan bulan tertentu. */
export async function leaveCalendar(actor: Actor, month: string, unitId?: string) {
  const perm = can(actor, 'leave.manage') ? 'leave.manage' : can(actor, 'leave.approve') ? 'leave.approve' : null;
  const { from, to } = monthBounds(month);
  const where: Prisma.LeaveRequestWhereInput = {
    status: { in: ['APPROVED', 'PENDING'] }, startDate: { lte: toDbDate(to) }, endDate: { gte: toDbDate(from) },
    employee: perm ? { AND: [employeeScopeWhere(actor, perm), unitId ? { unitId } : {}] } : { id: actor.employeeId ?? '00000000-0000-0000-0000-000000000000' },
  };
  return prisma.leaveRequest.findMany({ where, include: { leaveType: true, employee: { select: { id: true, fullName: true } } }, orderBy: { startDate: 'asc' } });
}

/** Tabel saldo seluruh pegawai dalam cakupan untuk satu tahun (satu kali query per tabel). */
export async function balanceTable(actor: Actor, year: number, opts: { unitId?: string; q?: string; page?: number; per?: number; sort?: string; dir?: 'asc' | 'desc' } = {}) {
  assertCan(actor, 'leave.manage');
  const where: Prisma.EmployeeWhereInput = {
    AND: [
      { deletedAt: null, isActive: true },
      employeeScopeWhere(actor, 'leave.manage'),
      opts.unitId ? { unitId: opts.unitId } : {},
      opts.q ? { OR: [{ fullName: { contains: opts.q, mode: 'insensitive' } }, { employeeNumber: { contains: opts.q } }] } : {},
    ],
  };
  const size = pickPer(opts.per);
  const sort: 'nama' | 'unit' = opts.sort === 'unit' ? 'unit' : 'nama';
  const dir: 'asc' | 'desc' = opts.dir === 'desc' ? 'desc' : 'asc';
  const total = await prisma.employee.count({ where });
  const page = clampPage(Math.max(1, opts.page ?? 1), size, total);
  const [employees, types] = await Promise.all([
    prisma.employee.findMany({ where, select: { id: true, fullName: true, employeeNumber: true, unit: { select: { name: true } } }, orderBy: sort === 'unit' ? [{ unit: { name: dir } }, { fullName: 'asc' }] : [{ fullName: dir }], skip: (page - 1) * size, take: size }),
    prisma.leaveType.findMany({ where: { usesBalance: true, isActive: true }, orderBy: { name: 'asc' } }),
  ]);
  const ids = employees.map((e) => e.id);
  const [balances, used] = await Promise.all([
    prisma.leaveBalance.findMany({ where: { employeeId: { in: ids }, year } }),
    prisma.leaveRequest.groupBy({
      by: ['employeeId', 'leaveTypeId', 'status'],
      where: { employeeId: { in: ids }, status: { in: ['APPROVED', 'PENDING'] }, leaveType: { usesBalance: true }, startDate: { gte: toDbDate(`${year}-01-01`), lte: toDbDate(`${year}-12-31`) } },
      _sum: { days: true },
    }),
  ]);
  const usedMap = new Map(used.map((u) => [`${u.employeeId}:${u.leaveTypeId}:${u.status}`, u._sum.days ?? 0]));
  const balMap = new Map(balances.map((b) => [`${b.employeeId}:${b.leaveTypeId}`, b]));
  const sum = (e: string, t: string, s: string) => usedMap.get(`${e}:${t}:${s}`) ?? 0;
  return {
    total, page, pageSize: size, sort, dir, types,
    rows: employees.map((e) => ({
      employee: e,
      cells: types.map((t) => {
        const b = balMap.get(`${e.id}:${t.id}`);
        const entitled = b ? b.entitled + b.carriedOver + b.adjustment : 0;
        const u = sum(e.id, t.id, 'APPROVED');
        const r = sum(e.id, t.id, 'PENDING');
        return { leaveTypeId: t.id, configured: !!b, base: b?.entitled ?? 0, carriedOver: b?.carriedOver ?? 0, adjustment: b?.adjustment ?? 0, note: b?.note ?? null, entitled, used: u, reserved: r, remaining: entitled - u - r };
      }),
    })),
  };
}
