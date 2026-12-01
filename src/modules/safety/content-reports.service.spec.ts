import {
  BadRequestException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { SafetyTablesDB } from '../../../test/support/safety-tables-db';
import { ContentReportsService } from './content-reports.service';
import { ReportTargetsService } from './report-targets.service';
import { REPORTS_PER_DAY_LIMIT } from './safety.constants';

describe('ContentReportsService', () => {
  const ana = { $id: 'p-ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'f-ana' };
  const bia = { $id: 'p-bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'f-bia' };

  const setup = () => {
    const db = new SafetyTablesDB()
      .seed('user_profiles', [ana, bia])
      .seed('content_reports', [])
      .seed('games', [{ $id: 'g1', slug: 'hades' }])
      .seed('ratings', [
        { $id: 'r-bia', ownerFingerprint: 'f-bia', gameId: 'g1', rating: 1, content: '<p>Texto ofensivo</p>' },
        { $id: 'r-ana', ownerFingerprint: 'f-ana', gameId: 'g1', rating: 5, content: '<p>Minha review</p>' },
      ])
      .seed('lists', [
        { $id: 'l-private', ownerFingerprint: 'f-bia', title: 'Rascunho', isPublic: false },
      ]);
    const appwrite = { tablesDB: db } as any;
    const service = new ContentReportsService(
      appwrite,
      new ReportTargetsService(appwrite),
    );
    return { db, service };
  };

  const report = {
    targetType: 'review' as const,
    targetId: 'r-bia',
    reason: 'harassment' as const,
    note: '  ataque pessoal  ',
  };

  it('registra a denúncia sem devolver quem denunciou', async () => {
    const { db, service } = setup();
    const result = await service.create(ana.userId, report);

    expect(result).toEqual({ status: 'received' });
    expect(JSON.stringify(result)).not.toContain(ana.$id);
    expect(db.rows('content_reports')).toEqual([
      expect.objectContaining({
        $id: ContentReportsService.rowId(ana.$id, 'review', 'r-bia'),
        reporterProfileId: ana.$id,
        targetOwnerProfileId: bia.$id,
        reason: 'harassment',
        note: 'ataque pessoal',
        excerpt: 'Texto ofensivo',
        status: 'open',
      }),
    ]);
  });

  it('aceita uma denúncia por pessoa por item; repetir não duplica', async () => {
    const { db, service } = setup();
    await service.create(ana.userId, report);
    await expect(service.create(ana.userId, { ...report, reason: 'spam' })).resolves.toEqual({
      status: 'already_reported',
    });
    expect(db.rows('content_reports')).toHaveLength(1);
    expect(db.rows('content_reports')[0].reason).toBe('harassment');
  });

  it('duas requisições simultâneas resultam em um único registro', async () => {
    const { db, service } = setup();
    const results = await Promise.all([
      service.create(ana.userId, report),
      service.create(ana.userId, report),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'already_reported',
      'received',
    ]);
    expect(db.rows('content_reports')).toHaveLength(1);
  });

  it('pessoas diferentes podem denunciar o mesmo item', async () => {
    const { db, service } = setup();
    db.seed('user_profiles', [ana, bia, { $id: 'p-caio', userId: 'u-caio', fingerprint: 'f-caio', gamertag: 'caio' }]);
    await service.create(ana.userId, report);
    await service.create('u-caio', report);
    expect(db.rows('content_reports')).toHaveLength(2);
  });

  it('recusa denunciar o próprio conteúdo', async () => {
    const { service } = setup();
    await expect(
      service.create(ana.userId, { ...report, targetId: 'r-ana' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('recusa conteúdo inexistente ou que não é público', async () => {
    const { service } = setup();
    await expect(
      service.create(ana.userId, { ...report, targetId: 'missing' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.create(ana.userId, { ...report, targetType: 'list', targetId: 'l-private' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('exige um perfil: sessão sem perfil não denuncia', async () => {
    const { service } = setup();
    await expect(service.create('u-unknown', report)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('limita a quantidade de denúncias por pessoa em 24 horas', async () => {
    const { db, service } = setup();
    db.seed(
      'content_reports',
      Array.from({ length: REPORTS_PER_DAY_LIMIT }, (_, index) => ({
        $id: `old-${index}`,
        reporterProfileId: ana.$id,
        $createdAt: new Date().toISOString(),
      })),
    );
    await expect(service.create(ana.userId, report)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });
});
