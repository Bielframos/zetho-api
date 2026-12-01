import { CacheModule } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { AppwriteModule } from 'src/infra/appwrite/appwrite.module';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { EventsModule } from 'src/infra/events/events.module';
import { OutboxService } from 'src/infra/events/outbox.service';
import { GAME_RELEASE_EVENT } from './game-release-notifications.service';
import { NotificationsModule } from './notifications.module';
import { SOCIAL_NOTIFICATION_EVENT } from './social-notifications';

describe('NotificationsModule', () => {
  it('registers each notification handler exactly once', async () => {
    const registerHandler = jest.fn();
    const module = await Test.createTestingModule({
      imports: [
        CacheModule.register({ isGlobal: true }),
        AppwriteModule,
        EventsModule,
        NotificationsModule,
      ],
    })
      .overrideProvider(Appwrite)
      .useValue({ tablesDB: {}, messaging: {} })
      .overrideProvider(TransactionService)
      .useValue({ runInTransaction: jest.fn() })
      .overrideProvider(OutboxService)
      .useValue({ registerHandler, enqueue: jest.fn(), enqueueImmediate: jest.fn() })
      .compile();
    await module.init();

    const types = registerHandler.mock.calls.map(([type]) => type).sort();
    expect(types).toEqual(
      [SOCIAL_NOTIFICATION_EVENT, GAME_RELEASE_EVENT].sort(),
    );
    await module.close();
  });
});
