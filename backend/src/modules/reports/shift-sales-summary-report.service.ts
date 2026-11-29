import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { CompanyProfileService } from '../company-profile/company-profile.service';
import { ShiftsService } from '../shifts/shifts.service';
import type { JwtPayload } from '../auth/jwt-payload.interface';

const HIJAU_HEX = '#0B5D34';

/// Ringkasan Penjualan satu shift sebagai PDF: isi yang sama dengan struk "Cetak Ringkasan Penjualan"
/// di layar Check-Out (angka dari ShiftsService.getSalesSummary, jadi tidak dihitung dua kali),
/// dengan kop dan gaya nota yang sama dengan Bukti Tambah Stok Gudang.
@Injectable()
export class ShiftSalesSummaryReportService {
  constructor(
    private readonly shifts: ShiftsService,
    private readonly companyProfile: CompanyProfileService,
  ) {}

  async pdf(shiftSessionId: string, user: JwtPayload): Promise<Buffer> {
    const r = await this.shifts.getSalesSummary(shiftSessionId, user);
    const profil = await this.companyProfile.getForPrint();
    const rp = (n: number) => `Rp${n.toLocaleString('id-ID')}`;
    const dicetakPada = new Intl.DateTimeFormat('id-ID', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Jakarta' }).format(new Date());
    // business_date adalah kolom @db.Date (tengah malam UTC): diformat di UTC supaya tidak bergeser hari.
    const tanggal = new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(r.businessDate);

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
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#0F172A').text('RINGKASAN PENJUALAN', KIRI, judulY, { width: 280 });
      doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#94A3B8').text(renggang('PENJUALAN SATU SHIFT'), KIRI, judulY + 20);

      const kartuX = 345;
      const kartuW = KANAN - kartuX;
      const kartuY = judulY - 2;
      const meta: [string, string][] = [
        ['Tanggal', tanggal],
        ['Shift', r.shiftTemplateName],
        ['Booth', r.boothName],
        ['Barista', r.staffName],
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

      // --- KARTU ANGKA: Penjualan (kiri) & Pembayaran (kanan), seperti blok atas struk ---
      const lebarKartu = (KANAN - KIRI - 15) / 2;
      const kartuAngka = (x: number, judul: string, baris: [string, string, boolean?][]) => {
        const tinggi = 26 + baris.length * 16;
        doc.roundedRect(x, y, lebarKartu, tinggi, 8).lineWidth(1).strokeColor('#E2E8F0').stroke();
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#64748B').text(judul.toUpperCase(), x + 12, y + 10);
        baris.forEach(([label, nilai, tebal], i) => {
          const by = y + 26 + i * 16;
          doc.font(tebal ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#0F172A').text(label, x + 12, by, { width: lebarKartu - 24 });
          doc.text(nilai, x + 12, by, { width: lebarKartu - 24, align: 'right' });
        });
        return tinggi;
      };
      const rataRata = r.transaksi > 0 ? Math.round(r.total / r.transaksi) : 0;
      const tinggiKiri = kartuAngka(KIRI, 'Penjualan', [
        ['Penjualan', rp(r.subtotal)],
        ['Diskon', r.diskon > 0 ? `-${rp(r.diskon)}` : rp(0)],
        ['Total', rp(r.total), true],
        ['Jumlah Invoice', String(r.transaksi)],
        ['Rata-rata per Invoice', rp(rataRata)],
      ]);
      const tinggiKanan = kartuAngka(KIRI + lebarKartu + 15, 'Pembayaran', [
        [`Tunai (${r.tunai.count})`, rp(r.tunai.amount)],
        [`QRIS (${r.qris.count})`, rp(r.qris.amount)],
        ['Total', rp(r.total), true],
      ]);
      y += Math.max(tinggiKiri, tinggiKanan) + 12;

      if (r.pembatalan.count > 0) {
        doc.roundedRect(KIRI, y, KANAN - KIRI, 22, 6).fill('#FEF2F2');
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#B91C1C')
          .text(
            `Pembatalan: ${r.pembatalan.count} invoice, ${r.pembatalan.cup} item, ${rp(r.pembatalan.amount)}`,
            KIRI + 12,
            y + 7,
            { width: KANAN - KIRI - 24 },
          );
        y += 34;
      }

      // --- TABEL RINCIAN PER PRODUK: baris kategori (dengan subtotal), produk, lalu rasa ---
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#0F172A').text('Rincian per Produk', KIRI, y);
      y += 16;
      const kolom = [
        { label: 'Produk', x: KIRI, w: 335, align: 'left' as const },
        { label: 'Qty', x: KIRI + 335, w: 60, align: 'right' as const },
        { label: 'Jumlah', x: KIRI + 395, w: KANAN - KIRI - 395, align: 'right' as const },
      ];
      const kepalaTabel = () => {
        doc.rect(KIRI, y, KANAN - KIRI, 18).fill(HIJAU_HEX);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');
        for (const k of kolom) doc.text(k.label, k.x + 6, y + 5, { width: k.w - 12, align: k.align });
        y += 18;
      };
      const barisTabel = (nama: string, qty: number, jumlah: number, gaya: 'kategori' | 'produk' | 'varian') => {
        if (y > 770) {
          doc.addPage();
          y = 40;
          kepalaTabel();
        }
        if (gaya === 'kategori') doc.rect(KIRI, y, KANAN - KIRI, 17).fill('#F1F5F9');
        const indent = gaya === 'varian' ? 20 : gaya === 'produk' ? 10 : 0;
        doc.font(gaya === 'kategori' ? 'Helvetica-Bold' : 'Helvetica').fontSize(gaya === 'varian' ? 8.5 : 9)
          .fillColor(gaya === 'varian' ? '#64748B' : '#0F172A');
        doc.text(nama, kolom[0].x + 6 + indent, y + 5, { width: kolom[0].w - 12 - indent, ellipsis: true, lineBreak: false });
        doc.text(qty.toLocaleString('id-ID'), kolom[1].x + 6, y + 5, { width: kolom[1].w - 12, align: 'right' });
        doc.text(rp(jumlah), kolom[2].x + 6, y + 5, { width: kolom[2].w - 12, align: 'right' });
        y += 17;
        doc.moveTo(KIRI, y).lineTo(KANAN, y).lineWidth(0.5).strokeColor('#E2E8F0').stroke();
      };

      kepalaTabel();
      if (r.kategori.length === 0) {
        doc.font('Helvetica').fontSize(9).fillColor('#64748B').text('Belum ada penjualan.', KIRI, y + 8, { width: KANAN - KIRI, align: 'center' });
        y += 28;
      }
      for (const k of r.kategori) {
        barisTabel(k.name.toUpperCase(), k.qty, k.amount, 'kategori');
        for (const p of k.produk) {
          barisTabel(p.name, p.qty, p.amount, 'produk');
          for (const v of p.varian) barisTabel(v.name, v.qty, v.amount, 'varian');
        }
      }
      doc.rect(KIRI, y, KANAN - KIRI, 18).fill('#F8FAFC');
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#0F172A');
      doc.text('TOTAL', kolom[0].x + 6, y + 5, { width: kolom[0].w - 12 });
      doc.text(r.cup.toLocaleString('id-ID'), kolom[1].x + 6, y + 5, { width: kolom[1].w - 12, align: 'right' });
      // Jumlah baris = harga item sebelum diskon, jadi totalnya subtotal (bukan total setelah diskon).
      doc.text(rp(r.subtotal), kolom[2].x + 6, y + 5, { width: kolom[2].w - 12, align: 'right' });

      doc.end();
    });
  }
}
