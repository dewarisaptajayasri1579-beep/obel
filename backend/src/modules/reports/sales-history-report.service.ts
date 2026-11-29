import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanyProfileService } from '../company-profile/company-profile.service';
import { SalesService } from '../sales/sales.service';
import type { JwtPayload } from '../auth/jwt-payload.interface';
import type { PeriodeBerjalan } from '../../common/jakarta-date';

const HIJAU_HEX = '#0B5D34';
const METODE_LABEL: Record<string, string> = { CASH: 'Tunai', QRIS: 'QRIS', SPLIT: 'Split' };

/// Riwayat Penjualan Barista sebagai PDF: isi layar Riwayat (periode Hari Ini/Minggu Ini/Bulan Ini,
/// lingkup booth di token) dengan SEMUA transaksi periode itu, bukan hanya 100 terbaru. Angka dari
/// SalesService.riwayatSaya, gaya sama dengan PDF Ringkasan Penjualan.
@Injectable()
export class SalesHistoryReportService {
  constructor(
    private readonly sales: SalesService,
    private readonly prisma: PrismaService,
    private readonly companyProfile: CompanyProfileService,
  ) {}

  async pdf(user: JwtPayload, periode: PeriodeBerjalan): Promise<Buffer> {
    const [r, pencetak, profil] = await Promise.all([
      this.sales.riwayatSaya(user, periode),
      this.prisma.profile.findUnique({ where: { id: user.sub }, select: { fullName: true } }),
      this.companyProfile.getForPrint(),
    ]);
    const rp = (n: number) => `Rp${n.toLocaleString('id-ID')}`;
    const jakarta = (d: Date, opsi: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('id-ID', { ...opsi, timeZone: 'Asia/Jakarta' }).format(d);
    const dicetakPada = jakarta(new Date(), { dateStyle: 'long', timeStyle: 'short' });

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const KIRI = 40;
      const KANAN = 555;

      // --- KEPALA: logo + perusahaan ---
      const teksKiri = profil.logoPath ? KIRI + 38 : KIRI;
      if (profil.logoPath) {
        doc.roundedRect(KIRI, 38, 30, 30, 6).lineWidth(1).strokeColor('#E2E8F0').stroke();
        doc.image(profil.logoPath, KIRI + 3, 41, { fit: [24, 24] });
      }
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0F172A').text(profil.name, teksKiri, 41);
      doc.font('Helvetica').fontSize(8.5).fillColor('#64748B').text(profil.address ?? '', teksKiri, 57);

      // --- JUDUL (kiri) & KARTU METADATA (kanan) ---
      const judulY = 86;
      const renggang = (s: string) => s.split('').join(' ');
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#0F172A').text('RIWAYAT PENJUALAN', KIRI, judulY, { width: 280 });
      doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#94A3B8').text(renggang('TRANSAKSI LUNAS PER PERIODE'), KIRI, judulY + 20);

      const kartuX = 345;
      const kartuW = KANAN - kartuX;
      const kartuY = judulY - 2;
      const meta: [string, string][] = [
        ['Booth', r.boothName ?? 'Penjualan sendiri'],
        ['Periode', r.periode.label],
        ['Dicetak oleh', pencetak?.fullName ?? user.username],
      ];
      doc.roundedRect(kartuX, kartuY, kartuW, 12 + meta.length * 16, 8).fillAndStroke('#EAF6EF', '#BFE3CE');
      meta.forEach(([label, nilai], i) => {
        const y = kartuY + 9 + i * 16;
        doc.font('Helvetica').fontSize(7.5).fillColor('#64748B').text(label, kartuX + 10, y + 1, { width: 60 });
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#0F172A')
          .text(nilai, kartuX + 70, y, { width: kartuW - 80, align: 'right', ellipsis: true, lineBreak: false });
      });

      let y = kartuY + 12 + meta.length * 16 + 14;
      doc.font('Helvetica').fontSize(7).fillColor('#94A3B8').text(`Dicetak pada ${dicetakPada}`, KIRI, y);
      y += 16;

      // --- EMPAT KARTU ANGKA, sama dengan kartu di layar + rekap pembayaran ---
      const angka: [string, string][] = [
        ['Total Transaksi', String(r.ringkasan.transaksi)],
        ['Total Omzet', rp(r.ringkasan.omzet)],
        ['Tunai', rp(r.ringkasan.tunai)],
        ['QRIS', rp(r.ringkasan.qris)],
      ];
      const jarak = 10;
      const lebar = (KANAN - KIRI - jarak * (angka.length - 1)) / angka.length;
      angka.forEach(([label, nilai], i) => {
        const x = KIRI + i * (lebar + jarak);
        doc.roundedRect(x, y, lebar, 44, 8).lineWidth(1).strokeColor('#E2E8F0').stroke();
        doc.font('Helvetica').fontSize(8).fillColor('#64748B').text(label, x + 10, y + 9, { width: lebar - 20 });
        doc.font('Helvetica-Bold').fontSize(11).fillColor(i === 1 ? HIJAU_HEX : '#0F172A').text(nilai, x + 10, y + 23, { width: lebar - 20 });
      });
      y += 60;

      // --- TABEL TRANSAKSI ---
      const kolom = [
        { label: 'No.', x: KIRI, w: 26, align: 'center' as const },
        { label: 'No. Sale', x: KIRI + 26, w: 82, align: 'left' as const },
        { label: 'Waktu', x: KIRI + 108, w: 98, align: 'left' as const },
        { label: 'Barista', x: KIRI + 206, w: 122, align: 'left' as const },
        { label: 'Cup', x: KIRI + 328, w: 36, align: 'right' as const },
        { label: 'Metode', x: KIRI + 364, w: 58, align: 'left' as const },
        { label: 'Total', x: KIRI + 422, w: KANAN - KIRI - 422, align: 'right' as const },
      ];
      const kepalaTabel = () => {
        doc.rect(KIRI, y, KANAN - KIRI, 18).fill(HIJAU_HEX);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');
        for (const k of kolom) doc.text(k.label, k.x + 4, y + 5, { width: k.w - 8, align: k.align });
        y += 18;
      };
      const sel = (i: number, teks: string) =>
        doc.text(teks, kolom[i].x + 4, y + 5, { width: kolom[i].w - 8, align: kolom[i].align, ellipsis: true, lineBreak: false });

      kepalaTabel();
      if (r.rows.length === 0) {
        doc.font('Helvetica').fontSize(9).fillColor('#64748B').text('Belum ada transaksi pada periode ini.', KIRI, y + 8, { width: KANAN - KIRI, align: 'center' });
        y += 28;
      }
      r.rows.forEach((s, i) => {
        if (y > 770) {
          doc.addPage();
          y = 40;
          kepalaTabel();
        }
        doc.font('Helvetica').fontSize(8.5).fillColor('#0F172A');
        sel(0, String(i + 1));
        doc.font('Courier');
        sel(1, s.saleNo);
        doc.font('Helvetica');
        const waktu = s.paidAt ?? s.createdAt;
        sel(2, `${jakarta(waktu, { day: '2-digit', month: 'short' })}, ${jakarta(waktu, { hour: '2-digit', minute: '2-digit', hour12: false }).replace(':', '.')}`);
        sel(3, s.staffName);
        sel(4, String(s.cupCount));
        sel(5, s.paymentMethod ? (METODE_LABEL[s.paymentMethod] ?? s.paymentMethod) : '-');
        doc.font('Helvetica-Bold');
        sel(6, rp(s.total));
        y += 17;
        doc.moveTo(KIRI, y).lineTo(KANAN, y).lineWidth(0.5).strokeColor('#E2E8F0').stroke();
      });
      doc.rect(KIRI, y, KANAN - KIRI, 18).fill('#F8FAFC');
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#0F172A');
      sel(1, 'TOTAL');
      sel(4, r.ringkasan.cup.toLocaleString('id-ID'));
      sel(6, rp(r.ringkasan.omzet));

      doc.end();
    });
  }
}
