package com.obbelcoffee.booth

import android.content.ContentValues
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // Bridge action `file.save`: simpan berkas dari PWA ke folder Download lewat MediaStore
        // (tanpa izin penyimpanan). Android 9 ke bawah butuh izin, jadi ditolak dan PWA
        // memakai share sheet.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "obbel/files").setMethodCallHandler { call, result ->
            if (call.method != "saveToDownloads") {
                result.notImplemented()
                return@setMethodCallHandler
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                result.error("UNSUPPORTED", "Simpan ke Download butuh Android 10 ke atas.", null)
                return@setMethodCallHandler
            }
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, call.argument<String>("fileName"))
                put(MediaStore.Downloads.MIME_TYPE, call.argument<String>("mimeType"))
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            if (uri == null) {
                result.error("SAVE_FAILED", "Folder Download tidak bisa ditulisi.", null)
                return@setMethodCallHandler
            }
            try {
                contentResolver.openOutputStream(uri)!!.use { it.write(call.argument<ByteArray>("bytes")!!) }
                contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                result.success(null)
            } catch (e: Exception) {
                // Jangan tinggalkan berkas kosong/setengah di folder Download.
                contentResolver.delete(uri, null, null)
                result.error("SAVE_FAILED", e.message, null)
            }
        }
    }
}
