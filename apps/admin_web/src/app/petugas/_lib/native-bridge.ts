"use client";

import { api, BASE_URL, getToken } from "@/lib/api-client";
import type { PrintLine } from "@/lib/receipt";

/// Jembatan ke shell native booth_pwa_flutter (lihat
/// booth_pwa_flutter/lib/bridge/bridge_protocol.dart untuk kontrak
/// lengkapnya) — window.ObelBridge cuma ada kalau PWA ini dibuka DI DALAM
/// WebView shell itu. Dibuka di browser biasa (dev/testing) semua fungsi di
/// sini otomatis no-op, tidak pernah melempar error ke pemanggil.
type BridgeResponse = { ok: boolean; data?: unknown; error?: string };

declare global {
  interface Window {
    ObelBridge?: { postMessage: (msg: string) => void };
    ObelBridgeResult?: (id: string, response: BridgeResponse) => void;
  }
}

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function ensureResultHandler() {
  if (typeof window === "undefined" || window.ObelBridgeResult) return;
  window.ObelBridgeResult = (id, response) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (response.ok) p.resolve(response.data);
    else p.reject(new Error(response.error ?? "Bridge error"));
  };
}

function callBridge(action: string, payload: Record<string, unknown>): Promise<unknown> {
  if (typeof window === "undefined" || !window.ObelBridge) return Promise.resolve(null);
  ensureResultHandler();
  const id = `${action}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    window.ObelBridge!.postMessage(JSON.stringify({ id, action, payload }));
  });
}

/// `startGpsTracking` yang sedang berjalan (dialog izin Android bisa masih terbuka) — ditunggu
/// `isGpsTracking` supaya Beranda tidak menilai "GPS mati" sebelum Barista selesai menjawab izin.
let gpsStarting: Promise<boolean> | null = null;

/// Mulai kirim lokasi GPS latar belakang (foreground service Android, jalan
/// walau layar terkunci) — dipanggil setelah Check-In berhasil dan dari banner
/// GPS di Beranda. `false` = gagal (mis. izin lokasi ditolak); tidak pernah
/// melempar, karena GPS tidak boleh menghalangi Petugas lanjut kerja.
export function startGpsTracking(shiftId: string): Promise<boolean> {
  gpsStarting = (async () => {
    const token = getToken();
    if (!token) return false;
    try {
      // Interval diatur Admin dari peta Booth Aktif > Realtime (AppSettings) —
      // fallback 60 detik kalau endpoint gagal diakses, supaya GPS tetap jalan
      // walau settingnya sendiri gagal diambil.
      const intervalSeconds = await api.getAppSettings().then((s) => s.gpsPingIntervalSeconds).catch(() => 60);
      await callBridge("gps.start", {
        apiBaseUrl: BASE_URL,
        authToken: token,
        shiftId,
        locationPath: "shifts/{shiftId}/location-ping",
        intervalSeconds,
      });
      return true;
    } catch {
      return false;
    }
  })();
  return gpsStarting;
}

/// Apakah service lokasi Android sedang jalan. `null` di luar APK (browser tidak punya
/// service itu) atau kalau status tidak bisa dibaca — pemanggil tidak menampilkan apa-apa.
export async function isGpsTracking(): Promise<boolean | null> {
  if (!isNativeBridgeAvailable()) return null;
  await gpsStarting;
  try {
    const data = (await callBridge("gps.status", {})) as { tracking?: boolean } | null;
    return data?.tracking ?? null;
  } catch {
    return null;
  }
}

/// Buka Pengaturan app Android — jalan pulih kalau izin lokasi sudah ditolak permanen.
export async function openGpsSettings(): Promise<void> {
  if (!isNativeBridgeAvailable()) return;
  await callBridge("gps.openSettings", {}).catch(() => undefined);
}

/// Hentikan kirim lokasi — dipanggil setelah Check-Out berhasil, supaya
/// baterai tidak terkuras di luar jam shift dan booth langsung hilang dari
/// peta "aktif" Admin.
export async function stopGpsTracking(): Promise<void> {
  try {
    await callBridge("gps.stop", {});
  } catch {
    // Diam-diam gagal — shift sudah tertutup di backend apa pun hasilnya.
  }
}

/// true kalau PWA ini lagi dibuka DI DALAM shell booth_pwa_flutter (bukan
/// browser biasa) — dipakai buat nyembunyiin/nonaktifin UI printer Bluetooth
/// kalau memang lagi diakses dari browser biasa, bukan buat nge-block fungsi
/// lain (GPS/kamera tetap no-op aman di browser, lihat komentar callBridge).
export function isNativeBridgeAvailable(): boolean {
  return typeof window !== "undefined" && !!window.ObelBridge;
}

export interface PairedPrinter {
  name: string;
  macAddress: string;
}

export interface PairedPrintersResult {
  printers: PairedPrinter[];
  /// true kalau izin Bluetooth ditolak PERMANEN di Android ("jangan tanya
  /// lagi") — di kondisi ini `printers` akan SELALU kosong walau printernya
  /// beneran sudah di-pairing OS, dan minta izin ulang tidak akan pernah
  /// nampilin dialog lagi. Satu-satunya jalan keluar: openPrinterSettings().
  /// Dibedakan dari "list kosong" biasa supaya UI bisa kasih pesan yang
  /// benar, bukan "belum ada printer paired" yang menyesatkan.
  permissionPermanentlyDenied: boolean;
}

/// Printer Bluetooth thermal yang SUDAH di-pairing lewat pengaturan OS
/// (pairing sendiri di luar app ini, lihat printer_bridge_service.dart) —
/// bukan discovery/scan baru.
export async function listPairedPrinters(): Promise<PairedPrintersResult> {
  if (!isNativeBridgeAvailable()) return { printers: [], permissionPermanentlyDenied: false };
  const data = (await callBridge("printer.list", {})) as PairedPrintersResult | null;
  return { printers: data?.printers ?? [], permissionPermanentlyDenied: data?.permissionPermanentlyDenied ?? false };
}

/// Simpan printer terpilih sebagai "preferred" di native (SharedPreferences)
/// — WAJIB dipanggil minimal sekali sebelum printReceipt() bisa berhasil,
/// print tidak auto-connect ke printer manapun tanpa ini.
export async function selectPrinter(printer: PairedPrinter): Promise<void> {
  if (!isNativeBridgeAvailable()) return;
  await callBridge("printer.select", { name: printer.name, macAddress: printer.macAddress });
}

/// Buka layar Settings app Android — satu-satunya cara pulih kalau izin
/// Bluetooth sudah kepalang ditolak permanen (lihat PairedPrintersResult).
export async function openPrinterSettings(): Promise<void> {
  if (!isNativeBridgeAvailable()) return;
  await callBridge("printer.openSettings", {});
}

function blobKeBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error ?? new Error("Gagal membaca file."));
    reader.readAsDataURL(blob);
  });
}

/// Nama berkas yang dibaca orang (WhatsApp, File Manager): bagian-bagian dipisah " - ", karakter
/// yang dilarang di nama file Android dibuang, spasi ganda dirapikan.
export function namaBerkas(bagian: (string | null | undefined)[], ext: string): string {
  const judul = bagian.filter(Boolean).join(" - ");
  return `${judul.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim()}.${ext}`;
}

function unduhDiBrowser(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

/// Simpan berkas ke HP. WebView Android tidak bisa download `blob:` URL lewat <a download>, jadi di
/// aplikasi Barista berkas dikirim ke native: APK 1.2.0+ menyimpannya ke folder Download
/// (`file.save`); APK lama atau Android 9 ke bawah membuka share sheet. Di browser: download biasa.
/// `"saved"` = sudah ada di folder Download (pemanggil menampilkan konfirmasinya).
export async function saveFile(blob: Blob, fileName: string): Promise<"saved" | "shared" | "downloaded"> {
  if (!isNativeBridgeAvailable()) {
    unduhDiBrowser(blob, fileName);
    return "downloaded";
  }
  const payload = { fileName, mimeType: blob.type || "application/octet-stream", base64: await blobKeBase64(blob) };
  try {
    await callBridge("file.save", payload);
    return "saved";
  } catch {
    await callBridge("file.share", payload);
    return "shared";
  }
}

/// Bagikan berkas lewat share sheet Android (WhatsApp, Drive, dst). Di browser: download biasa.
export async function shareFile(blob: Blob, fileName: string): Promise<void> {
  if (!isNativeBridgeAvailable()) return unduhDiBrowser(blob, fileName);
  await callBridge("file.share", { fileName, mimeType: blob.type || "application/octet-stream", base64: await blobKeBase64(blob) });
}

export interface ReceiptPayload {
  boothName: string;
  saleNo: string;
  /// ISO string.
  time: string;
  items: { name: string; qty: number; price: number }[];
  total: number;
  paymentMethod: string;
  staffName?: string;
}

/// Kirim struk ke printer Bluetooth yang sudah dipilih lewat selectPrinter().
/// Return false (bukan reject) kalau bridge tidak tersedia sama sekali
/// (dibuka di browser biasa) — pemanggil fallback ke window.print() di
/// kasus itu. Kalau bridge ADA tapi cetaknya gagal (printer mati/belum
/// dipilih dsb), promise-nya REJECT dengan pesan dari native supaya
/// pemanggil bisa nampilin toast error yang jelas, bukan diam-diam gagal.
export async function printReceipt(receipt: ReceiptPayload): Promise<boolean> {
  if (!isNativeBridgeAvailable()) return false;
  await callBridge("printer.print", receipt as unknown as Record<string, unknown>);
  return true;
}

/// APK lama belum mengenal aksi printer.printLines (jawabannya "Action tidak dikenal").
export class AplikasiPerluDiperbarui extends Error {
  constructor() {
    super("Aplikasi Barista perlu diperbarui untuk mencetak struk ini. Hubungi Admin.");
    this.name = "AplikasiPerluDiperbarui";
  }
}

/// Cetak struk dari daftar baris yang sudah disusun web (lihat receipt.ts): aplikasi Android hanya
/// menerjemahkannya ke ESC/POS. Dilempar AplikasiPerluDiperbarui kalau APK-nya terlalu lama.
export async function printBaris(baris: PrintLine[]): Promise<boolean> {
  if (!isNativeBridgeAvailable()) return false;
  try {
    await callBridge("printer.printLines", { lines: baris });
    return true;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Action tidak dikenal")) throw new AplikasiPerluDiperbarui();
    throw err;
  }
}

/// Struk transaksi baru: aksi baru, dan untuk APK lama jatuh ke payload lama (`lama`) supaya cetak tidak
/// putus selama APK belum diperbarui. Hapus jalur lama ini setelah semua HP Barista memakai APK baru.
export async function printStruk(baris: PrintLine[], lama: ReceiptPayload): Promise<boolean> {
  try {
    return await printBaris(baris);
  } catch (err) {
    if (err instanceof AplikasiPerluDiperbarui) return printReceipt(lama);
    throw err;
  }
}
