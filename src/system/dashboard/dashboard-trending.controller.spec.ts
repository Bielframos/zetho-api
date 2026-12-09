import {
  BadRequestException,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { DashboardTrendingController } from './dashboard-trending.controller';
import { TrendingFeedQueryDto } from './dashboard.dto';

describe('DashboardTrendingController', () => {
  const makeController = () => {
    const trending = {
      getTrendingFeed: jest
        .fn()
        .mockResolvedValue({ items: [], hasMore: false, nextCursor: null }),
    };
    return {
      controller: new DashboardTrendingController(trending as any),
      trending,
    };
  };

  const transformQuery = (value: Record<string, unknown>) =>
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }).transform(value, {
      type: 'query',
      metatype: TrendingFeedQueryDto,
      data: undefined,
    });

  it('expõe GET /dashboard/trending com sessão opcional', () => {
    const handler = DashboardTrendingController.prototype.getTrendingFeed;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      'dashboard/trending',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      OptionalAppwriteSessionGuard,
    ]);
  });

  it('atende visitantes com os padrões de paginação', async () => {
    const { controller, trending } = makeController();
    await controller.getTrendingFeed({ user: null }, {});
    expect(trending.getTrendingFeed).toHaveBeenCalledWith(
      undefined,
      1,
      12,
      undefined,
    );
  });

  it('repassa quem lê, a paginação e o cursor validados', async () => {
    const { controller, trending } = makeController();
    const query = (await transformQuery({
      page: '2',
      pageSize: '20',
      cursor: 'abcdef012345.24',
    })) as TrendingFeedQueryDto;
    await controller.getTrendingFeed({ user: { $id: 'viewer' } }, query);
    expect(trending.getTrendingFeed).toHaveBeenCalledWith(
      'viewer',
      2,
      20,
      'abcdef012345.24',
    );
  });

  it.each([
    { pageSize: '0' },
    { pageSize: '51' },
    { page: '1.5' },
    { cursor: 'abc' },
    { cursor: 'ABCDEF012345.1' },
    { scope: 'connections' },
  ])('recusa parâmetros inválidos: %o', async (query) => {
    await expect(transformQuery(query)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
