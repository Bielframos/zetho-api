import { Module } from '@nestjs/common';
import { RatingsController } from './ratings.controller';
import { RatingsService } from './ratings.service';
import { ZCoinsModule } from '../zcoins/zcoins.module';
import { UserBlocksModule } from '../safety/user-blocks.module';

@Module({
  imports: [ZCoinsModule, UserBlocksModule],
  controllers: [RatingsController],
  providers: [RatingsService],
  exports: [RatingsService],
})
export class RatingsModule {}
