import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { Roles } from 'src/common/guards/roles.decorator';
import { ContentReportsService } from './content-reports.service';
import { ModerationService } from './moderation.service';
import {
  CreateReportInputDto,
  ModerationDecisionInput,
  ModerationQueueQuery,
} from './safety.dto';

type Request = { user: { $id: string } };

const validation = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

/** Denúncia exige sessão; a resposta não identifica ninguém. */
@Controller('reports')
@UseGuards(AppwriteSessionGuard)
@UsePipes(validation)
export class ContentReportsController {
  constructor(private readonly reports: ContentReportsService) {}

  @Post()
  @HttpCode(200)
  create(@Req() req: Request, @Body() body: CreateReportInputDto) {
    return this.reports.create(req.user.$id, body);
  }
}

/** Fila de moderação: só administradores (rótulo `admin` da conta). */
@Controller('admin/moderation')
@UseGuards(AppwriteSessionGuard)
@Roles(['admin'])
@UsePipes(validation)
export class ModerationController {
  constructor(private readonly moderation: ModerationService) {}

  @Get('reports')
  @Header('Cache-Control', 'private, no-store')
  queue(@Query() query: ModerationQueueQuery) {
    return this.moderation.queue(query.status, query.page, query.pageSize);
  }

  @Post('decisions')
  @HttpCode(200)
  decide(@Req() req: Request, @Body() body: ModerationDecisionInput) {
    return this.moderation.decide(req.user.$id, body);
  }
}
