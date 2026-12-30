// Filter jabatan pada daftar pegawai. Data fiktif.
import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { listEmployees, positionOptions } from '@/lib/services/employees';
import { actorOf, seedFixture } from './helpers';

let f: Awaited<ReturnType<typeof seedFixture>>;
beforeAll(async () => {
  f = await seedFixture();
  await prisma.employee.update({ where: { id: f.stafA.id }, data: { position: 'Analis Kepegawaian' } });
  await prisma.employee.update({ where: { id: f.stafB.id }, data: { position: 'Petugas Keamanan' } });
});

describe('filter jabatan', () => {
  it('menyaring pegawai sesuai jabatan, tanpa membedakan huruf besar kecil', async () => {
    const admin = await actorOf(f.users.admin.id);
    const r = await listEmployees(admin, { position: 'analis kepegawaian' });
    expect(r.rows.map((e) => e.id)).toEqual([f.stafA.id]);
    expect((await listEmployees(admin, { position: '' })).rows.length).toBeGreaterThan(1);
  });

  it('pilihan jabatan hanya dari pegawai dalam cakupan', async () => {
    const admin = await actorOf(f.users.admin.id);
    expect(await positionOptions(admin)).toEqual(['Analis Kepegawaian', 'Petugas Keamanan']);
    const opB = await actorOf(f.users.operatorB.id);
    expect(await positionOptions(opB)).toEqual(['Petugas Keamanan']);
  });
});
