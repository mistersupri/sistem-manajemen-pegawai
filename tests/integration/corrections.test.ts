import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { requestCorrection, reviewCorrection } from '@/lib/services/corrections';
import { manualAttendance } from '@/lib/services/attendance';
import { fmtJam, toDbDate } from '@/lib/time';
import { actorOf, pastWorkday, seedFixture } from './helpers';

let f: Awaited<ReturnType<typeof seedFixture>>;
beforeAll(async () => { f = await seedFixture(); });

describe('koreksi absensi', () => {
  it('nilai awal tersimpan, rekap diperbarui, dan tercatat di audit', async () => {
    const day = pastWorkday(2);
    const admin = await actorOf(f.users.admin.id);
    await manualAttendance(admin, { employeeId: f.stafA.id, workDate: day, direction: 'OUT', time: '16:05', reason: 'Mesin rusak, dicatat petugas' });
    const before = await prisma.attendanceRecord.findUniqueOrThrow({ where: { employeeId_workDate: { employeeId: f.stafA.id, workDate: toDbDate(day) } } });
    expect(before.checkInAt).toBeNull();

    const staf = await actorOf(f.users.stafAUser.id);
    const c = await requestCorrection(staf, { workDate: day, kind: 'LUPA_MASUK', reason: 'Lupa absen karena antre di lobi' }, null);
    expect(c.proposedCheckIn).toBeNull();
    expect((c.originalValues as { checkOut: string }).checkOut).toBe('16:05');

    // Operator unit B tidak berwenang meninjau koreksi.
    const op = await actorOf(f.users.operatorB.id);
    await expect(reviewCorrection(op, c.id, { approve: true })).rejects.toMatchObject({ status: 403 });

    const kabid = await actorOf(f.users.kabidUser.id);
    await reviewCorrection(kabid, c.id, { approve: true, proposedCheckIn: '07:20', note: 'Sesuai keterangan satpam' });
    const after = await prisma.attendanceRecord.findUniqueOrThrow({ where: { id: before.id } });
    expect(fmtJam(after.checkInAt, 'Asia/Jakarta')).toBe('07:20');
    expect(after.status).toBe('HADIR');
    const saved = await prisma.attendanceCorrection.findUniqueOrThrow({ where: { id: c.id } });
    expect(saved.status).toBe('APPROVED');
    expect(saved.appliedValues).toMatchObject({ checkIn: '07:20', checkOut: '16:05' });
    expect(await prisma.auditLog.count({ where: { action: 'correction.approve', entityId: c.id } })).toBe(1);

    // Keputusan kedua ditolak (sudah diproses).
    await expect(reviewCorrection(kabid, c.id, { approve: false, note: 'x' })).rejects.toMatchObject({ status: 409 });
  });

  it('pegawai tidak bisa meninjau pengajuannya sendiri', async () => {
    const day = pastWorkday(3);
    const kabid = await actorOf(f.users.kabidUser.id);
    const c = await requestCorrection(kabid, { workDate: day, kind: 'LUPA_PULANG', reason: 'Lupa absen pulang karena rapat' }, null);
    await expect(reviewCorrection(kabid, c.id, { approve: true })).rejects.toMatchObject({ status: 403 });
  });

  it('tanpa jam dari pegawai maupun peninjau, jam jadwal dipakai untuk lupa absen', async () => {
    const day = pastWorkday(4);
    const staf = await actorOf(f.users.stafAUser.id);
    const kabid = await actorOf(f.users.kabidUser.id);
    const c = await requestCorrection(staf, { workDate: day, kind: 'LUPA_KEDUANYA', reason: 'Lupa absen masuk dan pulang karena rapat' }, null);
    await reviewCorrection(kabid, c.id, { approve: true });
    const rec = await prisma.attendanceRecord.findUniqueOrThrow({ where: { employeeId_workDate: { employeeId: f.stafA.id, workDate: toDbDate(day) } } });
    expect(fmtJam(rec.checkInAt, 'Asia/Jakarta')).toBe('07:30');
    expect(fmtJam(rec.checkOutAt, 'Asia/Jakarta')).toBe('16:00');
    expect(rec.status).toBe('HADIR');
  });

  it('alasan sah terlambat memberi dispensasi, jenis lainnya wajib diisi peninjau', async () => {
    const staf = await actorOf(f.users.stafAUser.id);
    const kabid = await actorOf(f.users.kabidUser.id);
    const c = await requestCorrection(staf, { workDate: pastWorkday(5), kind: 'TERLAMBAT', reason: 'Jalan tertutup banjir pagi itu' }, null);
    await reviewCorrection(kabid, c.id, { approve: true });
    expect((await prisma.attendanceCorrection.findUniqueOrThrow({ where: { id: c.id } })).dispensation).toBe(true);
    const o = await requestCorrection(staf, { workDate: pastWorkday(6), kind: 'LAINNYA', reason: 'Perlu dikoreksi karena alasan lain' }, null);
    await expect(reviewCorrection(kabid, o.id, { approve: true })).rejects.toMatchObject({ status: 422 });
    await reviewCorrection(kabid, o.id, { approve: true, proposedStatus: 'SAKIT' });
    expect((await prisma.attendanceCorrection.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('APPROVED');
  });
});
