import { MemoryTablesDB } from '../../../test/support/memory-tables-db';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { NotificationPreferencesService } from './notification-preferences.service';
import {
  buildPushPayload,
  PushNotificationsService,
} from './push-notifications.service';
import {
  isAllowedPushEndpoint,
  PushSubscriptionsService,
} from './push-subscriptions.service';
import type { WebPushTransport } from './push-transport';

const ENDPOINT_A = 'https://fcm.googleapis.com/fcm/send/device-a';
const ENDPOINT_B = 'https://updates.push.services.mozilla.com/wpush/v2/device-b';
const keys = { p256dh: 'BPublicKeyBase64url', auth: 'authSecret' };

describe('web push', () => {
  let db: MemoryTablesDB;
  let appwrite: Appwrite;
  let transport: { send: jest.Mock };
  let subscriptions: PushSubscriptionsService;
  let push: PushNotificationsService;
  const savedEnv = { ...process.env };
  const now = new Date();

  const enableVapid = () => {
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = 'public';
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = 'private';
    process.env.WEB_PUSH_SUBJECT = 'mailto:contato@example.com';
  };

  const notice = (overrides: Record<string, unknown> = {}) => ({
    $id: `n-${db.rows('notifications').length + 1}`,
    $createdAt: new Date(now.getTime() - 60_000).toISOString(),
    recipientProfileId: 'ana',
    senderProfileId: 'bia',
    type: 'new_follower',
    title: 'bia começou a seguir você',
    body: 'Veja o perfil e, se quiser, siga de volta.',
    entityId: 'ana',
    targetUrl: '/player/bia',
    read: false,
    ...overrides,
  });

  beforeEach(() => {
    delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    delete process.env.WEB_PUSH_SUBJECT;
    db = new MemoryTablesDB();
    db.seed('user_profiles', [
      { $id: 'ana', userId: 'u-ana', gamertag: 'ana' },
      { $id: 'bia', userId: 'u-bia', gamertag: 'bia' },
    ]);
    db.seed('notifications', []);
    db.seed('notification_receipts', []);
    db.seed('notification_preferences', []);
    db.seed('push_subscriptions', []);
    appwrite = { tablesDB: db } as unknown as Appwrite;
    transport = { send: jest.fn().mockResolvedValue({ statusCode: 201 }) };
    subscriptions = new PushSubscriptionsService(appwrite);
    push = new PushNotificationsService(
      appwrite,
      subscriptions,
      transport as unknown as WebPushTransport,
    );
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe('without VAPID keys', () => {
    it('refuses subscriptions and never reads or sends anything', async () => {
      await expect(
        subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys }),
      ).rejects.toMatchObject({ status: 503 });
      const listRows = jest.spyOn(db, 'listRows');
      db.rows('notifications').push(notice());
      await expect(push.dispatch(now)).resolves.toBe(0);
      expect(listRows).not.toHaveBeenCalled();
      expect(transport.send).not.toHaveBeenCalled();
    });
  });

  describe('with VAPID keys', () => {
    beforeEach(enableVapid);

    it('subscribes and unsubscribes per device', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys }, 'Chrome');
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_B, keys });
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys }); // repetir é seguro
      expect(db.rows('push_subscriptions').map((row) => row.endpoint).sort()).toEqual(
        [ENDPOINT_A, ENDPOINT_B].sort(),
      );

      await subscriptions.unsubscribe('u-ana', ENDPOINT_A);
      expect(db.rows('push_subscriptions').map((row) => row.endpoint)).toEqual([ENDPOINT_B]);
    });

    it('moves a device to whoever is signed in and ignores removing someone else', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      await subscriptions.unsubscribe('u-bia', ENDPOINT_A);
      expect(db.rows('push_subscriptions')).toHaveLength(1);

      await subscriptions.subscribe('u-bia', { endpoint: ENDPOINT_A, keys });
      expect(db.rows('push_subscriptions')).toEqual([
        expect.objectContaining({ profileId: 'bia', endpoint: ENDPOINT_A }),
      ]);
    });

    it('only accepts browser push services as endpoints', async () => {
      expect(isAllowedPushEndpoint(ENDPOINT_A)).toBe(true);
      expect(isAllowedPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
      for (const endpoint of [
        'http://fcm.googleapis.com/fcm/send/x',
        'https://evil.example/fcm.googleapis.com',
        'https://fcm.googleapis.com.evil.example/x',
        'https://user:pass@fcm.googleapis.com/x',
        'https://fcm.googleapis.com:8443/x',
        'https://169.254.169.254/latest',
      ])
        expect(isAllowedPushEndpoint(endpoint)).toBe(false);
      await expect(
        subscriptions.subscribe('u-ana', { endpoint: 'https://127.0.0.1/x', keys }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('sends a recent notice once to every device, in the service worker format', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_B, keys });
      db.rows('notifications').push(notice());

      await expect(push.dispatch(now)).resolves.toBe(1);
      await expect(push.dispatch(now)).resolves.toBe(0); // reivindicado: não repete
      expect(transport.send).toHaveBeenCalledTimes(2);

      const [device, payload, options] = transport.send.mock.calls[0];
      expect(device.keys).toEqual(keys);
      expect(options.vapid).toEqual({
        publicKey: 'public',
        privateKey: 'private',
        subject: 'mailto:contato@example.com',
      });
      expect(JSON.parse(payload)).toEqual({
        notification: expect.objectContaining({
          title: 'bia começou a seguir você',
          body: 'Veja o perfil e, se quiser, siga de volta.',
          tag: 'new_follower:ana',
          data: expect.objectContaining({
            url: '/player/bia',
            onActionClick: {
              default: { operation: 'navigateLastFocusedOrOpen', url: '/player/bia' },
            },
          }),
        }),
      });
    });

    it('lets only one of two instances send the same notice', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      db.rows('notifications').push(notice());
      const other = new PushNotificationsService(
        appwrite,
        subscriptions,
        transport as unknown as WebPushTransport,
      );
      await Promise.all([push.dispatch(now), other.dispatch(now)]);
      expect(transport.send).toHaveBeenCalledTimes(1);
    });

    it('respects the push preference of the category', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      await new NotificationPreferencesService(appwrite).update('u-ana', {
        social: { push: false },
      });
      db.rows('notifications').push(notice());
      db.rows('notifications').push(
        notice({ $id: 'n-session', type: 'session_reminder', entityId: 'session-1', targetUrl: undefined }),
      );

      await push.dispatch(now);
      expect(transport.send).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(transport.send.mock.calls[0][1]);
      expect(payload.notification.data.url).toBe('/jogatina/session-1');
    });

    it('skips read, old and system notices', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      db.rows('notifications').push(
        notice({ $id: 'read', read: true }),
        notice({ $id: 'old', $createdAt: new Date(now.getTime() - 60 * 60_000).toISOString() }),
        notice({ $id: 'badge', type: 'badge_unlocked' }),
      );
      await expect(push.dispatch(now)).resolves.toBe(0);
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('removes subscriptions the push service reports as expired', async () => {
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_A, keys });
      await subscriptions.subscribe('u-ana', { endpoint: ENDPOINT_B, keys });
      transport.send.mockImplementation(async (device: { endpoint: string }) => {
        if (device.endpoint === ENDPOINT_A)
          throw Object.assign(new Error('gone'), { statusCode: 410 });
        if (device.endpoint === ENDPOINT_B)
          throw Object.assign(new Error('busy'), { statusCode: 429 });
        return { statusCode: 201 };
      });
      db.rows('notifications').push(notice());

      await push.dispatch(now);
      expect(db.rows('push_subscriptions').map((row) => row.endpoint)).toEqual([ENDPOINT_B]);
    });

    it('builds safe click targets and clips long texts', () => {
      const payload = buildPushPayload({
        ...notice({ targetUrl: '//evil.example', body: 'x'.repeat(500), actorCount: 3 }),
      } as any);
      expect(payload.notification.data.url).toBe('/feed');
      expect(payload.notification.body.length).toBeLessThanOrEqual(240);
      expect(payload.notification.renotify).toBe(false);
    });
  });
});
