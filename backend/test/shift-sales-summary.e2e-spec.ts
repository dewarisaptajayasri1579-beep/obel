import { ValidationPipe, INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { isiUlangGudang } from './support/warehouse';
import { absenTiba, bereskanShiftLama } from './support/shift';

(BigInt.prototype as unknown as { toJSON: () => number }).toJSON = function (this: bigint) {
  return Number(this);
};

/// Ringkasan penjualan shift (struk Check-Out): hanya penjualan yang sah — sale yang direvisi
/// (induknya ikut VOIDED) tidak boleh terhitung pembatalan, sale Split masuk ke dua metode, dan
/// rincian kategori/produk dijumlahkan dari baris item. Angka yang diharapkan dihitung dari harga
/// produk yang dijual, bukan dibaca balik dari endpoint-nya.
describe('Shift sales summary (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminToken: string;
  let staffToken: string;
  let staffLoginToken: string;
  let boothId: string;
  let produkA: { id: string; name: string; harga: number; kategori: string };
  let produkB: { id: string; name: string; harga: number; kategori: string };
  const fotoBukti: string[] = [];

  const server = () => app.getHttpServer();
  const admin = () => ({ Authorization: `Bearer ${adminToken}` });
  const staff = () => ({ Authorization: `Bearer ${staffToken}` });
  const KODE_BOOTH = 'E2E-SUM';
  const USERNAME = 'e2e_summary_staff';
  const CHECKIN = { latitude: -6.2088, longitude: 106.8456, photoUrl: 'https://example.com/selfie.jpg' };
  // JPEG 1x1 minimal — backend hanya cek mimetype & ukuran.
  const JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
  );

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
    prisma = app.get(PrismaService);

    adminToken = (await request(server()).post('/auth/login').send({ username: 'admin', password: 'obbel123' }).expect(200)).body.accessToken;

    const booths = await request(server()).get('/booths').set(admin()).expect(200);
    let booth = booths.body.find((b: { code: string }) => b.code === KODE_BOOTH);
    if (!booth) booth = (await request(server()).post('/booths').set(admin()).send({ code: KODE_BOOTH, name: 'E2E Summary Booth' }).expect(201)).body;
    boothId = booth.id;

    // Dua produk aktif dari Gudang yang stoknya terbanyak; kategori dibaca dari DB sebagai pembanding.
    const gudang = (await request(server()).get('/warehouse-stock').set(admin()).expect(200)).body as { productId: string; qtyOnHand: number }[];
    const terbanyak = [...gudang].sort((a, b) => b.qtyOnHand - a.qtyOnHand).slice(0, 2);
    await isiUlangGudang(app, adminToken, terbanyak.map((g) => g.productId));
    const baca = async (id: string) => {
      const p = await prisma.product.findUniqueOrThrow({ where: { id }, include: { category: true } });
      return { id, name: p.name, harga: Number(p.sellPrice), kategori: p.category?.name ?? 'Lainnya' };
    };
    [produkA, produkB] = [await baca(terbanyak[0].productId), await baca(terbanyak[1].productId)];

    const buat = await request(server())
      .post('/users')
      .set(admin())
      .send({ username: USERNAME, password: 'obbel123', fullName: 'E2E Summary Staff', role: 'BOOTH_STAFF' });
    if (![201, 400, 409].includes(buat.status)) throw new Error(`create user: ${buat.status} ${JSON.stringify(buat.body)}`);
    const login = await request(server()).post('/auth/login').send({ username: USERNAME, password: 'obbel123' }).expect(200);
    staffLoginToken = login.body.accessToken;
    const staffId = JSON.parse(Buffer.from(staffLoginToken.split('.')[1], 'base64url').toString('utf8')).sub as string;
    const templates = await request(server()).get('/shift-templates').set(admin()).expect(200);
    await request(server())
      .put('/booth-shift-assignments')
      .set(admin())
      .send({ boothId, shiftTemplateId: templates.body[0].id, staffId, force: true })
      .expect(200);
  });

  afterAll(async () => {
    for (const url of fotoBukti) {
      const file = join(process.cwd(), 'uploads', 'payment-proofs', url.split('/').pop()!);
      if (existsSync(file)) unlinkSync(file);
    }
    await app.close();
  });

  /// Tutup shift lama (supaya Barista bisa Check-In lagi), lalu Check-In shift baru.
  async function shiftBaru(): Promise<string> {
    staffToken = await bereskanShiftLama(app, adminToken, staffLoginToken);
    const checkIn = await request(server()).post('/shifts/check-in').set({ Authorization: `Bearer ${staffLoginToken}` }).send(CHECKIN).expect(201);
    staffToken = checkIn.body.accessToken ?? staffLoginToken;
    await absenTiba(app, staffToken, checkIn.body.shiftSessionId);
    return checkIn.body.shiftSessionId;
  }

  const kirim = async (productId: string, qty: number) => {
    const d = (await request(server()).post('/distributions').set(admin()).send({ idempotencyKey: randomUUID(), boothId, items: [{ productId, qty }] }).expect(201)).body as { id: string };
    await request(server()).post(`/distributions/${d.id}/receive`).set(staff()).send({ items: [{ productId, actualQty: qty }] }).expect(201);
  };
  const bukti = async () => {
    const res = await request(server()).post('/sales/payment-proof/photo').set(staff()).attach('file', JPEG, { filename: 'bukti.jpg', contentType: 'image/jpeg' }).expect(201);
    fotoBukti.push(res.body.photoUrl);
    return res.body.photoUrl as string;
  };
  const jual = async (shiftSessionId: string, body: Record<string, unknown>) =>
    (await request(server()).post('/sales').set(staff()).send({ idempotencyKey: randomUUID(), shiftSessionId, ...body }).expect(201)).body as { id: string };
  const ringkasan = async (shiftSessionId: string, token = staff()) => (await request(server()).get(`/shifts/${shiftSessionId}/sales-summary`).set(token).expect(200)).body;
  const ringkasanPdf = (shiftSessionId: string) =>
    request(server())
      .get(`/reports/shift-sales-summary/${shiftSessionId}/pdf`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const harapPdf = async (shiftSessionId: string) => {
    const res = await ringkasanPdf(shiftSessionId).set(staff()).expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    const isi = res.body as Buffer;
    expect(isi.subarray(0, 5).toString()).toBe('%PDF-');
    expect(isi.length).toBeGreaterThan(1000);
  };

  it('sums only the valid sales of the shift: discount, Split on both methods, cancellation vs revision, category and product', async () => {
    const sid = await shiftBaru();
    await kirim(produkA.id, 20);
    await kirim(produkB.id, 20);
    const { harga: ha } = produkA;
    const { harga: hb } = produkB;

    await jual(sid, { paymentMethod: 'CASH', discount: 1000, items: [{ productId: produkA.id, qty: 2 }] });
    await jual(sid, { paymentMethod: 'QRIS', qrisProofPhotoUrl: await bukti(), items: [{ productId: produkB.id, qty: 1 }] });
    await jual(sid, {
      payments: [{ method: 'CASH', amount: 1 }, { method: 'QRIS', amount: ha - 1 }],
      qrisProofPhotoUrl: await bukti(),
      items: [{ productId: produkA.id, qty: 1 }],
    });
    // Dibatalkan sungguhan: masuk Pembatalan, tidak masuk penjualan.
    const batal = await jual(sid, { paymentMethod: 'CASH', items: [{ productId: produkB.id, qty: 1 }] });
    await request(server()).post(`/sales/${batal.id}/void`).set(admin()).send({ idempotencyKey: randomUUID(), reasonCode: 'TRANSACTION_NEVER_HAPPENED' }).expect(201);
    // Direvisi 1 -> 2 cup: versi lama tidak terhitung penjualan maupun pembatalan; hanya versi baru.
    const direvisi = await jual(sid, { paymentMethod: 'CASH', items: [{ productId: produkA.id, qty: 1 }] });
    await request(server())
      .post(`/sales/${direvisi.id}/revise`)
      .set(admin())
      .send({ idempotencyKey: randomUUID(), reasonCode: 'WRONG_QTY', items: [{ productId: produkA.id, qty: 2 }] })
      .expect(201);

    const cashFloat = Number((await prisma.shiftSession.findUniqueOrThrow({ where: { id: sid } })).cashFloat);
    const hasil = await ringkasan(sid);

    const subtotal = 2 * ha + hb + ha + 2 * ha;
    const tunai = 2 * ha - 1000 + 1 + 2 * ha;
    const qris = hb + (ha - 1);
    expect(hasil).toMatchObject({
      boothName: expect.any(String),
      transaksi: 4,
      cup: 6,
      subtotal,
      diskon: 1000,
      total: subtotal - 1000,
      pembatalan: { count: 1, cup: 1, amount: hb },
      tunai: { count: 3, amount: tunai },
      qris: { count: 2, amount: qris },
      uangJalan: cashFloat,
      setoranDiharapkan: tunai + cashFloat,
    });
    // Kedua metode menjumlah ke total penjualan (tidak ada rupiah yang hilang atau ganda).
    expect(hasil.tunai.amount + hasil.qris.amount).toBe(hasil.total);

    // Rincian: qty/nominal per produk (A 5 cup, B 1 cup) dikelompokkan per kategori.
    const qtyA = 5;
    const qtyB = 1;
    const kategoriIni = new Map<string, { qty: number; amount: number; produk: Map<string, { qty: number; amount: number }> }>();
    for (const [p, qty] of [[produkA, qtyA], [produkB, qtyB]] as const) {
      const k = kategoriIni.get(p.kategori) ?? { qty: 0, amount: 0, produk: new Map() };
      k.qty += qty;
      k.amount += qty * p.harga;
      k.produk.set(p.name, { qty, amount: qty * p.harga });
      kategoriIni.set(p.kategori, k);
    }
    expect(hasil.kategori).toHaveLength(kategoriIni.size);
    for (const k of hasil.kategori as { name: string; qty: number; amount: number; produk: { name: string; qty: number; amount: number }[] }[]) {
      const harapan = kategoriIni.get(k.name);
      expect(harapan).toBeDefined();
      expect(k).toMatchObject({ qty: harapan!.qty, amount: harapan!.amount });
      expect(k.produk).toHaveLength(harapan!.produk.size);
      for (const p of k.produk) expect(p).toMatchObject(harapan!.produk.get(p.name)!);
    }
    // Nominal kategori (sebelum diskon) menjumlah ke subtotal.
    expect((hasil.kategori as { amount: number }[]).reduce((n, k) => n + k.amount, 0)).toBe(subtotal);

    // Admin boleh membacanya juga (halaman Laporan Kembali).
    expect((await ringkasan(sid, admin())).total).toBe(subtotal - 1000);

    // Versi PDF (tombol Unduh PDF di Check-Out) dibuat dari ringkasan yang sama (dengan diskon dan pembatalan).
    await harapPdf(sid);

    // Rekap Penjualan di laporan shift (layar Check-Out & Setor & Pengembalian Stok) memakai
    // aturan yang sama: versi lama sale yang direvisi tidak ikut terdaftar.
    const laporan = (await request(server()).get(`/shifts/${sid}/report`).set(staff()).expect(200)).body as {
      transaksi: { saleId: string; cupCount: number; total: number; tunai: number; qris: number }[];
      totalPenjualan: number;
    };
    expect(laporan.transaksi).toHaveLength(hasil.transaksi);
    expect(laporan.transaksi.map((t) => t.saleId)).not.toContain(direvisi.id);
    expect(laporan.transaksi.reduce((n, t) => n + t.cupCount, 0)).toBe(hasil.cup);
    expect(laporan.transaksi.reduce((n, t) => n + t.total, 0)).toBe(hasil.total);
    expect(laporan.transaksi.reduce((n, t) => n + t.tunai + t.qris, 0)).toBe(laporan.totalPenjualan);
  });

  it('is all zero for a shift without sales and rejects a shift of someone else or without token', async () => {
    const sid = await shiftBaru();
    const kosong = await ringkasan(sid);
    expect(kosong).toMatchObject({
      transaksi: 0,
      cup: 0,
      subtotal: 0,
      diskon: 0,
      total: 0,
      pembatalan: { count: 0, cup: 0, amount: 0 },
      tunai: { count: 0, amount: 0 },
      qris: { count: 0, amount: 0 },
      kategori: [],
    });
    await request(server()).get(`/shifts/${sid}/sales-summary`).expect(401);
    // Barista lain (seed booth01) tidak boleh membaca shift milik e2e_summary_staff.
    const lain = (await request(server()).post('/auth/login').send({ username: 'booth01', password: 'obbel123' }).expect(200)).body.accessToken as string;
    const ditolak = await request(server()).get(`/shifts/${sid}/sales-summary`).set({ Authorization: `Bearer ${lain}` }).expect(400);
    expect(ditolak.body.code).toBe('UNAUTHORIZED_BOOTH');
    const hilang = await request(server()).get(`/shifts/${randomUUID()}/sales-summary`).set(staff()).expect(400);
    expect(hilang.body.code).toBe('NOT_FOUND');

    // PDF: shift tanpa penjualan tetap jadi; akses sama persis dengan endpoint JSON-nya.
    await harapPdf(sid);
    await ringkasanPdf(sid).expect(401);
    const pdfDitolak = await request(server()).get(`/reports/shift-sales-summary/${sid}/pdf`).set({ Authorization: `Bearer ${lain}` }).expect(400);
    expect(pdfDitolak.body.code).toBe('UNAUTHORIZED_BOOTH');
  });

  // Bug 29 Nov: token Barista tanpa booth (baru login, tanpa booth bawaan) melihat penjualan SEMUA booth
  // di GET /sales (Riwayat Penjualan), dan bisa memilih booth lain lewat ?boothId=.
  it('scopes the sales list of a Barista to the booth in the token, or to their own sales without one', async () => {
    type Daftar = { total: number; rows: { boothName: string; staffName: string }[] };
    const daftar = async (token: string, qs = '') =>
      (await request(server()).get(`/sales?limit=100${qs}`).set({ Authorization: `Bearer ${token}` }).expect(200)).body as Daftar;
    // Prasyarat (test sebelumnya): booth ini sudah punya penjualan, kalau tidak test ini tidak membuktikan apa-apa.
    const diBoothIni = await daftar(adminToken, `&boothId=${boothId}`);
    expect(diBoothIni.total).toBeGreaterThan(0);

    // Barista lain tanpa booth bawaan: tidak melihat penjualan siapa pun, juga lewat ?boothId=.
    const LAIN = 'e2e_summary_other';
    const buat = await request(server()).post('/users').set(admin()).send({ username: LAIN, password: 'obbel123', fullName: 'E2E Summary Other', role: 'BOOTH_STAFF' });
    if (![201, 400, 409].includes(buat.status)) throw new Error(`create user: ${buat.status} ${JSON.stringify(buat.body)}`);
    const tokenLain = (await request(server()).post('/auth/login').send({ username: LAIN, password: 'obbel123' }).expect(200)).body.accessToken as string;
    expect(JSON.parse(Buffer.from(tokenLain.split('.')[1], 'base64url').toString('utf8')).boothId).toBeNull();
    expect((await daftar(tokenLain)).total).toBe(0);
    expect((await daftar(tokenLain, `&boothId=${boothId}`)).total).toBe(0);

    // Penjual itu sendiri, token login (tanpa booth): hanya penjualannya sendiri.
    const milikSendiri = await daftar(staffLoginToken);
    expect(milikSendiri.total).toBeGreaterThan(0);
    expect(new Set(milikSendiri.rows.map((r) => r.staffName))).toEqual(new Set(['E2E Summary Staff']));

    // Barista dengan booth di token (seed booth01) tidak bisa membaca booth lain lewat ?boothId=.
    const tokenBooth01 = (await request(server()).post('/auth/login').send({ username: 'booth01', password: 'obbel123' }).expect(200)).body.accessToken as string;
    const booth01 = await daftar(tokenBooth01, `&boothId=${boothId}`);
    expect(booth01.rows.map((r) => r.boothName)).not.toContain('E2E Summary Booth');
  });

  // Riwayat Penjualan Barista: ringkasan seluruh periode dari server (bukan jumlah 100 baris di HP), PDF-nya,
  // dan lingkup yang sama dengan GET /sales.
  it('summarises the Barista sales history per period on the server and renders it as PDF', async () => {
    await shiftBaru(); // token ber-booth E2E-SUM
    type Riwayat = {
      boothName: string | null;
      periode: { kode: string; label: string };
      ringkasan: { transaksi: number; omzet: number; cup: number; tunai: number; qris: number };
      rows: { total: number; cupCount: number }[];
    };
    const riwayat = async (token: string, periode: string) =>
      (await request(server()).get(`/sales/riwayat-saya?periode=${periode}`).set({ Authorization: `Bearer ${token}` }).expect(200)).body as Riwayat;

    // Pembanding dihitung langsung dari DB: penjualan lunas booth ini sejak 00.00 WIB hari ini, tanpa
    // versi lama sale yang sudah direvisi (test pertama merevisi satu sale; versi lamanya bisa tetap PAID).
    const wib = new Date(Date.now() + 7 * 3600_000);
    const awalHari = new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()) - 7 * 3600_000);
    const direvisi = (await prisma.sale.findMany({ where: { revisionOfId: { not: null } }, select: { revisionOfId: true } })).map((r) => r.revisionOfId!);
    const db = await prisma.sale.findMany({
      where: { boothId, status: 'PAID', paidAt: { gte: awalHari }, id: { notIn: direvisi } },
      include: { items: true },
    });
    expect(db.length).toBeGreaterThan(0);

    const hari = await riwayat(staffToken, 'HARI_INI');
    expect(hari.boothName).toBe('E2E Summary Booth');
    expect(hari.ringkasan).toMatchObject({
      transaksi: db.length,
      omzet: db.reduce((n, s) => n + Number(s.total), 0),
      cup: db.reduce((n, s) => n + s.items.reduce((m, i) => m + i.qty, 0), 0),
    });
    expect(hari.ringkasan.tunai + hari.ringkasan.qris).toBe(hari.ringkasan.omzet);
    expect(hari.rows).toHaveLength(Math.min(100, db.length));
    // Minggu Ini dan Bulan Ini selalu memuat hari ini; periode tak dikenal = Hari Ini.
    expect((await riwayat(staffToken, 'MINGGU_INI')).ringkasan.transaksi).toBeGreaterThanOrEqual(db.length);
    expect((await riwayat(staffToken, 'BULAN_INI')).ringkasan.transaksi).toBeGreaterThanOrEqual(db.length);
    expect((await riwayat(staffToken, 'SEMUA')).periode.kode).toBe('HARI_INI');

    // Barista lain tanpa booth dan tanpa penjualan: kosong, tanpa nama booth.
    const tokenLain = (await request(server()).post('/auth/login').send({ username: 'e2e_summary_other', password: 'obbel123' }).expect(200)).body.accessToken as string;
    expect(await riwayat(tokenLain, 'BULAN_INI')).toMatchObject({ boothName: null, ringkasan: { transaksi: 0, omzet: 0 }, rows: [] });

    // PDF: Barista saja (layar Riwayat milik Barista), berisi semua transaksi periode itu.
    const pdf = await request(server())
      .get('/reports/riwayat-penjualan/pdf?periode=HARI_INI')
      .set(staff())
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    await request(server()).get('/reports/riwayat-penjualan/pdf').set(admin()).expect(403);
    await request(server()).get('/sales/riwayat-saya').set(admin()).expect(403);
  });
});
