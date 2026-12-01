import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ProfileStatsController } from './profile-stats.controller';
import { ProfileStatsService } from './profile-stats.service';

describe('ProfileStatsController (public routes)', () => {
  let app: INestApplication;
  const stats = jest.fn().mockResolvedValue({ totals: { games: 0 } });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProfileStatsController],
      providers: [
        { provide: ProfileStatsService, useValue: { stats } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    stats.mockClear();
  });

  it('serves stats without a session and with a short public cache header', async () => {
    const response = await request(app.getHttpServer())
      .get('/profile/fp-ana/stats')
      .expect(200, { totals: { games: 0 } });
    expect(response.headers['cache-control']).toBe('public, max-age=60');
    expect(stats).toHaveBeenCalledWith('fp-ana');
  });
});
