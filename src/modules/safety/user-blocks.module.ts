import { Module } from '@nestjs/common';
import { UserBlocksController } from './user-blocks.controller';
import { UserBlocksService } from './user-blocks.service';

/**
 * Bloqueios entre perfis. Exporta `UserBlocksService` para as leituras que
 * precisam esconder perfis (feed, comentários, notificações) e para as
 * escritas que precisam recusar interação. Depende só da infraestrutura
 * global, para que qualquer módulo de domínio possa importá-lo sem ciclo.
 */
@Module({
  controllers: [UserBlocksController],
  providers: [UserBlocksService],
  exports: [UserBlocksService],
})
export class UserBlocksModule {}
