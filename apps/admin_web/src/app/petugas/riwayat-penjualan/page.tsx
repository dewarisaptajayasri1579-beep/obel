"use client";

import React, { useEffect, useState } from "react";
import { FileDown, Printer, Share2 } from "lucide-react";
import { api, ApiError, type PeriodeRiwayat, type RiwayatPenjualanSaya, type SaleListItem } from "@/lib/api-client";
import { useToast } from "@/components/ui/Toast";
import { Spinner } from "@/components/ui/Spinner";
import { RequirePetugasAuth } from "@/components/layout/RequirePetugasAuth";
import { formatRupiah, formatJamJakarta, formatTanggalJakarta } from "../_lib/format";
import { isNativeBridgeAvailable, namaBerkas, printBaris, saveFile, shareFile } from "../_lib/native-bridge";
import { buatStrukPenjualan, labelMetodeBayar, namaItem } from "@/lib/receipt";
import { usePerusahaan } from "@/lib/use-perusahaan";
import { GantiMetodeSheet } from "./GantiMetodeSheet";

import { OBBEL } from "../_lib/theme";
const GREEN = OBBEL.primaryDark;

const PERIODE: [PeriodeRiwayat, string][] = [
  ["HARI_INI", "Hari Ini"],
  ["MINGGU_INI", "Minggu Ini"],
  ["BULAN_INI", "Bulan Ini"],
];

