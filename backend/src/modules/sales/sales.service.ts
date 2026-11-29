import { Injectable } from '@nestjs/common';
import {
  PaymentMethod,
  PaymentStatus,
  Prisma,
  SaleStatus,
  ShiftStatus,
  StockMovementType,
  UserRole,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { DomainError } from '../../common/domain-error';
import { nomorSekuensialBerikutnya, nomorMovementBerikutnya, nomorMovementBerikutnyaBanyak } from '../../common/doc-no';
import { effectiveByGroup } from '../../common/effective-version';
import {
  batasBulanJakarta,
  businessDateKeyJakarta,
  businessDateOf,
  periodeBerjalanJakarta,
  rangeJakarta,
  type PeriodeBerjalan,
} from '../../common/jakarta-date';
import { ActivityLogService } from '../../common/activity-log.service';
import { CorrectionsService } from '../corrections/corrections.service';
import { ReconciliationCasesService } from '../reconciliation-cases/reconciliation-cases.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CreateSaleDto, PaymentSplitDto } from './dto/create-sale.dto';
import { CreateDraftSaleDto } from './dto/create-draft-sale.dto';
import { PayDraftSaleDto } from './dto/pay-draft-sale.dto';
import { ReviseSaleDto, RevisePaymentDto } from './dto/revise-sale.dto';
import { VoidSaleDto } from './dto/void-sale.dto';
import { CreateRefundDto } from './dto/create-refund.dto';

interface PaymentPlan {
  saleMethod: PaymentMethod;
  rows: { method: PaymentMethod; amount: bigint }[];
}

interface StockDelta {
  productId: string;
  productName: string;
  qtyDelta: number;
}

/// Kode error unique-constraint Prisma & batas percobaan ulang — dipakai saat
/// dua permintaan bersamaan kebetulan membaca nomor urut tertinggi yang sama
/// (sama pola dgn StockReceiptsService.nomorBerikutnya).
const KODE_UNIQUE_VIOLATION = 'P2002';
const MAKS_PERCOBAAN_NOMOR = 5;

/// Dipakai di catatan `activity_logs` (bukan response API — response tetap
/// angka polos) supaya baris Riwayat Aktivitas gampang dibaca manusia.
function formatRupiah(n: bigint | number): string {
  return `Rp${n.toLocaleString('id-ID')}`;
}

/// Identitas satu baris sale: produk + varian rasa (kosong untuk produk tanpa varian).
function kunciBaris(productId: string, variantId?: string | null): string {
  return `${productId}|${variantId ?? ''}`;
}

/// Relasi yang dibutuhkan satu baris daftar penjualan (GET /sales dan Riwayat Penjualan Barista).
const INCLUDE_DAFTAR = {
  booth: true,
  staff: true,
  items: true,
  shiftSession: { include: { shiftTemplate: true } },
  payments: { where: { status: PaymentStatus.POSTED }, select: { method: true, amount: true } },
} satisfies Prisma.SaleInclude;
type SaleDaftar = Prisma.SaleGetPayload<{ include: typeof INCLUDE_DAFTAR }>;

function barisDaftar(s: SaleDaftar) {
  return {
    id: s.id,
    saleNo: s.saleNo,
    boothName: s.booth.name,
    staffName: s.staff.fullName,
    shiftLabel: s.shiftSession.shiftTemplate.name,
    shiftSessionId: s.shiftSessionId,
    status: s.status,
    subtotal: Number(s.subtotal),
    discount: Number(s.discount),
    total: Number(s.total),
    cupCount: s.items.reduce((sum, i) => sum + i.qty, 0),
    paymentMethod: s.paymentMethod,
    // Baris Payment aktif (Split = dua baris) — Barista butuh pecahannya saat ganti metode.
    payments: s.payments.map((p) => ({ method: p.method, amount: Number(p.amount) })),
    // Harga & total per baris ikut dikirim: cetak ulang struk di Riwayat Penjualan (Barista tidak
    // boleh membaca GET /sales/:id) memerlukannya.
    items: s.items.map((item) => ({
      productId: item.productId,
      productName: item.productNameSnapshot,
      variantId: item.variantId,
      variantName: item.variantNameSnapshot,
      qty: item.qty,
      unitPrice: Number(item.unitPrice),
      lineTotal: Number(item.lineTotal),
    })),
    paidAt: s.paidAt,
    createdAt: s.createdAt,
    versionNo: s.versionNo,
    isRevised: s.versionNo > 1,
  };
}

/// Lingkup penjualan yang boleh dibaca Barista: booth di tokennya; tanpa booth di token (baru login,
/// tanpa booth bawaan) hanya penjualannya sendiri.
function lingkupBarista(user: JwtPayload): Prisma.SaleWhereInput {
  return user.boothId ? { boothId: user.boothId } : { staffId: user.sub };
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly corrections: CorrectionsService,
    private readonly reconciliationCases: ReconciliationCasesService,
    private readonly activityLog: ActivityLogService,
  ) {}

  /// Nomor invoice sederhana: `OBL-000001` naik satu per Sale, diambil dari
  /// nomor TERBESAR yang sudah ada — pola sama dengan
  /// StockReceiptsService.nomorBerikutnya ("Tambah Stok Gudang").
  private async nomorSaleBerikutnya(tx: Prisma.TransactionClient): Promise<string> {
    const semua = await tx.sale.findMany({
      where: { saleNo: { startsWith: 'OBL-' } },
      select: { saleNo: true },
    });

    return nomorSekuensialBerikutnya(
      semua.map((s) => s.saleNo),
      'OBL',
    );
  }

  /// Nomor refund sederhana: `RFD-000001`, pola sama seperti sale_no di atas.
  private async nomorRefundBerikutnya(tx: Prisma.TransactionClient): Promise<string> {
    const semua = await tx.saleRefund.findMany({
      where: { refundNo: { startsWith: 'RFD-' } },
      select: { refundNo: true },
    });
    return nomorSekuensialBerikutnya(
      semua.map((r) => r.refundNo),
      'RFD',
    );
  }

  /// Mirrors create_paid_sale from
  /// docs/spec/09-api-rpc-contract.md §3 and enforces
  /// BR-002 (no negative stock), BR-004 (sale preconditions), BR-005 (price
  /// authority), BR-017 (idempotency).
  /// Barista berjualan hanya setelah Absen Tiba: booth bisa diganti saat Tiba (stok yang dibawa ikut
  /// pindah), jadi sebelum itu booth-nya belum pasti. Admin yang mencatat penjualan tidak terkena.
  private pastikanSudahTiba(user: JwtPayload, shift: { arrivedAt: Date | null }) {
    if (user.role === UserRole.BOOTH_STAFF && !shift.arrivedAt) {
      throw new DomainError('ARRIVAL_REQUIRED', 'Absen Tiba di Booth dulu sebelum berjualan.');
    }
  }

  /// Varian rasa tiap baris, sejajar dengan `items` (null = tanpa varian). Produk yang punya
  /// varian aktif wajib memilih satu; varian harus milik produknya dan aktif. `bolehLama` berisi
  /// kunciBaris dari sale lama (revisi): baris itu tetap sah walau variannya kini nonaktif atau
  /// produknya baru diberi varian setelah sale dibuat.
  private async varianPerBaris(items: { productId: string; variantId?: string }[], bolehLama = new Set<string>()) {
    const semua = await this.prisma.productVariant.findMany({
      where: { productId: { in: [...new Set(items.map((i) => i.productId))] }, deletedAt: null },
    });
    return items.map((item) => {
      const lama = bolehLama.has(kunciBaris(item.productId, item.variantId));
      if (!item.variantId) {
        if (!lama && semua.some((v) => v.productId === item.productId && v.active)) {
          throw new DomainError('VARIANT_REQUIRED', 'Pilih rasa untuk produk ini.', { productId: item.productId });
        }
        return null;
      }
      const varian = semua.find((v) => v.id === item.variantId);
      if (!varian || varian.productId !== item.productId || (!varian.active && !lama)) {
        throw new DomainError('VARIANT_INVALID', 'Rasa yang dipilih tidak tersedia untuk produk ini.', {
          productId: item.productId,
          variantId: item.variantId,
        });
      }
      return varian;
    });
  }

  async createPaidSale(user: JwtPayload, dto: CreateSaleDto) {
    const existing = await this.prisma.sale.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
      include: { items: true },
    });
    if (existing) {
      return this.toSaleResponse(existing.id);
    }

    const shift = await this.prisma.shiftSession.findUnique({ where: { id: dto.shiftSessionId } });
    if (!shift) {
      throw new DomainError('SHIFT_NOT_OPEN', 'Shift tidak ditemukan.');
    }
    if (shift.status !== ShiftStatus.OPEN) {
      throw new DomainError('SHIFT_NOT_OPEN', 'Shift tidak sedang berjalan.');
    }
    if (user.role === UserRole.BOOTH_STAFF && shift.staffId !== user.sub) {
      throw new DomainError(
        'UNAUTHORIZED_BOOTH',
        'Shift ini bukan milik user yang login.',
      );
    }
    this.pastikanSudahTiba(user, shift);

    this.pastikanBuktiQris(user, dto);

    const productIds = dto.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({ where: { id: { in: productIds } } });
    const productById = new Map(products.map((p) => [p.id, p]));

    for (const item of dto.items) {
      const product = productById.get(item.productId);
      if (!product || !product.active) {
        throw new DomainError(
          'PRODUCT_INACTIVE',
          'Salah satu produk tidak aktif atau tidak ditemukan.',
          { productId: item.productId },
        );
      }
    }
    const varian = await this.varianPerBaris(dto.items);

    const saleId = randomUUID();
    const paidAt = new Date();
    const businessDate = businessDateOf(paidAt);

    // Retry loop membungkus TRANSAKSI (bukan cuma pembuatan nomornya) —
    // kalau constraint unik saleNo bentrok (dua Kasir submit nyaris
    // bersamaan), seluruh percobaan (termasuk potongan stok) di-rollback lalu
    // diulang dengan nomor baru, sama pola dgn StockReceiptsService.create.
    for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      try {
        await this.prisma.$transaction(async (tx) => {
      const saleNo = await this.nomorSaleBerikutnya(tx);
      const movementNos = await nomorMovementBerikutnyaBanyak(tx, 'MOV', dto.items.length);
      let subtotal = 0n;
      const saleItemsData: Prisma.SaleItemCreateManyInput[] = [];
      const movementsData: Prisma.StockMovementCreateManyInput[] = [];

      for (const [index, item] of dto.items.entries()) {
        const product = productById.get(item.productId)!;

        const decremented = await tx.boothStock.updateMany({
          where: {
            boothId: shift.boothId,
            productId: item.productId,
            qtyOnHand: { gte: item.qty },
          },
          data: {
            qtyOnHand: { decrement: item.qty },
            version: { increment: 1 },
          },
        });

        if (decremented.count !== 1) {
          const current = await tx.boothStock.findUnique({
            where: { boothId_productId: { boothId: shift.boothId, productId: item.productId } },
          });
          throw new DomainError(
            'INSUFFICIENT_STOCK',
            `Stok ${product.name} tidak cukup.`,
            { productId: item.productId, available: current?.qtyOnHand ?? 0, requested: item.qty },
          );
        }

        const lineTotal = product.sellPrice * BigInt(item.qty);
        subtotal += lineTotal;

        saleItemsData.push({
          id: randomUUID(),
          saleId,
          productId: item.productId,
          productNameSnapshot: product.name,
          variantId: varian[index]?.id ?? null,
          variantNameSnapshot: varian[index]?.name ?? null,
          unitPrice: product.sellPrice,
          qty: item.qty,
          lineTotal,
        });

        movementsData.push({
          id: randomUUID(),
          movementNo: movementNos[index],
          movementType: StockMovementType.SALE,
          productId: item.productId,
          qty: item.qty,
          fromBoothId: shift.boothId,
          toBoothId: null,
          referenceType: 'sale',
          referenceId: saleId,
          shiftSessionId: shift.id,
          businessDate,
          occurredAt: paidAt,
          createdBy: user.sub,
        });
      }

      const { discount, total } = this.applyDiscount(subtotal, dto.discount);
      const plan = this.resolvePaymentPlan(dto, total);

      await tx.sale.create({
        data: {
          id: saleId,
          saleNo,
          idempotencyKey: dto.idempotencyKey,
          boothId: shift.boothId,
          shiftSessionId: shift.id,
          staffId: user.sub,
          status: 'PAID',
          subtotal,
          discount,
          total,
          paymentMethod: plan.saleMethod,
          paidAt,
        },
      });

      await tx.saleItem.createMany({ data: saleItemsData });
      await tx.payment.createMany({
        data: plan.rows.map((r) => ({ saleId, method: r.method, amount: r.amount, paidAt, proofPhotoUrl: this.buktiUntuk(r.method, dto) })),
      });
      await tx.stockMovement.createMany({ data: movementsData });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: saleId,
        action: 'PAID',
        actorId: user.sub,
        actorName: user.username,
        note: `${saleNo} dibayar langsung — ${formatRupiah(total)}.`,
      });
        });
        break;
      } catch (err) {
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (!bentrokNomor || percobaan === MAKS_PERCOBAAN_NOMOR - 1) throw err;
      }
    }

    return this.toSaleResponse(saleId);
  }

  /// Diskon manual (nominal Rupiah, bukan promo/kupon bernama — belum ada
  /// katalog promo di sistem ini). `dto.discount` opsional, default 0.
  private applyDiscount(subtotal: bigint, discountInput?: number): { discount: bigint; total: bigint } {
    const discount = BigInt(discountInput ?? 0);
    if (discount < 0n) {
      throw new DomainError('INVALID_DISCOUNT', 'Diskon tidak boleh negatif.');
    }
    if (discount > subtotal) {
      throw new DomainError('INVALID_DISCOUNT', 'Diskon tidak boleh lebih besar dari subtotal.', {
        subtotal: Number(subtotal),
        discount: Number(discount),
      });
    }
    return { discount, total: subtotal - discount };
  }

  /// Satu dari dua bentuk WAJIB diisi client: `paymentMethod` (bayar satu
  /// metode penuh) atau `payments` (Split, >=2 baris, jumlahnya harus PAS
  /// sama dengan total — tidak ada toleransi pembulatan karena Rupiah
  /// integer). `Sale.paymentMethod` jadi SPLIT kalau lewat jalur Split;
  /// pecahan sebenarnya selalu di baris-baris Payment, bukan di situ.
  private resolvePaymentPlan(
    dto: { paymentMethod?: PaymentMethod; payments?: PaymentSplitDto[] },
    total: bigint,
  ): PaymentPlan {
    if (dto.payments && dto.payments.length > 0) {
      const sum = dto.payments.reduce((acc, p) => acc + BigInt(p.amount), 0n);
      if (sum !== total) {
        throw new DomainError('PAYMENT_AMOUNT_MISMATCH', 'Total pecahan pembayaran Split tidak sama dengan total tagihan.', {
          total: Number(total),
          sum: Number(sum),
        });
      }
      return {
        saleMethod: PaymentMethod.SPLIT,
        rows: dto.payments.map((p) => ({ method: p.method, amount: BigInt(p.amount) })),
      };
    }
    if (dto.paymentMethod) {
      return { saleMethod: dto.paymentMethod, rows: [{ method: dto.paymentMethod, amount: total }] };
    }
    throw new DomainError('PAYMENT_METHOD_REQUIRED', 'Metode pembayaran (paymentMethod atau payments) wajib diisi.');
  }

  /// Petugas booth wajib melampirkan foto bukti bayar kalau ada pembayaran
  /// QRIS (penuh atau porsi QRIS di Split). Dicek dari dto, sebelum stok
  /// disentuh. Admin (createPaidSale dari Admin Web) tidak diwajibkan.
  private pastikanBuktiQris(
    user: JwtPayload,
    dto: { paymentMethod?: PaymentMethod; payments?: PaymentSplitDto[]; qrisProofPhotoUrl?: string },
  ) {
    if (user.role !== UserRole.BOOTH_STAFF || dto.qrisProofPhotoUrl) return;
    const adaQris = dto.payments?.length
      ? dto.payments.some((p) => p.method === PaymentMethod.QRIS)
      : dto.paymentMethod === PaymentMethod.QRIS;
    if (adaQris) {
      throw new DomainError('QRIS_PROOF_REQUIRED', 'Foto bukti bayar QRIS wajib dilampirkan.');
    }
  }

  /// Foto bukti hanya ditempel di baris Payment QRIS, bukan baris Tunai.
  private buktiUntuk(method: PaymentMethod, dto: { qrisProofPhotoUrl?: string }): string | null {
    return method === PaymentMethod.QRIS ? dto.qrisProofPhotoUrl ?? null : null;
  }

  /// "Simpan Draft" — Sale PENDING, item & harga di-snapshot, TAPI stok
  /// BELUM dipotong dan belum ada Payment (metode bayar belum ditentukan).
  /// Baru menyentuh stok saat payDraftSale() dipanggil.
  async createDraftSale(user: JwtPayload, dto: CreateDraftSaleDto) {
    const existing = await this.prisma.sale.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
    if (existing) {
      return this.toSaleResponse(existing.id);
    }

    const shift = await this.prisma.shiftSession.findUnique({ where: { id: dto.shiftSessionId } });
    if (!shift) {
      throw new DomainError('SHIFT_NOT_OPEN', 'Shift tidak ditemukan.');
    }
    if (shift.status !== ShiftStatus.OPEN) {
      throw new DomainError('SHIFT_NOT_OPEN', 'Shift tidak sedang berjalan.');
    }
    if (user.role === UserRole.BOOTH_STAFF && shift.staffId !== user.sub) {
      throw new DomainError('UNAUTHORIZED_BOOTH', 'Shift ini bukan milik user yang login.');
    }
    this.pastikanSudahTiba(user, shift);

    const productIds = dto.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({ where: { id: { in: productIds } } });
    const productById = new Map(products.map((p) => [p.id, p]));
    for (const item of dto.items) {
      const product = productById.get(item.productId);
      if (!product || !product.active) {
        throw new DomainError('PRODUCT_INACTIVE', 'Salah satu produk tidak aktif atau tidak ditemukan.', {
          productId: item.productId,
        });
      }
    }

    const varian = await this.varianPerBaris(dto.items);

    const saleId = randomUUID();

    let subtotal = 0n;
    const saleItemsData: Prisma.SaleItemCreateManyInput[] = [];
    for (const [index, item] of dto.items.entries()) {
      const product = productById.get(item.productId)!;
      const lineTotal = product.sellPrice * BigInt(item.qty);
      subtotal += lineTotal;
      saleItemsData.push({
        id: randomUUID(),
        saleId,
        productId: item.productId,
        productNameSnapshot: product.name,
        variantId: varian[index]?.id ?? null,
        variantNameSnapshot: varian[index]?.name ?? null,
        unitPrice: product.sellPrice,
        qty: item.qty,
        lineTotal,
      });
    }

    const { discount, total } = this.applyDiscount(subtotal, dto.discount);

    for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const saleNo = await this.nomorSaleBerikutnya(tx);

          await tx.sale.create({
            data: {
              id: saleId,
              saleNo,
              idempotencyKey: dto.idempotencyKey,
              boothId: shift.boothId,
              shiftSessionId: shift.id,
              staffId: user.sub,
              status: SaleStatus.PENDING,
              subtotal,
              discount,
              total,
              paymentMethod: null,
            },
          });
          await tx.saleItem.createMany({ data: saleItemsData });

          await this.activityLog.record(tx, {
            entityType: 'sale',
            entityId: saleId,
            action: 'CREATE',
            actorId: user.sub,
            actorName: user.username,
            note: `${saleNo} disimpan sebagai draft — ${formatRupiah(total)}, belum dibayar.`,
          });
        });
        break;
      } catch (err) {
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (!bentrokNomor || percobaan === MAKS_PERCOBAAN_NOMOR - 1) throw err;
      }
    }

    return this.toDraftResponse(saleId);
  }

  /// Daftar draft (PENDING) milik Booth staff yang login — dipakai layar
  /// Kasir utk "lanjutkan" transaksi yang sempat disimpan tapi belum dibayar.
  async listDrafts(boothId: string) {
    const drafts = await this.prisma.sale.findMany({
      where: { boothId, status: SaleStatus.PENDING },
      include: { items: true },
      orderBy: { createdAt: 'desc' },
    });
    return drafts.map((s) => this.toDraftShape(s));
  }

  /// Melunasi draft — DI SINI stok baru benar-benar dipotong (BR-002 no
  /// negative stock, sama seperti createPaidSale), bukan saat draft dibuat.
  async payDraftSale(user: JwtPayload, saleId: string, dto: PayDraftSaleDto) {
    const sale = await this.prisma.sale.findUnique({ where: { id: saleId }, include: { items: true } });
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Draft tidak ditemukan.');
    }
    if (user.role === UserRole.BOOTH_STAFF && sale.staffId !== user.sub) {
      throw new DomainError('UNAUTHORIZED_BOOTH', 'Draft ini bukan milik user yang login.');
    }
    if (sale.status === SaleStatus.PAID) {
      // Idempotent terhadap double-tap tombol Bayar.
      return this.toSaleResponse(sale.id);
    }
    if (sale.status !== SaleStatus.PENDING) {
      throw new DomainError('DRAFT_NOT_PAYABLE', 'Draft ini sudah tidak bisa dibayar.', { status: sale.status });
    }

    const shift = await this.prisma.shiftSession.findUniqueOrThrow({ where: { id: sale.shiftSessionId } });
    if (shift.status !== ShiftStatus.OPEN) {
      throw new DomainError('SHIFT_NOT_OPEN', 'Shift untuk draft ini sudah tidak berjalan.');
    }

    // Produk bisa dinonaktifkan (rem darurat) SETELAH draft dibuat — cek ulang
    // di sini, bukan cuma saat createDraftSale.
    const nonaktif = await this.prisma.product.findFirst({
      where: { id: { in: sale.items.map((i) => i.productId) }, active: false },
    });
    if (nonaktif) {
      throw new DomainError('PRODUCT_INACTIVE', `Produk "${nonaktif.name}" sudah dinonaktifkan, hapus dari draft dulu.`, {
        productId: nonaktif.id,
      });
    }

    this.pastikanBuktiQris(user, dto);
    const plan = this.resolvePaymentPlan(dto, sale.total);
    const paidAt = new Date();
    const businessDate = businessDateOf(paidAt);

    for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      try {
        await this.prisma.$transaction(async (tx) => {
      // Klaim draft dulu, SEBELUM stok disentuh: cek status di luar transaksi
      // (di atas) tidak cukup — dua request bersamaan (double-tap, retry)
      // sama-sama lolos cek itu lalu memotong stok dua kali. UPDATE bersyarat
      // ini mengunci baris sale; request kedua menunggu, lalu mendapati
      // status sudah bukan PENDING (count 0) dan tidak memotong apa pun.
      const klaim = await tx.sale.updateMany({
        where: { id: sale.id, status: SaleStatus.PENDING },
        data: { status: SaleStatus.PAID, paidAt, paymentMethod: plan.saleMethod },
      });
      if (klaim.count !== 1) {
        throw new DomainError('DRAFT_ALREADY_PAID', 'Draft ini sudah dibayar.');
      }

      const movementNos = await nomorMovementBerikutnyaBanyak(tx, 'MOV', sale.items.length);
      const movementsData: Prisma.StockMovementCreateManyInput[] = [];
      for (const [index, item] of sale.items.entries()) {
        const decremented = await tx.boothStock.updateMany({
          where: { boothId: sale.boothId, productId: item.productId, qtyOnHand: { gte: item.qty } },
          data: { qtyOnHand: { decrement: item.qty }, version: { increment: 1 } },
        });
        if (decremented.count !== 1) {
          const current = await tx.boothStock.findUnique({
            where: { boothId_productId: { boothId: sale.boothId, productId: item.productId } },
          });
          throw new DomainError('INSUFFICIENT_STOCK', `Stok ${item.productNameSnapshot} tidak cukup.`, {
            productId: item.productId,
            available: current?.qtyOnHand ?? 0,
            requested: item.qty,
          });
        }
        movementsData.push({
          id: randomUUID(),
          movementNo: movementNos[index],
          movementType: StockMovementType.SALE,
          productId: item.productId,
          qty: item.qty,
          fromBoothId: sale.boothId,
          toBoothId: null,
          referenceType: 'sale',
          referenceId: sale.id,
          shiftSessionId: sale.shiftSessionId,
          businessDate,
          occurredAt: paidAt,
          createdBy: user.sub,
        });
      }

      await tx.stockMovement.createMany({ data: movementsData });
      await tx.payment.createMany({
        data: plan.rows.map((r) => ({ saleId: sale.id, method: r.method, amount: r.amount, paidAt, proofPhotoUrl: this.buktiUntuk(r.method, dto) })),
      });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        action: 'PAID',
        actorId: user.sub,
        actorName: user.username,
        note: `${sale.saleNo} dibayar (${plan.saleMethod}) — ${formatRupiah(sale.total)}.`,
      });
        });
        break;
      } catch (err) {
        // Kalah balapan dengan request bayar lain untuk draft yang sama —
        // idempotent, sama seperti cek status PAID di atas.
        if (err instanceof DomainError && err.code === 'DRAFT_ALREADY_PAID') {
          return this.toSaleResponse(sale.id);
        }
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (!bentrokNomor || percobaan === MAKS_PERCOBAAN_NOMOR - 1) throw err;
      }
    }

    return this.toSaleResponse(sale.id);
  }

  /// Buang draft yang tidak jadi dipakai — HARD DELETE aman di sini karena
  /// draft belum pernah menyentuh stok/kas (belum "posted", beda dari Sale
  /// PAID yang tidak boleh dihapus, cuma boleh Void — AGENTS.md).
  async deleteDraft(user: JwtPayload, saleId: string) {
    const sale = await this.prisma.sale.findUnique({ where: { id: saleId } });
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Draft tidak ditemukan.');
    }
    if (user.role === UserRole.BOOTH_STAFF && sale.staffId !== user.sub) {
      throw new DomainError('UNAUTHORIZED_BOOTH', 'Draft ini bukan milik user yang login.');
    }
    if (sale.status !== SaleStatus.PENDING) {
      throw new DomainError('DRAFT_NOT_DELETABLE', 'Hanya draft (belum dibayar) yang bisa dihapus.', {
        status: sale.status,
      });
    }
    await this.prisma.$transaction([
      this.prisma.saleItem.deleteMany({ where: { saleId } }),
      this.prisma.sale.delete({ where: { id: saleId } }),
    ]);
    return { id: saleId, deleted: true };
  }

  /// Sales list untuk Admin (05-feature-specification.md §B7). Hanya
  /// menampilkan versi efektif (terbaru) per transaction_group_id — versi
  /// lama yang sudah direvisi disembunyikan dari list ini (tetap terlihat
  /// di Riwayat & Koreksi Data), sesuai "effective sale versions"
  /// (docs/spec/24-data-consistency-correction-reversal.md §14).
  /// List Transaksi Booth - Kasir, dipaginasi di server (bukan ambil semua
  /// lalu difilter di klien — lihat percakapan soal performa saat data
  /// banyak). Sale yang sudah direvisi TIDAK pernah statusnya berubah jadi
  /// selain PAID/VOIDED (beda dari StockReceipt yang punya status REVISED
  /// eksplisit) — satu-satunya penanda "versi lama yang sudah digantikan"
  /// adalah `revisionOfId` di versi BARUNYA. Makanya versi efektifnya
  /// dihitung dengan cara "buang semua id yang muncul sebagai revisionOfId
  /// sale lain", BUKAN `effectiveByGroup()` (yang cuma benar kalau seluruh
  /// riwayat satu grup kebetulan ada di satu halaman/window yang sama —
  /// tidak valid lagi begitu query-nya dipaginasi).
  async findAll(
    user?: JwtPayload,
    params?: {
      page?: number;
      limit?: number;
      search?: string;
      status?: SaleStatus;
      boothId?: string;
      staffId?: string;
      dari?: Date;
      sampai?: Date;
    },
  ) {
    const page = Math.max(1, params?.page ?? 1);
    const limit = Math.min(100, Math.max(1, params?.limit ?? 20));

    const revisedAwayIds = await this.idSaleYangDirevisi();

    const where: Prisma.SaleWhereInput = {
      status: params?.status ?? { in: [SaleStatus.PAID, SaleStatus.VOIDED] },
      ...(revisedAwayIds.length ? { id: { notIn: revisedAwayIds } } : {}),
      // Filter boothId/staffId dari query hanya untuk Admin/Owner.
      ...(user?.role === UserRole.BOOTH_STAFF
        ? lingkupBarista(user)
        : {
            ...(params?.boothId ? { boothId: params.boothId } : {}),
            ...(params?.staffId ? { staffId: params.staffId } : {}),
          }),
      ...(params?.dari || params?.sampai
        ? {
            createdAt: {
              ...(params?.dari ? { gte: params.dari } : {}),
              ...(params?.sampai ? { lte: params.sampai } : {}),
            },
          }
        : {}),
      ...(params?.search
        ? {
            OR: [
              { saleNo: { contains: params.search, mode: 'insensitive' } },
              { staff: { fullName: { contains: params.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [total, sales] = await Promise.all([
      this.prisma.sale.count({ where }),
      this.prisma.sale.findMany({
        where,
        include: INCLUDE_DAFTAR,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return { rows: sales.map(barisDaftar), total, page, limit };
  }

  /// Versi lama sale yang sudah direvisi (mis. Ganti Metode Bayar): bisa tetap berstatus PAID, jadi
  /// harus dibuang dari daftar dan jumlah supaya tidak terhitung dua kali dengan versi barunya.
  private async idSaleYangDirevisi(): Promise<string[]> {
    const revisi = await this.prisma.sale.findMany({ where: { revisionOfId: { not: null } }, select: { revisionOfId: true } });
    return revisi.map((r) => r.revisionOfId).filter((id): id is string => !!id);
  }

  /// Riwayat Penjualan Barista (layar Riwayat, kartu Beranda, PDF): penjualan lunas pada periode
  /// berjalan WIB, dalam lingkup Barista. Ringkasan dihitung database untuk SELURUH periode;
  /// `batasBaris` hanya membatasi daftar (layar 100 terbaru, PDF semua).
  async riwayatSaya(user: JwtPayload, periode: PeriodeBerjalan, batasBaris?: number) {
    const { awal, akhir, label } = periodeBerjalanJakarta(periode);
    const direvisi = await this.idSaleYangDirevisi();
    const where: Prisma.SaleWhereInput = {
      status: SaleStatus.PAID,
      ...(direvisi.length ? { id: { notIn: direvisi } } : {}),
      ...lingkupBarista(user),
      paidAt: { gte: awal, lt: akhir },
    };
    const [jumlah, bayar, cup, sales, booth] = await Promise.all([
      this.prisma.sale.aggregate({ where, _count: true, _sum: { total: true } }),
      this.prisma.payment.groupBy({ by: ['method'], where: { status: PaymentStatus.POSTED, sale: where }, _sum: { amount: true } }),
      this.prisma.saleItem.aggregate({ where: { sale: where }, _sum: { qty: true } }),
      this.prisma.sale.findMany({ where, include: INCLUDE_DAFTAR, orderBy: { paidAt: 'desc' }, take: batasBaris }),
      user.boothId ? this.prisma.booth.findUnique({ where: { id: user.boothId }, select: { name: true } }) : null,
    ]);
    const perMetode = (m: PaymentMethod) => Number(bayar.find((b) => b.method === m)?._sum.amount ?? 0);
    return {
      boothName: booth?.name ?? null,
      periode: { kode: periode, label, dari: awal, sampai: akhir },
      ringkasan: {
        transaksi: jumlah._count,
        omzet: Number(jumlah._sum.total ?? 0),
        cup: cup._sum.qty ?? 0,
        tunai: perMetode(PaymentMethod.CASH),
        qris: perMetode(PaymentMethod.QRIS),
      },
      rows: sales.map(barisDaftar),
    };
  }

  /// Tab "Riwayat Penjualan" di halaman Booth — daftar transaksi sebulan
  /// (opsional disaring ke satu Booth) plus Rekap Harian per shift. Berbeda
  /// dari `findAll()` (list global, dibatasi 200 baris terbaru tanpa filter
  /// periode): endpoint ini justru dibangun untuk analisa "shift Pagi vs
  /// Malam" (lihat docs/spec/26-monitoring-realtime.md),
  /// jadi filternya per bulan dan tiap baris membawa nama shift-nya.
  async riwayatBooth(params: { boothId?: string; bulan: number; tahun: number }) {
    const { boothId, bulan, tahun } = params;
    const { awal, akhir } = batasBulanJakarta(bulan, tahun);

    const sales = await this.prisma.sale.findMany({
      where: {
        status: { in: [SaleStatus.PAID, SaleStatus.VOIDED] },
        paidAt: { gte: awal, lt: akhir },
        ...(boothId ? { boothId } : {}),
      },
      include: {
        booth: true,
        staff: true,
        items: true,
        shiftSession: { include: { shiftTemplate: true } },
      },
      orderBy: { paidAt: 'desc' },
    });

    const effective = effectiveByGroup(sales).sort(
      (a, b) => (b.paidAt?.getTime() ?? 0) - (a.paidAt?.getTime() ?? 0),
    );

    const rows = effective.map((s) => ({
      id: s.id,
      saleNo: s.saleNo,
      boothId: s.boothId,
      boothName: s.booth.name,
      staffName: s.staff.fullName,
      shift: s.shiftSession.shiftTemplate.name,
      status: s.status,
      total: Number(s.total),
      cupCount: s.items.reduce((sum, i) => sum + i.qty, 0),
      paymentMethod: s.paymentMethod,
      paidAt: s.paidAt,
    }));

    // Rekap Harian dikelompokkan per tanggal bisnis Jakarta, lalu per shift di
    // dalamnya — hanya sale PAID yang menyumbang omzet/cup (VOIDED tetap
    // tampil di `rows` sebagai riwayat, tapi tidak pernah terjadi secara
    // bisnis, konsisten dengan `DashboardService.getAdminDashboard`).
    const harian = new Map<string, Map<string, { cup: number; omzet: number }>>();
    for (const s of effective) {
      if (s.status !== SaleStatus.PAID || !s.paidAt) continue;
      const tanggal = businessDateKeyJakarta(s.paidAt);
      const shiftName = s.shiftSession.shiftTemplate.name;
      if (!harian.has(tanggal)) harian.set(tanggal, new Map());
      const perShift = harian.get(tanggal)!;
      const cur = perShift.get(shiftName) ?? { cup: 0, omzet: 0 };
      cur.cup += s.items.reduce((sum, i) => sum + i.qty, 0);
      cur.omzet += Number(s.total);
      perShift.set(shiftName, cur);
    }

    const rekapHarian = [...harian.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([tanggal, perShiftMap]) => {
        const perShift = [...perShiftMap.entries()].map(([shift, v]) => ({
          shift,
          cup: v.cup,
          omzet: v.omzet,
        }));
        return {
          tanggal,
          cup: perShift.reduce((sum, x) => sum + x.cup, 0),
          omzet: perShift.reduce((sum, x) => sum + x.omzet, 0),
          perShift,
        };
      });

    return { periode: { bulan, tahun }, rows, rekapHarian };
  }

  /// Detail satu sale untuk modal koreksi Admin Web.
  async findOne(id: string) {
    const sale = await this.prisma.sale.findUnique({
      where: { id },
      include: {
        booth: true,
        staff: true,
        items: true,
        payments: true,
        shiftSession: { include: { shiftTemplate: true } },
      },
    });
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Sale tidak ditemukan.');
    }
    const postedPayments = sale.payments.filter((p) => p.status === PaymentStatus.POSTED);
    // >1 baris posted = Split — activePayment tunggal cuma dipakai kalau
    // pas satu (jangan salah tampil CASH padahal sale-nya Split, lihat
    // percakapan yang menemukan ini).
    const paymentMethodDisplay: PaymentMethod =
      postedPayments.length > 1 ? PaymentMethod.SPLIT : postedPayments[0]?.method ?? sale.paymentMethod ?? PaymentMethod.CASH;
    const revisionOf = sale.revisionOfId
      ? await this.prisma.sale.findUnique({ where: { id: sale.revisionOfId }, select: { saleNo: true } })
      : null;
    return {
      id: sale.id,
      saleNo: sale.saleNo,
      boothId: sale.boothId,
      boothName: sale.booth.name,
      staffName: sale.staff.fullName,
      shiftLabel: sale.shiftSession.shiftTemplate.name,
      status: sale.status,
      subtotal: Number(sale.subtotal),
      discount: Number(sale.discount),
      total: Number(sale.total),
      paymentMethod: paymentMethodDisplay,
      versionNo: sale.versionNo,
      revisionOfSaleNo: revisionOf?.saleNo ?? null,
      paidAt: sale.paidAt,
      voidedAt: sale.voidedAt,
      voidReason: sale.voidReason,
      createdAt: sale.createdAt,
      latitude: sale.latitude === null ? null : Number(sale.latitude),
      longitude: sale.longitude === null ? null : Number(sale.longitude),
      locationCapturedAt: sale.locationCapturedAt,
      payments: sale.payments.map((p) => ({
        id: p.id,
        method: p.method,
        amount: Number(p.amount),
        status: p.status,
        paidAt: p.paidAt,
        proofPhotoUrl: p.proofPhotoUrl,
      })),
      items: sale.items.map((i) => ({
        productId: i.productId,
        productName: i.productNameSnapshot,
        variantId: i.variantId,
        variantName: i.variantNameSnapshot,
        unitPrice: Number(i.unitPrice),
        qty: i.qty,
        lineTotal: Number(i.lineTotal),
      })),
    };
  }

  /// TX-03.A — Impact Preview untuk Void Sale (§6).
  async previewVoidSale(saleId: string) {
    const sale = await this.loadVoidableSale(saleId);
    return this.buildVoidImpact(sale);
  }

  /// TX-03.A — Void Sale. Reverse seluruh stock ke Booth, reverse payment,
  /// original sale tetap ada dengan status VOIDED (DC-004, COR-01).
  async voidSale(user: JwtPayload, saleId: string, dto: VoidSaleDto) {
    const existing = await this.corrections.findExistingByIdempotencyKey(dto.idempotencyKey);
    if (existing) {
      return this.toSaleResponse(existing.entityId);
    }

    const sale = await this.loadVoidableSale(saleId);
    this.corrections.validateReason(dto.reasonCode, dto.reasonNote);
    const impact = this.buildVoidImpact(sale);
    const voidedAt = new Date();
    const businessDate = businessDateOf(voidedAt);

    for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      try {
        await this.prisma.$transaction(async (tx) => {
      for (const delta of impact.stockDeltas) {
        await tx.boothStock.upsert({
          where: { boothId_productId: { boothId: sale.boothId, productId: delta.productId } },
          create: { boothId: sale.boothId, productId: delta.productId, qtyOnHand: delta.qtyDelta },
          update: { qtyOnHand: { increment: delta.qtyDelta }, version: { increment: 1 } },
        });

        await tx.stockMovement.create({
          data: {
            movementNo: await nomorMovementBerikutnya(tx, 'MOV'),
            movementType: StockMovementType.VOID_REVERSAL,
            productId: delta.productId,
            qty: delta.qtyDelta,
            toBoothId: sale.boothId,
            referenceType: 'sale_void',
            referenceId: sale.id,
            shiftSessionId: sale.shiftSessionId,
            businessDate,
            occurredAt: voidedAt,
            createdBy: user.sub,
          },
        });
      }

      await tx.sale.update({
        where: { id: sale.id },
        data: {
          status: SaleStatus.VOIDED,
          voidedAt,
          voidReason: dto.reasonNote ? `${dto.reasonCode}: ${dto.reasonNote}` : dto.reasonCode,
        },
      });

      await tx.payment.updateMany({
        where: { saleId: sale.id, status: PaymentStatus.POSTED },
        data: { status: PaymentStatus.REVERSED },
      });

      await this.corrections.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        transactionGroupId: sale.transactionGroupId,
        correctionType: 'VOID',
        originalVersionId: sale.id,
        reasonCode: dto.reasonCode,
        reasonNote: dto.reasonNote,
        impactSnapshot: impact,
        createdById: user.sub,
        idempotencyKey: dto.idempotencyKey,
      });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        action: 'VOID',
        actorId: user.sub,
        actorName: user.username,
        note: `${sale.saleNo} dibatalkan — ${dto.reasonCode}${dto.reasonNote ? `: ${dto.reasonNote}` : ''}.`,
      });
        });
        break;
      } catch (err) {
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (!bentrokNomor || percobaan === MAKS_PERCOBAAN_NOMOR - 1) throw err;
      }
    }

    return this.toSaleResponse(sale.id);
  }

  /// TX-03.B/C — Impact Preview untuk Revisi Sale (§6).
  async previewReviseSale(saleId: string, dto: Pick<ReviseSaleDto, 'items' | 'paymentMethod'>) {
    const sale = await this.loadVoidableSale(saleId);
    const { impact } = await this.buildRevisionPlan(sale, dto.items);
    return impact;
  }

  /// TX-03.B/C/D — Revisi qty/produk/payment sekaligus. Atomic: reverse V1,
  /// post V2 dengan transaction_group_id yang sama + version_no+1
  /// (DC-003, COR-02).
  async reviseSale(user: JwtPayload, saleId: string, dto: ReviseSaleDto) {
    const existing = await this.corrections.findExistingByIdempotencyKey(dto.idempotencyKey);
    if (existing) {
      return this.toSaleResponse(existing.replacementVersionId ?? existing.entityId);
    }

    const sale = await this.loadVoidableSale(saleId);
    this.corrections.validateReason(dto.reasonCode, dto.reasonNote);
    const { impact, newItemsData, newTotal, activePayment } = await this.buildRevisionPlan(
      sale,
      dto.items,
    );
    // `sale` di sini datang dari loadVoidableSale(), yang mensyaratkan
    // status PAID — Sale PAID selalu punya paymentMethod terisi (cuma
    // PENDING/draft yang null, lihat SalesService.createDraftSale), jadi
    // non-null assertion ini aman.
    const paymentMethod = dto.paymentMethod ?? sale.paymentMethod!;
    const revisedAt = new Date();
    const businessDate = businessDateOf(sale.paidAt ?? revisedAt);
    let newSaleId = '';

    try {
      for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      newSaleId = randomUUID();
      try {
      await this.prisma.$transaction(async (tx) => {
      const newSaleNo = await this.nomorSaleBerikutnya(tx);
      for (const delta of impact.stockDeltas) {
        if (delta.qtyDelta > 0) {
          const decremented = await tx.boothStock.updateMany({
            where: { boothId: sale.boothId, productId: delta.productId, qtyOnHand: { gte: delta.qtyDelta } },
            data: { qtyOnHand: { decrement: delta.qtyDelta }, version: { increment: 1 } },
          });
          if (decremented.count !== 1) {
            throw new DomainError('INSUFFICIENT_STOCK', `Stok ${delta.productName} tidak cukup untuk revisi.`, {
              productId: delta.productId,
            });
          }
          await tx.stockMovement.create({
            data: {
              movementNo: await nomorMovementBerikutnya(tx, 'MOV'),
              movementType: StockMovementType.SALE,
              productId: delta.productId,
              qty: delta.qtyDelta,
              fromBoothId: sale.boothId,
              referenceType: 'sale_revision',
              referenceId: newSaleId,
              shiftSessionId: sale.shiftSessionId,
              businessDate,
              occurredAt: revisedAt,
              createdBy: user.sub,
            },
          });
        } else if (delta.qtyDelta < 0) {
          await tx.boothStock.upsert({
            where: { boothId_productId: { boothId: sale.boothId, productId: delta.productId } },
            create: { boothId: sale.boothId, productId: delta.productId, qtyOnHand: -delta.qtyDelta },
            update: { qtyOnHand: { increment: -delta.qtyDelta }, version: { increment: 1 } },
          });
          await tx.stockMovement.create({
            data: {
              movementNo: await nomorMovementBerikutnya(tx, 'MOV'),
              movementType: StockMovementType.VOID_REVERSAL,
              productId: delta.productId,
              qty: -delta.qtyDelta,
              toBoothId: sale.boothId,
              referenceType: 'sale_revision',
              referenceId: newSaleId,
              shiftSessionId: sale.shiftSessionId,
              businessDate,
              occurredAt: revisedAt,
              createdBy: user.sub,
            },
          });
        }
      }

      await tx.sale.create({
        data: {
          id: newSaleId,
          saleNo: newSaleNo,
          idempotencyKey: dto.idempotencyKey,
          boothId: sale.boothId,
          shiftSessionId: sale.shiftSessionId,
          staffId: sale.staffId,
          status: SaleStatus.PAID,
          subtotal: newTotal,
          discount: 0n,
          total: newTotal,
          paymentMethod,
          paidAt: sale.paidAt,
          transactionGroupId: sale.transactionGroupId,
          versionNo: sale.versionNo + 1,
          revisionOfId: sale.id,
        },
      });
      await tx.saleItem.createMany({ data: newItemsData.map((item) => ({ ...item, saleId: newSaleId })) });

      if (activePayment) {
        await tx.payment.update({ where: { id: activePayment.id }, data: { status: PaymentStatus.SUPERSEDED } });
      }
      await tx.payment.create({
        data: {
          saleId: newSaleId,
          method: paymentMethod,
          amount: newTotal,
          paidAt: revisedAt,
          transactionGroupId: activePayment?.transactionGroupId ?? randomUUID(),
          versionNo: (activePayment?.versionNo ?? 0) + 1,
          revisionOfId: activePayment?.id ?? null,
          // Metode tetap QRIS → foto bukti versi lama tetap berlaku.
          proofPhotoUrl:
            paymentMethod === PaymentMethod.QRIS && activePayment?.method === PaymentMethod.QRIS
              ? activePayment.proofPhotoUrl
              : null,
        },
      });

      await this.corrections.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        transactionGroupId: sale.transactionGroupId,
        correctionType: 'REVISION',
        originalVersionId: sale.id,
        replacementVersionId: newSaleId,
        reasonCode: dto.reasonCode,
        reasonNote: dto.reasonNote,
        impactSnapshot: impact,
        createdById: user.sub,
        idempotencyKey: dto.idempotencyKey,
      });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: newSaleId,
        action: 'POST_REVISION',
        actorId: user.sub,
        actorName: user.username,
        note: `Revisi dari ${sale.saleNo} — ${dto.reasonCode}${dto.reasonNote ? `: ${dto.reasonNote}` : ''}.`,
      });
      });
      break;
      } catch (err) {
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (bentrokNomor && percobaan < MAKS_PERCOBAAN_NOMOR - 1) continue;
        throw err;
      }
      }
    } catch (err) {
      if (err instanceof DomainError && err.code === 'INSUFFICIENT_STOCK') {
        const reconciliationCase = await this.reconciliationCases.create({
          sourceEntityType: 'sale',
          sourceEntityId: sale.id,
          severity: 'CRITICAL',
          reasonCode: dto.reasonCode,
          details: { impact, error: err.message, correctionInput: dto },
        });
        throw new DomainError(
          'RECONCILIATION_REQUIRED',
          `Revisi tidak bisa diterapkan otomatis karena stok Booth akan negatif. Dibuat kasus rekonsiliasi ${reconciliationCase.caseNo}.`,
          { caseId: reconciliationCase.id, caseNo: reconciliationCase.caseNo },
        );
      }
      throw err;
    }

    return this.toSaleResponse(newSaleId);
  }

  /// TX-04 — Revisi metode pembayaran saja. Tidak ada stock/omzet effect
  /// (COR-03): hanya ledger Payment yang berubah. SEMUA baris Payment POSTED
  /// di-supersede (sale Split punya dua) lalu diganti baris baru sesuai rencana
  /// bayar yang sama dengan saat bayar (Tunai / QRIS / Split). `Sale.paymentMethod`
  /// ikut diperbarui karena itu ringkasan yang ditampilkan di daftar & laporan.
  ///
  /// Barista boleh (permintaan client 2026-10-05) tapi hanya untuk sale di shift
  /// AKTIF miliknya sendiri — setelah Check-Out kas shift sudah disetor, jadi
  /// terkunci — dengan alasan wajib dan foto bukti kalau metode barunya QRIS.
  async revisePayment(user: JwtPayload, saleId: string, dto: RevisePaymentDto) {
    const existing = await this.corrections.findExistingByIdempotencyKey(dto.idempotencyKey);
    if (existing) {
      return this.toSaleResponse(saleId);
    }

    const sale = await this.loadVoidableSale(saleId);
    if (user.role === UserRole.BOOTH_STAFF) {
      await this.pastikanSaleDiShiftAktif(user, sale);
      if (!dto.reasonNote?.trim()) {
        throw new DomainError('REASON_NOTE_REQUIRED', 'Alasan ganti metode bayar wajib diisi.');
      }
    }
    this.corrections.validateReason(dto.reasonCode, dto.reasonNote);
    const plan = this.resolvePaymentPlan({ paymentMethod: dto.method, payments: dto.payments }, sale.total);
    this.pastikanBuktiQris(user, { paymentMethod: dto.method, payments: dto.payments, qrisProofPhotoUrl: dto.qrisProofPhotoUrl });

    const activePayments = sale.payments.filter((p) => p.status === PaymentStatus.POSTED);
    const ringkas = (rows: { method: PaymentMethod; amount: bigint }[]) =>
      rows.map((r) => `${r.method}:${r.amount}`).sort().join('|');
    if (ringkas(activePayments) === ringkas(plan.rows)) {
      throw new DomainError('PAYMENT_UNCHANGED', 'Metode bayar baru sama dengan yang tercatat.');
    }
    // Admin tidak wajib foto: bukti QRIS lama (kalau ada) tetap menempel ke baris QRIS baru.
    const buktiLama = activePayments.find((p) => p.method === PaymentMethod.QRIS)?.proofPhotoUrl ?? null;
    const pertama = activePayments[0] ?? null;
    const transactionGroupId = pertama?.transactionGroupId ?? randomUUID();
    const versionNo = Math.max(0, ...activePayments.map((p) => p.versionNo)) + 1;
    const label = (rows: { method: PaymentMethod; amount: bigint }[]) =>
      rows.length > 1 ? `Split (${rows.map((r) => `${r.method} Rp${r.amount}`).join(' + ')})` : (rows[0]?.method ?? sale.paymentMethod ?? '-');

    await this.prisma.$transaction(async (tx) => {
      if (activePayments.length > 0) {
        await tx.payment.updateMany({
          where: { id: { in: activePayments.map((p) => p.id) } },
          data: { status: PaymentStatus.SUPERSEDED },
        });
      }
      await tx.payment.createMany({
        data: plan.rows.map((r) => ({
          saleId: sale.id,
          method: r.method,
          amount: r.amount,
          transactionGroupId,
          versionNo,
          revisionOfId: activePayments.find((p) => p.method === r.method)?.id ?? pertama?.id ?? null,
          proofPhotoUrl: r.method === PaymentMethod.QRIS ? dto.qrisProofPhotoUrl ?? buktiLama : null,
        })),
      });
      await tx.sale.update({ where: { id: sale.id }, data: { paymentMethod: plan.saleMethod } });

      await this.corrections.record(tx, {
        entityType: 'payment',
        entityId: pertama?.id ?? sale.id,
        transactionGroupId: pertama?.transactionGroupId ?? sale.transactionGroupId,
        correctionType: 'PAYMENT_CORRECTION',
        originalVersionId: pertama?.id ?? null,
        reasonCode: dto.reasonCode,
        reasonNote: dto.reasonNote,
        impactSnapshot: {
          from: activePayments.map((p) => ({ method: p.method, amount: Number(p.amount) })),
          to: plan.rows.map((r) => ({ method: r.method, amount: Number(r.amount) })),
        },
        createdById: user.sub,
        idempotencyKey: dto.idempotencyKey,
      });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        action: 'PAYMENT_METHOD_CHANGED',
        actorId: user.sub,
        actorName: user.username,
        note: `${sale.saleNo}: metode bayar ${label(activePayments)} → ${label(plan.rows)}.`,
      });
    });

    return this.toSaleResponse(sale.id);
  }

  /// Barista hanya boleh mengoreksi sale dari shift yang sedang ia jalankan:
  /// shift-nya sendiri dan masih OPEN (belum Check-Out).
  private async pastikanSaleDiShiftAktif(user: JwtPayload, sale: { shiftSessionId: string }) {
    const shift = await this.prisma.shiftSession.findUnique({ where: { id: sale.shiftSessionId } });
    if (!shift || shift.staffId !== user.sub || shift.status !== ShiftStatus.OPEN) {
      throw new DomainError(
        'SALE_NOT_IN_ACTIVE_SHIFT',
        'Metode bayar hanya bisa diganti untuk transaksi di shift Anda yang sedang berjalan.',
      );
    }
  }

  /// TX-14 — Customer Sales Return/Refund. BEDA dari Void: sale asli benar
  /// dan memang terjadi, tetap PAID; ini dokumen baru untuk kejadian bisnis
  /// setelahnya. Stok hanya bertambah kalau item ditandai stockReturned.
  async createRefund(user: JwtPayload, saleId: string, dto: CreateRefundDto) {
    const existingRefund = await this.prisma.saleRefund.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
    if (existingRefund) {
      return this.toRefundResponse(existingRefund.id);
    }

    const sale = await this.prisma.sale.findUnique({
      where: { id: saleId },
      include: { items: true, refunds: { include: { items: true } }, shiftSession: { select: { status: true } } },
    });
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Sale tidak ditemukan.');
    }
    if (sale.status !== SaleStatus.PAID) {
      throw new DomainError('SALE_NOT_REFUNDABLE', 'Hanya sale berstatus PAID yang dapat di-refund.', {
        status: sale.status,
      });
    }
    this.corrections.validateReason(dto.reasonCode, dto.reasonNote);

    // Per baris sale (produk + varian): refund satu rasa tidak boleh memakan jatah rasa lain.
    const itemBySale = new Map(sale.items.map((i) => [kunciBaris(i.productId, i.variantId), i]));
    const alreadyRefundedByLine = new Map<string, number>();
    for (const refund of sale.refunds) {
      for (const item of refund.items) {
        const kunci = kunciBaris(item.productId, item.variantId);
        alreadyRefundedByLine.set(kunci, (alreadyRefundedByLine.get(kunci) ?? 0) + item.qty);
      }
    }

    let amount = 0n;
    const refundItemsData: Prisma.SaleRefundItemCreateManySaleRefundInput[] = [];
    const stockDeltas: { productId: string; qty: number }[] = [];

    for (const item of dto.items) {
      const kunci = kunciBaris(item.productId, item.variantId);
      const saleItem = itemBySale.get(kunci);
      if (!saleItem) {
        throw new DomainError('PRODUCT_NOT_IN_SALE', 'Produk ini tidak ada di sale asli.', {
          productId: item.productId,
          variantId: item.variantId ?? null,
        });
      }
      const alreadyRefunded = alreadyRefundedByLine.get(kunci) ?? 0;
      // Baris yang sama dua kali dalam satu refund ikut dihitung.
      alreadyRefundedByLine.set(kunci, alreadyRefunded + item.qty);
      if (alreadyRefunded + item.qty > saleItem.qty) {
        throw new DomainError('REFUND_EXCEEDS_SALE_QTY', `Qty refund melebihi qty sale untuk produk ini.`, {
          productId: item.productId,
          saleQty: saleItem.qty,
          alreadyRefunded,
          requested: item.qty,
        });
      }

      const lineTotal = saleItem.unitPrice * BigInt(item.qty);
      amount += lineTotal;
      refundItemsData.push({
        productId: item.productId,
        variantId: saleItem.variantId,
        qty: item.qty,
        unitPrice: saleItem.unitPrice,
        lineTotal,
        stockReturned: dto.condition === 'REFUND_WITH_STOCK_RETURN' || item.stockReturned === true,
      });

      if (dto.condition === 'REFUND_WITH_STOCK_RETURN' || item.stockReturned === true) {
        stockDeltas.push({ productId: item.productId, qty: item.qty });
      }
    }
    // Barang yang kembali setelah shift Check-Out tidak lagi berada di booth itu (lihat stokSudahDihitung).
    if (stockDeltas.length > 0 && this.stokSudahDihitung(sale)) {
      throw new DomainError(
        'SHIFT_STOCK_ALREADY_COUNTED',
        'Shift transaksi ini sudah Check-Out, jadi barang kembali tidak bisa dicatat di sini. Catat barangnya lewat Tambah Stok Gudang.',
      );
    }

    const now = new Date();
    let refundId = '';

    for (let percobaan = 0; percobaan < MAKS_PERCOBAAN_NOMOR; percobaan++) {
      refundId = randomUUID();
      try {
        await this.prisma.$transaction(async (tx) => {
      for (const { productId, qty } of stockDeltas) {
        await tx.boothStock.upsert({
          where: { boothId_productId: { boothId: sale.boothId, productId } },
          create: { boothId: sale.boothId, productId, qtyOnHand: qty },
          update: { qtyOnHand: { increment: qty }, version: { increment: 1 } },
        });
        await tx.stockMovement.create({
          data: {
            movementNo: await nomorMovementBerikutnya(tx, 'MOV'),
            movementType: StockMovementType.ADJUSTMENT,
            productId,
            qty,
            toBoothId: sale.boothId,
            referenceType: 'sale_refund',
            referenceId: refundId,
            shiftSessionId: sale.shiftSessionId,
            businessDate: businessDateOf(now),
            occurredAt: now,
            createdBy: user.sub,
          },
        });
      }

      await tx.saleRefund.create({
        data: {
          id: refundId,
          refundNo: await this.nomorRefundBerikutnya(tx),
          saleId: sale.id,
          condition: dto.condition,
          amount,
          reasonCode: dto.reasonCode,
          reasonNote: dto.reasonNote,
          createdById: user.sub,
          idempotencyKey: dto.idempotencyKey,
          items: { createMany: { data: refundItemsData } },
        },
      });

      await this.activityLog.record(tx, {
        entityType: 'sale',
        entityId: sale.id,
        action: 'REFUND',
        actorId: user.sub,
        actorName: user.username,
        note: `Refund ${formatRupiah(amount)} (${dto.condition === 'REFUND_WITH_STOCK_RETURN' ? 'stok kembali' : 'uang saja'}) — ${dto.reasonCode}${dto.reasonNote ? `: ${dto.reasonNote}` : ''}.`,
      });
        });
        break;
      } catch (err) {
        const bentrokNomor = err instanceof Prisma.PrismaClientKnownRequestError && err.code === KODE_UNIQUE_VIOLATION;
        if (!bentrokNomor || percobaan === MAKS_PERCOBAAN_NOMOR - 1) throw err;
      }
    }

    return this.toRefundResponse(refundId);
  }

  async listRefunds(saleId: string) {
    const refunds = await this.prisma.saleRefund.findMany({
      where: { saleId },
      include: { items: { include: { product: true, variant: true } }, createdBy: true },
      orderBy: { createdAt: 'desc' },
    });
    return refunds.map((r) => this.formatRefund(r));
  }

  private async toRefundResponse(refundId: string) {
    const refund = await this.prisma.saleRefund.findUniqueOrThrow({
      where: { id: refundId },
      include: { items: { include: { product: true, variant: true } }, createdBy: true },
    });
    return this.formatRefund(refund);
  }

  private formatRefund(
    refund: Prisma.SaleRefundGetPayload<{ include: { items: { include: { product: true, variant: true } }; createdBy: true } }>,
  ) {
    return {
      id: refund.id,
      refundNo: refund.refundNo,
      saleId: refund.saleId,
      condition: refund.condition,
      amount: Number(refund.amount),
      reasonCode: refund.reasonCode,
      reasonNote: refund.reasonNote,
      createdByName: refund.createdBy.fullName,
      createdAt: refund.createdAt,
      items: refund.items.map((i) => ({
        productId: i.productId,
        productName: i.product.name,
        variantId: i.variantId,
        variantName: i.variant?.name ?? null,
        qty: i.qty,
        unitPrice: Number(i.unitPrice),
        lineTotal: Number(i.lineTotal),
        stockReturned: i.stockReturned,
      })),
    };
  }

  private async loadVoidableSale(saleId: string) {
    const sale = await this.prisma.sale.findUnique({
      where: { id: saleId },
      include: { items: true, payments: true, shiftSession: { select: { status: true } } },
    });
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Sale tidak ditemukan.');
    }
    if (sale.status !== SaleStatus.PAID) {
      throw new DomainError('SALE_NOT_CORRECTABLE', 'Hanya sale berstatus PAID yang dapat dikoreksi.', {
        status: sale.status,
      });
    }
    return sale;
  }

  /// Shift sudah Check-Out (CLOSED): sisa stoknya sudah dihitung fisik dan diterima Gudang apa
  /// adanya, jadi koreksi sale tidak boleh menggeser stok lagi (dulu masuk ke booth sebagai stok
  /// tanpa barang dan muncul di Awal shift berikutnya). Koreksi hanya mengubah uang dan omzet.
  private stokSudahDihitung(sale: { shiftSession: { status: ShiftStatus } }) {
    return sale.shiftSession.status === ShiftStatus.CLOSED;
  }

  private buildVoidImpact(sale: Awaited<ReturnType<SalesService['loadVoidableSale']>>) {
    const stockDeltas: StockDelta[] = this.stokSudahDihitung(sale)
      ? []
      : sale.items.map((item) => ({
          productId: item.productId,
          productName: item.productNameSnapshot,
          qtyDelta: item.qty,
        }));
    return {
      omzetDelta: -Number(sale.total),
      cupSoldDelta: -sale.items.reduce((sum, i) => sum + i.qty, 0),
      stockDeltas,
    };
  }

  private async buildRevisionPlan(
    sale: Awaited<ReturnType<SalesService['loadVoidableSale']>>,
    newItems: { productId: string; variantId?: string; qty: number }[],
  ) {
    const productIds = [...new Set(newItems.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({ where: { id: { in: productIds } } });
    const productById = new Map(products.map((p) => [p.id, p]));

    for (const item of newItems) {
      const product = productById.get(item.productId);
      if (!product || !product.active) {
        throw new DomainError('PRODUCT_INACTIVE', 'Salah satu produk tidak aktif atau tidak ditemukan.', {
          productId: item.productId,
        });
      }
    }

    // Satu baris = produk + varian; dua rasa satu produk adalah dua baris.
    const oldItemByLine = new Map(sale.items.map((i) => [kunciBaris(i.productId, i.variantId), i]));
    const varian = await this.varianPerBaris(newItems, new Set(oldItemByLine.keys()));
    let newTotal = 0n;
    const newItemsData: Prisma.SaleItemCreateManyInput[] = [];
    for (const [index, item] of newItems.entries()) {
      const existingItem = oldItemByLine.get(kunciBaris(item.productId, item.variantId));
      const product = productById.get(item.productId)!;
      const unitPrice = existingItem?.unitPrice ?? product.sellPrice;
      const lineTotal = unitPrice * BigInt(item.qty);
      newTotal += lineTotal;
      newItemsData.push({
        id: randomUUID(),
        saleId: '',
        productId: item.productId,
        productNameSnapshot: existingItem?.productNameSnapshot ?? product.name,
        variantId: varian[index]?.id ?? null,
        variantNameSnapshot: existingItem?.variantNameSnapshot ?? varian[index]?.name ?? null,
        unitPrice,
        qty: item.qty,
        lineTotal,
      });
    }

    // Stok per produk: jumlahkan semua baris (rasa) produk yang sama.
    const jumlahPerProduk = (items: { productId: string; qty: number }[]) =>
      items.reduce((m, i) => m.set(i.productId, (m.get(i.productId) ?? 0) + i.qty), new Map<string, number>());
    const oldQtyByProduct = jumlahPerProduk(sale.items);
    const newQtyByProduct = jumlahPerProduk(newItems);
    const oldItemBySnapshot = new Map(sale.items.map((i) => [i.productId, i]));
    const allProductIds = new Set([...oldQtyByProduct.keys(), ...newQtyByProduct.keys()]);
    const stockDeltas: StockDelta[] = [];
    for (const productId of this.stokSudahDihitung(sale) ? [] : allProductIds) {
      const oldQty = oldQtyByProduct.get(productId) ?? 0;
      const newQty = newQtyByProduct.get(productId) ?? 0;
      const qtyDelta = newQty - oldQty;
      if (qtyDelta === 0) continue;
      const name =
        oldItemBySnapshot.get(productId)?.productNameSnapshot ??
        productById.get(productId)?.name ??
        productId;
      stockDeltas.push({ productId, productName: name, qtyDelta });
    }

    const activePayment = sale.payments.find((p) => p.status === PaymentStatus.POSTED) ?? null;

    return {
      impact: {
        omzetDelta: Number(newTotal) - Number(sale.total),
        cupSoldDelta:
          newItems.reduce((sum, i) => sum + i.qty, 0) - sale.items.reduce((sum, i) => sum + i.qty, 0),
        stockDeltas,
      },
      newItemsData,
      newTotal,
      activePayment,
    };
  }

  private toDraftShape(sale: Prisma.SaleGetPayload<{ include: { items: true } }>) {
    return {
      id: sale.id,
      saleNo: sale.saleNo,
      subtotal: Number(sale.subtotal),
      discount: Number(sale.discount),
      total: Number(sale.total),
      createdAt: sale.createdAt,
      items: sale.items.map((i) => ({
        productId: i.productId,
        productName: i.productNameSnapshot,
        variantId: i.variantId,
        variantName: i.variantNameSnapshot,
        unitPrice: Number(i.unitPrice),
        qty: i.qty,
      })),
    };
  }

  private async toDraftResponse(saleId: string) {
    const sale = await this.prisma.sale.findUniqueOrThrow({ where: { id: saleId }, include: { items: true } });
    return this.toDraftShape(sale);
  }

  private async toSaleResponse(saleId: string) {
    const sale = await this.prisma.sale.findUniqueOrThrow({
      where: { id: saleId },
      include: { items: true, payments: { where: { status: PaymentStatus.POSTED } } },
    });
    const remainingStock = await this.prisma.boothStock.findMany({
      where: { boothId: sale.boothId, productId: { in: sale.items.map((i) => i.productId) } },
    });

    return {
      id: sale.id,
      saleId: sale.id,
      saleNo: sale.saleNo,
      subtotal: Number(sale.subtotal),
      discount: Number(sale.discount),
      total: Number(sale.total),
      paymentMethod: sale.paymentMethod,
      payments: sale.payments.map((p) => ({ method: p.method, amount: Number(p.amount) })),
      paidAt: sale.paidAt,
      // Isi struk (Bluetooth & WhatsApp) dari harga yang tercatat, bukan dari keranjang di client.
      items: sale.items.map((i) => ({
        productId: i.productId,
        productName: i.productNameSnapshot,
        variantId: i.variantId,
        variantName: i.variantNameSnapshot,
        unitPrice: Number(i.unitPrice),
        qty: i.qty,
        lineTotal: Number(i.lineTotal),
      })),
      remainingStock: remainingStock.map((s) => ({
        productId: s.productId,
        qtyOnHand: s.qtyOnHand,
      })),
    };
  }

  /// Tab "Sebaran Penjualan" (menu Transaksi Kasir) — SATU baris per produk,
  /// kolom tiap Booth + Total, dijumlahkan atas RENTANG tanggal bisnis
  /// (Asia/Jakarta) — beda dari StockMovementsService.sebaranHarian (saldo
  /// stok cuma masuk akal per satu titik waktu), penjualan itu data flow jadi
  /// wajar dijumlah lintas hari (Hari Ini/Minggu Ini/Bulan Ini/Custom).
  /// Angkanya qty cup TERJUAL (status PAID, versi efektif terbaru per
  /// transactionGroupId), tanpa kolom Gudang/In Proses (tidak relevan di
  /// konteks penjualan).
  async sebaranPenjualan(dariStr: string, sampaiStr: string) {
    const pola = /^(\d{4})-(\d{2})-(\d{2})$/;
    if (!pola.test(dariStr) || !pola.test(sampaiStr)) {
      throw new DomainError('TANGGAL_INVALID', 'Format tanggal harus YYYY-MM-DD.', { dari: dariStr, sampai: sampaiStr });
    }
    if (dariStr > sampaiStr) {
      throw new DomainError('TANGGAL_INVALID', 'Tanggal "dari" tidak boleh setelah "sampai".', { dari: dariStr, sampai: sampaiStr });
    }
    const { awal, akhir } = rangeJakarta(dariStr, sampaiStr);

    const [products, booths, sales] = await Promise.all([
      this.prisma.product.findMany({
        where: { deletedAt: null },
        select: { id: true, sku: true, name: true, category: { select: { name: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.booth.findMany({
        select: { id: true, name: true, locationName: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.sale.findMany({
        where: { status: { in: [SaleStatus.PAID, SaleStatus.VOIDED] }, paidAt: { gte: awal, lt: akhir } },
        include: { items: true },
      }),
    ]);

    const effective = effectiveByGroup(sales).filter((s) => s.status === SaleStatus.PAID);

    const qty = new Map<string, number>();
    const omzet = new Map<string, number>();
    const kunci = (productId: string, boothId: string) => `${productId}|${boothId}`;
    for (const s of effective) {
      for (const it of s.items) {
        const k = kunci(it.productId, s.boothId);
        qty.set(k, (qty.get(k) ?? 0) + it.qty);
        omzet.set(k, (omzet.get(k) ?? 0) + Number(it.lineTotal));
      }
    }

    const rows = products.map((p) => {
      const perBooth = booths.map((b) => ({
        boothId: b.id,
        boothName: b.name,
        qty: qty.get(kunci(p.id, b.id)) ?? 0,
        omzet: omzet.get(kunci(p.id, b.id)) ?? 0,
      }));
      const totalQty = perBooth.reduce((s, b) => s + b.qty, 0);
      const totalOmzet = perBooth.reduce((s, b) => s + b.omzet, 0);
      return { productId: p.id, sku: p.sku, name: p.name, category: p.category?.name ?? null, perBooth, totalQty, totalOmzet };
    });

    // Footer "Total Qty" + "Total Jual" per kolom Booth + Grand Total —
    // dihitung dari SEMUA produk (bukan cuma yang lolos filter/sort di
    // frontend), supaya angkanya tetap benar walau tabel disaring.
    const totalPerBooth = booths.map((b) => ({
      boothId: b.id,
      boothName: b.name,
      qty: products.reduce((s, p) => s + (qty.get(kunci(p.id, b.id)) ?? 0), 0),
      omzet: products.reduce((s, p) => s + (omzet.get(kunci(p.id, b.id)) ?? 0), 0),
    }));
    const grandTotalQty = totalPerBooth.reduce((s, b) => s + b.qty, 0);
    const grandTotalOmzet = totalPerBooth.reduce((s, b) => s + b.omzet, 0);

    return {
      dari: dariStr,
      sampai: sampaiStr,
      booths: booths.map((b) => ({ boothId: b.id, boothName: b.name, locationName: b.locationName })),
      rows,
      totalPerBooth,
      grandTotalQty,
      grandTotalOmzet,
    };
  }
}
