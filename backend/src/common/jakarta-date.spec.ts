import {
  businessDateKeyJakarta,
  businessDateOf,
  combineJakartaDateAndTime,
  periodeBerjalanJakarta,
  startOfDayJakarta,
} from './jakarta-date';

/// AC-24 (docs/15-testing-acceptance-criteria.md): transaksi mendekati
/// tengah malam harus dikelompokkan ke business date Asia/Jakarta (UTC+7)
/// yang benar, bukan tanggal UTC. Tidak bisa dites lewat e2e karena server
/// selalu memakai `new Date()` (waktu asli) — di sinilah unit test pada
/// fungsi murni jadi satu-satunya cara mengontrol titik waktu ujiannya.
describe('jakarta-date', () => {
  it('businessDateKeyJakarta rolls over at Jakarta midnight, not UTC midnight', () => {
    // 2026-03-04 23:00 UTC == 2026-03-05 06:00 Jakarta (UTC+7) — still UTC's
    // 03-04, but Jakarta's 03-05.
    const beforeUtcMidnight = new Date('2026-03-04T23:00:00.000Z');
    expect(businessDateKeyJakarta(beforeUtcMidnight)).toBe('2026-03-05');

    // 2026-03-04 16:59:59 UTC == 2026-03-04 23:59:59 Jakarta — one second
    // before the Jakarta day rolls over.
    const justBeforeJakartaMidnight = new Date('2026-03-04T16:59:59.000Z');
    expect(businessDateKeyJakarta(justBeforeJakartaMidnight)).toBe('2026-03-04');

    // 2026-03-04 17:00:00 UTC == 2026-03-05 00:00:00 Jakarta exactly.
    const atJakartaMidnight = new Date('2026-03-04T17:00:00.000Z');
    expect(businessDateKeyJakarta(atJakartaMidnight)).toBe('2026-03-05');
  });

  it('startOfDayJakarta returns the UTC instant of 00:00 Jakarta time, regardless of input time-of-day', () => {
    const morning = new Date('2026-03-05T01:00:00.000Z'); // 08:00 Jakarta
    const night = new Date('2026-03-05T16:00:00.000Z'); // 23:00 Jakarta
    expect(startOfDayJakarta(morning).toISOString()).toBe('2026-03-04T17:00:00.000Z');
    expect(startOfDayJakarta(night).toISOString()).toBe('2026-03-04T17:00:00.000Z');
  });

  it('combineJakartaDateAndTime combines a Jakarta business date with an "HH:mm" time', () => {
    const businessDate = startOfDayJakarta(new Date('2026-03-05T01:00:00.000Z')); // 2026-03-05 Jakarta
    expect(combineJakartaDateAndTime(businessDate, '08:00').toISOString()).toBe(
      '2026-03-05T01:00:00.000Z',
    );
    expect(combineJakartaDateAndTime(businessDate, '16:30').toISOString()).toBe(
      '2026-03-05T09:30:00.000Z',
    );
  });

  it('businessDateOf gives the Jakarta calendar date at UTC midnight, which combineJakartaDateAndTime also accepts', () => {
    const pagiJakarta = new Date('2026-03-05T01:00:00.000Z'); // 08:00 Jakarta
    const dinihariJakarta = new Date('2026-03-04T17:30:00.000Z'); // 00:30 Jakarta, still 03-04 in UTC
    expect(businessDateOf(pagiJakarta).toISOString()).toBe('2026-03-05T00:00:00.000Z');
    expect(businessDateOf(dinihariJakarta).toISOString()).toBe('2026-03-05T00:00:00.000Z');
    expect(combineJakartaDateAndTime(businessDateOf(pagiJakarta), '08:00').toISOString()).toBe('2026-03-05T01:00:00.000Z');
  });

  it('periodeBerjalanJakarta: Hari Ini, Minggu Ini since Monday, Bulan Ini, all in Jakarta days', () => {
    // Minggu 29 Nov 2026 23.30 WIB = 16.30 UTC: masih hari Minggu di Jakarta.
    const mingguMalam = new Date('2026-11-29T16:30:00.000Z');
    const hari = periodeBerjalanJakarta('HARI_INI', mingguMalam);
    expect([hari.awal.toISOString(), hari.akhir.toISOString(), hari.label]).toEqual([
      '2026-11-28T17:00:00.000Z',
      '2026-11-29T17:00:00.000Z',
      '29 Nov 2026',
    ]);
    // Minggu (hari ke-7) -> Senin 23 Nov.
    const minggu = periodeBerjalanJakarta('MINGGU_INI', mingguMalam);
    expect([minggu.awal.toISOString(), minggu.label]).toEqual(['2026-11-22T17:00:00.000Z', '23 Nov sd 29 Nov 2026']);
    const bulan = periodeBerjalanJakarta('BULAN_INI', mingguMalam);
    expect([bulan.awal.toISOString(), bulan.akhir.toISOString(), bulan.label]).toEqual([
      '2026-10-31T17:00:00.000Z',
      '2026-11-29T17:00:00.000Z',
      'November 2026',
    ]);

    // Senin 30 Nov 00.30 WIB = Minggu 29 Nov 17.30 UTC: sudah hari dan minggu baru di Jakarta.
    const seninDinihari = new Date('2026-11-29T17:30:00.000Z');
    expect(periodeBerjalanJakarta('MINGGU_INI', seninDinihari)).toEqual({
      awal: new Date('2026-11-29T17:00:00.000Z'),
      akhir: new Date('2026-11-30T17:00:00.000Z'),
      label: '30 Nov 2026',
    });
    // Minggu yang melewati pergantian tahun: Jumat 1 Jan 2027 -> Senin 28 Des 2026.
    expect(periodeBerjalanJakarta('MINGGU_INI', new Date('2027-01-01T05:00:00.000Z')).label).toBe('28 Des 2026 sd 01 Jan 2027');
  });
});