function RiwayatPenjualanContent() {
  const toast = useToast();
  const [periode, setPeriode] = useState<PeriodeRiwayat>("HARI_INI");
  // Ringkasan dari server untuk seluruh periode (bukan dijumlah dari daftar, yang hanya 100 terbaru).
  const [riwayat, setRiwayat] = useState<RiwayatPenjualanSaya | null>(null);
  const [loading, setLoading] = useState(true);
  // Shift yang sedang berjalan (null kalau belum Check-In): hanya transaksi di
  // shift ini yang metode bayarnya boleh diganti Barista.
  const [shiftAktifId, setShiftAktifId] = useState<string | null>(null);
  const [qrisImageUrl, setQrisImageUrl] = useState<string | null>(null);
  const [gantiMetode, setGantiMetode] = useState<SaleListItem | null>(null);
  const [mencetakId, setMencetakId] = useState<string | null>(null);
  const [pdfAksi, setPdfAksi] = useState<"unduh" | "bagikan" | null>(null);
  const perusahaan = usePerusahaan();

  /// Cetak ulang struk dari data yang tersimpan di server (bukan dari keranjang), diberi penanda
  /// CETAK ULANG supaya salinan tidak dipakai sebagai nota asli. Barista di struk = yang menjual.
  async function cetakUlang(s: SaleListItem) {
    if (!isNativeBridgeAvailable()) {
      toast.warning("Cetak ulang hanya bisa dari aplikasi Barista (printer Bluetooth).");
      return;
    }
    setMencetakId(s.id);
    try {
      await printBaris(
        buatStrukPenjualan({
          perusahaan,
          boothName: s.boothName,
          saleNo: s.saleNo,
          waktuIso: s.paidAt ?? s.createdAt,
          barista: s.staffName,
          items: s.items.map((i) => ({ name: namaItem(i), qty: i.qty, unitPrice: i.unitPrice, lineTotal: i.lineTotal })),
          subtotal: s.subtotal,
          discount: s.discount,
          total: s.total,
          metode: labelMetodeBayar(s.paymentMethod),
          cetakUlang: true,
        }),
      );
      toast.success("Struk dicetak ulang.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal cetak ulang. Cek printer sudah dipilih & menyala.");
    } finally {
      setMencetakId(null);
    }
  }

  function muatPenjualan(p: PeriodeRiwayat) {
    return api
      .getRiwayatPenjualanSaya(p)
      .then(setRiwayat)
      .catch((err) => toast.error(err instanceof ApiError ? err.message : "Gagal memuat riwayat penjualan."));
  }

  useEffect(() => {
    setLoading(true);
    muatPenjualan(periode).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periode]);

  useEffect(() => {
    api
      .getActiveShift()
      .then(async (shift) => {
        setShiftAktifId(shift.shiftSessionId);
        const booths = await api.getBooths().catch(() => []);
        setQrisImageUrl(booths.find((b) => b.id === shift.booth.id)?.qrisImageUrl ?? null);
      })
      .catch(() => setShiftAktifId(null));
  }, []);

  /// PDF berisi SEMUA transaksi periode ini (dibuat backend), disimpan ke HP atau dibagikan.
  async function riwayatPdf(aksi: "unduh" | "bagikan") {
    if (!riwayat) return;
    setPdfAksi(aksi);
    try {
      const blob = await api.getRiwayatPenjualanPdf(periode);
      const namaFile = namaBerkas(
        [riwayat.boothName ? `Riwayat Penjualan ${riwayat.boothName}` : "Riwayat Penjualan", riwayat.periode.label],
        "pdf",
      );
      if (aksi === "bagikan") await shareFile(blob, namaFile);
      else if ((await saveFile(blob, namaFile)) === "saved") toast.success("PDF tersimpan di folder Download.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal membuat PDF riwayat penjualan.");
    } finally {
      setPdfAksi(null);
    }
  }

  const rows = riwayat?.rows ?? [];
  const ringkasan = riwayat?.ringkasan;

  return (
    <div className="min-h-screen bg-[#F7F9F6]">
      <div className="bg-white px-5 pt-5 pb-4">
        <h1 className="text-lg font-extrabold text-slate-900">Riwayat Penjualan</h1>
      </div>

      <div className="px-4 pt-3 flex gap-2">
        {PERIODE.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setPeriode(key)}
            className="flex-1 rounded-full py-2.5 text-sm font-bold"
            style={
              periode === key
                ? { backgroundColor: GREEN, color: "white" }
                : { backgroundColor: "white", color: "#475569", border: "1px solid #E2E8F0" }
            }
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16">
          <Spinner />
        </div>
      ) : (
        <div className="p-4">
          <div className="rounded-2xl bg-white border border-slate-200 p-4 flex justify-between items-center mb-2.5">
            <div>
              <p className="text-sm text-slate-500">Total Transaksi</p>
              <p className="font-extrabold text-xl mt-0.5">{ringkasan?.transaksi ?? 0}</p>
            </div>
            <div className="text-right">
              <p className="text-sm text-slate-500">Total Omzet</p>
              <p className="font-extrabold text-xl mt-0.5" style={{ color: GREEN }}>
                {formatRupiah(ringkasan?.omzet ?? 0)}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 mb-4">
            {(
              [
                ["unduh", "Unduh PDF", FileDown],
                ["bagikan", "Bagikan PDF", Share2],
              ] as const
            ).map(([aksi, label, Icon]) => (
              <button
                key={aksi}
                type="button"
                onClick={() => riwayatPdf(aksi)}
                disabled={!ringkasan?.transaksi || pdfAksi !== null}
                className="flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white py-2.5 text-sm font-bold text-slate-700 disabled:opacity-50"
              >
                {pdfAksi === aksi ? <Spinner size="sm" /> : <Icon size={16} />}
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-2.5">
            {rows.length === 0 && (
              <p className="text-base text-slate-500 text-center py-10">Belum ada transaksi pada periode ini.</p>
            )}
            {rows.map((s) => (
              <div key={s.id} className="rounded-xl bg-white border border-slate-200 p-3.5">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="font-semibold text-base text-slate-900">{s.saleNo}</p>
                    <p className="text-sm text-slate-500 mt-0.5">
                      {formatTanggalJakarta(s.paidAt ?? s.createdAt)} • {formatJamJakarta(s.paidAt ?? s.createdAt)} • {labelMetodeBayar(s.paymentMethod)}
                    </p>
                  </div>
                  <p className="font-extrabold text-base">{formatRupiah(s.total)}</p>
                </div>
                <div className="mt-2.5 border-t border-slate-100 pt-2 flex flex-col gap-1 text-sm text-slate-600">
                  {s.items.map((i, idx) => (
                    <div key={idx} className="flex justify-between gap-3">
                      <span className="min-w-0">
                        {i.qty}× {namaItem(i)}
                      </span>
                      <span className="shrink-0 tabular-nums">{formatRupiah(i.lineTotal)}</span>
                    </div>
                  ))}
                  {s.discount > 0 && (
                    <div className="flex justify-between gap-3">
                      <span>Diskon</span>
                      <span className="shrink-0 tabular-nums">-{formatRupiah(s.discount)}</span>
                    </div>
                  )}
                </div>
                <div className="mt-2.5 flex gap-2">
                  <button
                    type="button"
                    onClick={() => cetakUlang(s)}
                    disabled={mencetakId === s.id}
                    className="flex-1 flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 py-2 text-sm font-bold text-slate-600 disabled:opacity-60"
                  >
                    {mencetakId === s.id ? <Spinner size="sm" /> : <Printer size={14} />} Cetak Ulang
                  </button>
                  {s.shiftSessionId === shiftAktifId && (
                    <button
                      type="button"
                      onClick={() => setGantiMetode(s)}
                      className="flex-1 rounded-lg border py-2 text-sm font-bold"
                      style={{ borderColor: GREEN, color: GREEN }}
                    >
                      Ganti Metode Bayar
                    </button>
                  )}
                </div>
              </div>
            ))}
            {ringkasan && ringkasan.transaksi > rows.length && (
              <p className="text-sm text-slate-500 text-center pt-1">
                Menampilkan {rows.length} transaksi terbaru. PDF memuat semua {ringkasan.transaksi} transaksi.
              </p>
            )}
          </div>
        </div>
      )}

      {gantiMetode && (
        <GantiMetodeSheet
          sale={gantiMetode}
          qrisImageUrl={qrisImageUrl}
          onClose={() => setGantiMetode(null)}
          onDone={() => {
            setGantiMetode(null);
            muatPenjualan(periode);
          }}
        />
      )}
    </div>
  );
}

export default function RiwayatPenjualanPage() {
  return (
    <RequirePetugasAuth>
      <RiwayatPenjualanContent />
    </RequirePetugasAuth>
  );
}
