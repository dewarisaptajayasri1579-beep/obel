import { Body, Controller, Delete, Get, Param, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SaleStatus, UserRole, AccessLevel } from '@prisma/client';
import type { Request } from 'express';
import { imageFilePipe, imageUploadOptions, publicUploadUrl } from '../../common/image-upload';
import { PAYMENT_PROOF_SUBDIR } from './dto/create-sale.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { DomainError } from '../../common/domain-error';
import { periodeBerjalanDari } from '../../common/jakarta-date';
import { CreateSaleDto } from './dto/create-sale.dto';
import { CreateDraftSaleDto } from './dto/create-draft-sale.dto';
import { PayDraftSaleDto } from './dto/pay-draft-sale.dto';
import { ReviseSaleDto, RevisePaymentDto } from './dto/revise-sale.dto';
import { VoidSaleDto } from './dto/void-sale.dto';
import { CreateRefundDto } from './dto/create-refund.dto';
import { SalesService } from './sales.service';
import { ActivityLogService } from '../../common/activity-log.service';
import { Menu } from '../../common/access/menu-access.decorator';

@Controller('sales')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SalesController {
  constructor(
    private readonly salesService: SalesService,
    private readonly activityLog: ActivityLogService,
  ) {}

  @Get()
  @Menu('KASIR', AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER, UserRole.BOOTH_STAFF)
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: SaleStatus,
    @Query('boothId') boothId?: string,
    @Query('staffId') staffId?: string,
    @Query('dari') dari?: string,
    @Query('sampai') sampai?: string,
  ) {
    return this.salesService.findAll(user, {
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      search: search || undefined,
      status: status || undefined,
      boothId: boothId || undefined,
      staffId: staffId || undefined,
      dari: dari ? new Date(dari) : undefined,
      sampai: sampai ? new Date(sampai) : undefined,
    });
  }

  @Post()
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.BOOTH_STAFF, UserRole.ADMIN)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateSaleDto) {
    return this.salesService.createPaidSale(user, dto);
  }

  @Post('draft')
  @Roles(UserRole.BOOTH_STAFF)
  createDraft(@CurrentUser() user: JwtPayload, @Body() dto: CreateDraftSaleDto) {
    return this.salesService.createDraftSale(user, dto);
  }

  /// Rute statis 'drafts' HARUS didaftarkan sebelum ':id' di bawah, sama
  /// alasannya dengan 'me' di users.controller.ts.
  @Get('drafts')
  @Roles(UserRole.BOOTH_STAFF)
  listDrafts(@CurrentUser() user: JwtPayload) {
    if (!user.boothId) {
      throw new DomainError('NOT_CHECKED_IN', 'Anda belum check-in ke Booth manapun.');
    }
    return this.salesService.listDrafts(user.boothId);
  }

  /// Foto bukti bayar QRIS — diunggah dulu, URL-nya lalu dikirim sebagai
  /// `qrisProofPhotoUrl` di POST /sales atau POST /sales/:id/pay.
  @Post('payment-proof/photo')
  @Roles(UserRole.BOOTH_STAFF)
  @UseInterceptors(FileInterceptor('file', imageUploadOptions(PAYMENT_PROOF_SUBDIR, 'Foto bukti bayar')))
  uploadPaymentProof(@UploadedFile(imageFilePipe()) file: Express.Multer.File, @Req() request: Request) {
    return { photoUrl: publicUploadUrl(request, PAYMENT_PROOF_SUBDIR, file.filename) };
  }

  @Post(':id/pay')
  @Roles(UserRole.BOOTH_STAFF)
  payDraft(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: PayDraftSaleDto) {
    return this.salesService.payDraftSale(user, id, dto);
  }

  @Delete(':id/draft')
  @Roles(UserRole.BOOTH_STAFF)
  deleteDraft(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.salesService.deleteDraft(user, id);
  }

  /// Riwayat Penjualan Barista (layar Riwayat & kartu Beranda): ringkasan seluruh periode dari server,
  /// daftar 100 transaksi terbaru. Periode tidak dikenal jatuh ke Hari Ini.
  @Get('riwayat-saya')
  @Roles(UserRole.BOOTH_STAFF)
  riwayatSaya(@CurrentUser() user: JwtPayload, @Query('periode') periode?: string) {
    return this.salesService.riwayatSaya(user, periodeBerjalanDari(periode), 100);
  }

  /// Tab "Riwayat Penjualan" halaman Booth — lihat SalesService.riwayatBooth.
  /// Bulan & tahun default ke periode berjalan Asia/Jakarta, sama seperti
  /// StockMovementsController, supaya kedua tab di halaman Booth konsisten.
  @Get('riwayat-booth')
  @Menu(['KASIR', 'BOOTH'], AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER)
  riwayatBooth(
    @Query('boothId') boothId?: string,
    @Query('bulan') bulan?: string,
    @Query('tahun') tahun?: string,
  ) {
    const jakarta = new Date(Date.now() + 7 * 60 * 60 * 1000);
    return this.salesService.riwayatBooth({
      boothId: boothId || undefined,
      bulan: bulan ? Number(bulan) : jakarta.getUTCMonth() + 1,
      tahun: tahun ? Number(tahun) : jakarta.getUTCFullYear(),
    });
  }

  @Get('sebaran')
  @Menu('KASIR', AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER)
  sebaran(@Query('dari') dari?: string, @Query('sampai') sampai?: string) {
    const jakarta = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const hariIni = jakarta.toISOString().slice(0, 10);
    return this.salesService.sebaranPenjualan(dari || hariIni, sampai || hariIni);
  }

  @Get(':id')
  @Menu('KASIR', AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER)
  findOne(@Param('id') id: string) {
    return this.salesService.findOne(id);
  }

  @Get(':id/activity-log')
  @Menu('KASIR', AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER)
  activityLogFor(@Param('id') id: string) {
    return this.activityLog.findForEntity('sale', id);
  }

  @Post(':id/preview-void')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN)
  previewVoid(@Param('id') id: string) {
    return this.salesService.previewVoidSale(id);
  }

  @Post(':id/void')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN)
  void(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: VoidSaleDto) {
    return this.salesService.voidSale(user, id, dto);
  }

  @Post(':id/preview-revise')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN)
  previewRevise(@Param('id') id: string, @Body() dto: ReviseSaleDto) {
    return this.salesService.previewReviseSale(id, dto);
  }

  @Post(':id/revise')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN)
  revise(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ReviseSaleDto) {
    return this.salesService.reviseSale(user, id, dto);
  }

  /// Barista hanya untuk sale di shift aktifnya sendiri (dicek di service).
  @Post(':id/revise-payment')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN, UserRole.BOOTH_STAFF)
  revisePayment(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: RevisePaymentDto) {
    return this.salesService.revisePayment(user, id, dto);
  }

  @Get(':id/refunds')
  @Menu('KASIR', AccessLevel.VIEW)
  @Roles(UserRole.ADMIN, UserRole.OWNER)
  listRefunds(@Param('id') id: string) {
    return this.salesService.listRefunds(id);
  }

  @Post(':id/refund')
  @Menu('KASIR', AccessLevel.MANAGE)
  @Roles(UserRole.ADMIN)
  refund(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CreateRefundDto) {
    return this.salesService.createRefund(user, id, dto);
  }
}
