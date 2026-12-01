import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import {
  ContentReportsController,
  ModerationController,
} from './moderation.controller';
import { UserBlocksController } from './user-blocks.controller';

describe('Acesso às rotas de segurança', () => {
  const guardFor = (user: unknown) =>
    new AppwriteSessionGuard(
      { get: jest.fn().mockResolvedValue(user), set: jest.fn() } as any,
      {} as any,
      new Reflector(),
    );
  const context = (
    controller: any,
    handler: string,
    authorization?: string,
  ) => {
    const request: any = { headers: authorization ? { authorization } : {} };
    return {
      request,
      ctx: {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => controller.prototype[handler],
        getClass: () => controller,
      } as any,
    };
  };

  it.each([
    [ContentReportsController],
    [UserBlocksController],
    [ModerationController],
  ])('%p exige sessão', (controller) => {
    expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toContain(
      AppwriteSessionGuard,
    );
  });

  it('denunciar sem login é recusado', async () => {
    const { ctx } = context(ContentReportsController, 'create');
    await expect(guardFor(null).canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('pessoa sem o rótulo admin não acessa a fila nem decide', async () => {
    const guard = guardFor({ $id: 'u1', labels: [] });
    for (const handler of ['queue', 'decide']) {
      const { ctx } = context(ModerationController, handler, 'Bearer jwt');
      await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
  });

  it('administrador acessa a fila', async () => {
    const { ctx, request } = context(
      ModerationController,
      'queue',
      'Bearer jwt',
    );
    await expect(
      guardFor({ $id: 'admin', labels: ['admin'] }).canActivate(ctx),
    ).resolves.toBe(true);
    expect(request.user.$id).toBe('admin');
  });

  it('qualquer pessoa logada pode denunciar', async () => {
    const { ctx } = context(ContentReportsController, 'create', 'Bearer jwt');
    await expect(
      guardFor({ $id: 'u1', labels: [] }).canActivate(ctx),
    ).resolves.toBe(true);
  });
});
