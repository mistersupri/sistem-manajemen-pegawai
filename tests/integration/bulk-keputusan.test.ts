// Keputusan massal untuk koreksi absensi dan cuti/izin. Data fiktif.
import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { systemActor } from '@/lib/auth/system';
import { bulkReviewCorrections, requestCorrection } from '@/lib/services/corrections';
import { bulkDecideLeave, requestLeave, saveLeaveType, setBalance } from '@/lib/services/leave';
import { addDays, weekdayOf } from '@/lib/time';
import { actorOf, pastWorkday, seedFixture } from './helpers';

let f: Awaited<ReturnType<typeof seedFixture>>;
beforeAll(async () => { f = await seedFixture(); });

describe('koreksi massal', () => {
  it('setuju sekaligus: yang punya isi bawaan diproses, jenis Lainnya dilewati', async () => {
    const staf = await actorOf(f.users.stafAUser.id);
    const kabid = await actorOf(f.users.kabidUser.id);
    const a = await requestCorrection(staf, { workDate: pastWorkday(2), kind: 'LUPA_KEDUANYA', reason: 'Lupa absen karena rapat pagi' }, null);
    const b = await requestCorrection(staf, { workDate: pastWorkday(3), kind: 'TERLAMBAT', reason: 'Jalan tertutup banjir pagi itu' }, null);
    const c = await requestCorrection(staf, { workDate: pastWorkday(4), kind: 'LAINNYA', reason: 'Perlu dikoreksi karena alasan lain' }, null);
    const r = await bulkReviewCorrections(kabid, { ids: [a.id, b.id, c.id], approve: true });
    expect(r.done).toBe(2);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].name).toContain('Staf Uji A');
    expect((await prisma.attendanceCorrection.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('APPROVED');
    expect((await prisma.attendanceCorrection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');
    expect(await prisma.auditLog.count({ where: { action: 'correction.bulk_approve' } })).toBe(1);
  });

  it('tolak wajib catatan, dan yang sudah diproses dilewati', async () => {
    const staf = await actorOf(f.users.stafAUser.id);
    const kabid = await actorOf(f.users.kabidUser.id);
    const d = await requestCorrection(staf, { workDate: pastWorkday(5), kind: 'LUPA_MASUK', reason: 'Lupa absen masuk hari itu' }, null);
    await expect(bulkReviewCorrections(kabid, { ids: [d.id], approve: false })).rejects.toMatchObject({ status: 422 });
    const r = await bulkReviewCorrections(kabid, { ids: [d.id], approve: false, note: 'Tidak ada bukti' });
    expect(r.done).toBe(1);
    const again = await bulkReviewCorrections(kabid, { ids: [d.id], approve: false, note: 'Tidak ada bukti' });
    expect(again.done).toBe(0);
    expect(again.skipped[0].reason).toMatch(/sudah diproses/);
  });

  it('pegawai biasa tidak bisa memakai aksi massal', async () => {
    const staf = await actorOf(f.users.stafAUser.id);
    await expect(bulkReviewCorrections(staf, { ids: ['00000000-0000-4000-8000-000000000000'], approve: true })).rejects.toMatchObject({ status: 403 });
  });
});

describe('cuti massal', () => {
  it('setuju tahap atasan untuk beberapa pengajuan; yang bukan giliran dilewati', async () => {
    const t = await saveLeaveType(systemActor(), null, {
      code: 'CTB', name: 'Cuti massal uji', attendanceStatus: 'CUTI', usesBalance: true, defaultAnnualQuota: 12, approvalLevels: 2,
      countWorkdaysOnly: true, allowAttachment: false, minNoticeDays: 0, maxDaysPerRequest: 10,
    });
    let d = pastWorkday(10);
    while (weekdayOf(d) !== 1) d = addDays(d, -1);
    const year = Number(d.slice(0, 4));
    const admin = await actorOf(f.users.admin.id);
    await setBalance(admin, { employeeId: f.stafA.id, leaveTypeId: t.id, year, entitled: 12, carriedOver: 0, adjustment: 0 });
    const staf = await actorOf(f.users.stafAUser.id);
    const r1 = await requestLeave(staf, { leaveTypeId: t.id, startDate: d, endDate: d, reason: 'Keperluan keluarga' }, null);
    const r2 = await requestLeave(staf, { leaveTypeId: t.id, startDate: addDays(d, 1), endDate: addDays(d, 1), reason: 'Keperluan keluarga lagi' }, null);
    const kabid = await actorOf(f.users.kabidUser.id);
    const out = await bulkDecideLeave(kabid, { ids: [r1.id, r2.id], approve: true });
    expect(out.done).toBe(2);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: r1.id } })).currentLevel).toBe(2);
    // Tahap kedua milik admin kepegawaian; atasan tidak bisa memutus lagi.
    const again = await bulkDecideLeave(kabid, { ids: [r1.id], approve: true });
    expect(again.done).toBe(0);
    expect(again.skipped).toHaveLength(1);
    const final = await bulkDecideLeave(admin, { ids: [r1.id, r2.id], approve: true });
    expect(final.done).toBe(2);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: r2.id } })).status).toBe('APPROVED');
  });

  it('tolak massal wajib catatan', async () => {
    const kabid = await actorOf(f.users.kabidUser.id);
    await expect(bulkDecideLeave(kabid, { ids: ['00000000-0000-4000-8000-000000000000'], approve: false })).rejects.toMatchObject({ status: 422 });
  });
});
