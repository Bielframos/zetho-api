import { IsBoolean } from 'class-validator';
import { ProfileSharingService } from './profile-sharing.service';
import {
  Body,
  Controller,
  Get,
  Patch,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ProfileService } from './profile.service';
import { ProfileUpdateDto } from './profile-update.dto';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { Models } from 'node-appwrite';
import { Roles } from 'src/common/guards/roles.decorator';
import { ProfileEntriesService } from './profile-entries.service';
import { ProfileDiaryQuery, ProfileEntriesQuery } from './profile-entries.dto';

class ProfileSharingDto {
  @IsBoolean() allowed!: boolean;
}


@Controller('profile')
export class ProfileController {
  constructor(
    private readonly profileService: ProfileService,
    private readonly profileEntries: ProfileEntriesService,
    private readonly sharing: ProfileSharingService,
  ) {}

  @Get(':fingerprint/entries')
  entries(
    @Param('fingerprint') fingerprint: string,
    @Query(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    query: ProfileEntriesQuery,
  ) {
    return this.profileEntries.list(fingerprint, query);
  }

  /** Diário público (sem anotações pessoais). */
  @Get(':fingerprint/diary')
  diary(
    @Param('fingerprint') fingerprint: string,
    @Query(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    query: ProfileDiaryQuery,
  ) {
    return this.profileEntries.diary(fingerprint, query);
  }

  @Post()
  @UseGuards(AppwriteSessionGuard)
  async create(
    @Req() req: any,
    @Body('gamertag') gamertag: string,
    @Body('inviteCode') inviteCode?: string,
    @Body('profileSharingAllowed') profileSharingAllowed?: boolean,
  ) {
    const user = req.user as Models.User;
    return await this.profileService.create(
      user,
      gamertag,
      inviteCode,
      profileSharingAllowed,
    );
  }

  @Get('me/profile-sharing')
  @UseGuards(AppwriteSessionGuard)
  getSharing(@Req() req: any) {
    return this.sharing.get(req.user.$id);
  }

  @Patch('me/profile-sharing')
  @UseGuards(AppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  setSharing(@Req() req: any, @Body() dto: ProfileSharingDto) {
    return this.sharing.set(req.user.$id, dto.allowed, 'settings');
  }

  @Patch('me')
  @UseGuards(AppwriteSessionGuard)
  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  )
  updateMe(@Req() req: any, @Body() data: ProfileUpdateDto) {
    return this.profileService.updateMe(req.user.$id, data);
  }

  @Post('me/deletion')
  @UseGuards(AppwriteSessionGuard)
  requestDeletion(@Req() req: any) {
    return this.profileService.requestDeletion(req.user.$id);
  }

  @Get('me/bonus')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  async getMyInviteBonus(@Req() req: any) {
    const user = req.user as Models.User;
    return await this.profileService.getMonthlyInviteBonus(user.$id);
  }

  @Get('invite/:code')
  async getInviter(@Param('code') code: string) {
    return await this.profileService.getInviterByCode(code);
  }

  @Get()
  @UseGuards(AppwriteSessionGuard)
  @Roles(['admin'])
  async listProfiles(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const safePage = this.parsePositiveInt(page, 1);
    const safeLimit = this.parsePositiveInt(limit, 20);
    return await this.profileService.listProfiles(safePage, safeLimit);
  }

  @Get('audit')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['admin'])
  async auditAllProfiles(@Query('fix') fix?: string) {
    return await this.profileService.auditAllProfiles(this.parseBoolean(fix));
  }

  @Get(':profileId/audit')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['admin'])
  async auditProfileById(
    @Param('profileId') profileId: string,
    @Query('fix') fix?: string,
  ) {
    return await this.profileService.auditProfileById(
      profileId,
      this.parseBoolean(fix),
    );
  }

  @Post(':profileId/invite-code')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  async updateInviteCode(@Param('profileId') profileId: string) {
    return await this.profileService.updateInviteCode(profileId);
  }

  private parsePositiveInt(value: string | undefined, fallback: number) {
    if (!value) {
      return fallback;
    }

    const parsed = Number.parseInt(value, 10);

    if (!Number.isFinite(parsed) || parsed < 1) {
      return fallback;
    }

    return parsed;
  }

  private parseBoolean(value?: string) {
    return value === 'true' || value === '1';
  }
}
