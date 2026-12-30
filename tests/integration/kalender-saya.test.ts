// Kalender rekap untuk pegawai yang login. Data fiktif.
import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { myCalendar } from '@/lib/services/reports';
import { zonedToUtc } from '@/lib/time';
import { actorOf, pastWorkday, seedFixture } from './helpers';

let f: Awaited<ReturnType<typeof seedFixture>>;
const TZ = 'Asia/Jakarta';
const day = pastWorkday(1);
const month = day.slice(0, 7);

beforeAll(async () => {
  f = await seedFixture();
  await prisma.attendanceRecord.create({ data: { employeeId: f.stafA.id, workDate: new Date(`${day}T00:00:00Z`), checkInAt: zonedToUtc(day, '07:28', TZ), checkOutAt: zonedToUtc(day, '16:05', TZ), status: 'HADIR' } });
});

describe('kalender saya', () => {
  it('menampilkan satu sel per tanggal dengan status dan jam milik sendiri', async () => {
    const staf = await actorOf(f.users.stafAUser.id);
    const r = await myCalendar(staf, month);
    expect(r.cells).toHaveLength(r.columns.length);
    const cell = r.cells.find((c) => c.date === day)!;
    expect(cell.code).toBe('H');
    expect(cell.checkIn).toBe('07:28');
    expect(cell.checkOut).toBe('16:05');
  });

  it('akun tanpa data pegawai ditolak, dan bulan harus valid', async () => {
    const admin = await actorOf(f.users.admin.id);
    await expect(myCalendar(admin, month)).rejects.toBeTruthy();
    const staf = await actorOf(f.users.stafAUser.id);
    await expect(myCalendar(staf, '2026-13')).rejects.toMatchObject({ status: 422 });
  });
});
