import { Logger } from '@nestjs/common';
import { MemoryTablesDB } from '../../../test/support/memory-tables-db';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { GameplaySessionNotificationsService } from '../gameplay-sessions/gameplay-session-notifications.service';
import { sendGameplaySessionEmail } from '../gameplay-sessions/gameplay-session-email';
import type { UserBlocksService } from '../safety/user-blocks.service';
import {
  defaultNotificationPreferences,
  isNotificationAllowed,
  isNotificationTypeAllowed,
} from './notification-preferences';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationPublisher } from './notification-publisher.service';
import { CommentNotificationService } from '../webhook/handlers/comment-notification.service';
import { EmailTemplateService } from './email-template.service';
import { SocialNotificationsService } from './social-notifications.service';

describe('notification preferences', () => {
  let db: MemoryTablesDB;
  let appwrite: Appwrite;
  let messaging: { createEmail: jest.Mock };
  let service: NotificationPreferencesService;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    db = new MemoryTablesDB();
    db.seed('user_profiles', [
      { $id: 'ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'fp-ana' },
      { $id: 'bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'fp-bia' },
    ]);
    db.seed('notification_preferences', []);
    db.seed('notifications', []);
    db.seed('notification_receipts', []);
    messaging = { createEmail: jest.fn().mockResolvedValue({}) };
    appwrite = { tablesDB: db, messaging } as unknown as Appwrite;
    service = new NotificationPreferencesService(appwrite);
    delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    delete process.env.WEB_PUSH_SUBJECT;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('starts with everything on, without writing a row', async () => {
    await expect(service.get('u-ana')).resolves.toEqual({
      preferences: defaultNotificationPreferences(),
      channels: {
        social: ['inApp', 'email', 'push'],
        sessions: ['inApp', 'email', 'push'],
        releases: ['inApp', 'push'],
        news: ['email'],
      },
      pushAvailable: false,
    });
    expect(db.rows('notification_preferences')).toEqual([]);
  });

  it('saves partial changes per person and keeps the rest', async () => {
    await service.update('u-ana', { social: { email: false } });
    const view = await service.update('u-ana', {
      sessions: { push: false },
      news: { email: false },
    });

    expect(view.preferences.social).toEqual({ inApp: true, email: false, push: true });
    expect(view.preferences.sessions).toEqual({ inApp: true, email: true, push: false });
    expect(view.preferences.news).toEqual({ email: false });
    expect(db.rows('notification_preferences')).toEqual([
      expect.objectContaining({ $id: 'ana', userId: 'u-ana', socialEmail: false, sessionsPush: false, newsEmail: false }),
    ]);
    // Outra pessoa continua no padrão.
    await expect(service.get('u-bia')).resolves.toMatchObject({
      preferences: defaultNotificationPreferences(),
    });
  });

  it('ignores channels that do not exist in a category', async () => {
    await service.update('u-ana', { releases: { email: false } as any, news: { push: false } as any });
    expect(db.rows('notification_preferences')).toEqual([]);
  });

  it('reports push as available only with the full VAPID configuration', async () => {
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = 'pub';
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = 'priv';
    await expect(service.get('u-ana')).resolves.toMatchObject({ pushAvailable: false });
    process.env.WEB_PUSH_SUBJECT = 'mailto:contato@example.com';
    await expect(service.get('u-ana')).resolves.toMatchObject({ pushAvailable: true });
  });

  it('falls back to the defaults when preferences cannot be read', async () => {
    const broken = {
      getRow: jest.fn().mockRejectedValue(new Error('timeout')),
    } as unknown as Appwrite['tablesDB'];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(isNotificationAllowed(broken, 'ana', 'social', 'email')).resolves.toBe(true);
  });

  it('never mutes session invites in the panel, which need an answer', async () => {
    await service.update('u-ana', { sessions: { inApp: false } });
    await expect(isNotificationTypeAllowed(db as any, 'ana', 'session_invite', 'inApp')).resolves.toBe(true);
    await expect(isNotificationTypeAllowed(db as any, 'ana', 'session_reminder', 'inApp')).resolves.toBe(false);
    await expect(isNotificationTypeAllowed(db as any, 'ana', 'badge_unlocked', 'inApp')).resolves.toBe(true);
  });

  describe('respected by the senders', () => {
    it('skips the social notice in the panel when Social is off', async () => {
      await service.update('u-ana', { social: { inApp: false } });
      db.seed('connections', [{ $id: 'c', requesterProfileId: 'bia', targetProfileId: 'ana' }]);
      const social = new SocialNotificationsService(
        appwrite,
        new NotificationPublisher(appwrite, { kick: jest.fn() } as any),
        { isBlockedBetween: jest.fn().mockResolvedValue(false) } as unknown as UserBlocksService,
      );
      await expect(
        social.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' }),
      ).resolves.toBe('muted');
      expect(db.rows('notifications')).toEqual([]);
    });

    it('mutes Jogatina notices in the panel but keeps the retry contract', async () => {
      await service.update('u-ana', { sessions: { inApp: false } });
      const sessions = new GameplaySessionNotificationsService(
        appwrite as never,
        {} as never,
      );
      const reminder = {
        recipientProfileId: 'ana',
        senderProfileId: 'bia',
        type: 'session_reminder',
        title: 'Sua Jogatina começa em breve',
        body: '...',
        entityId: 'session-1',
      };
      await expect(sessions.create(reminder, { rowId: 'reminder-1' })).resolves.toBeNull();
      // Repetir a entrega continua dando 409, como o lembrete espera.
      await expect(sessions.create(reminder, { rowId: 'reminder-1' })).rejects.toMatchObject({ code: 409 });
      expect(db.rows('notifications')).toEqual([]);

      await sessions.create({ ...reminder, type: 'session_invite', title: 'Convite' });
      expect(db.rows('notifications')).toHaveLength(1);
    });

    it('keeps the reply notice but skips the reply email when Social by email is off', async () => {
      await service.update('u-ana', { social: { email: false } });
      db.seed('game_comments', [
        { $id: 'parent', userProfile: 'ana', gameId: 'g1', content: 'Oi' },
      ]);
      db.seed('games', [{ $id: 'g1', name: 'Hades', slug: 'hades' }]);
      const comments = new CommentNotificationService(
        appwrite,
        { trackLifecycle: (_l: unknown, _m: unknown, work: () => unknown) => work() } as never,
        new EmailTemplateService(),
      );
      await comments.handleCommentCreate({
        $id: 'reply',
        parentId: 'parent',
        userProfile: 'bia',
        gameId: 'g1',
        content: 'Resposta',
      });
      expect(db.rows('notifications')).toEqual([
        expect.objectContaining({ recipientProfileId: 'ana', type: 'game_comment' }),
      ]);
      expect(messaging.createEmail).not.toHaveBeenCalled();
    });

    it('skips Jogatina emails when Jogatinas by email is off', async () => {
      const logger = new Logger('test');
      await service.update('u-ana', { sessions: { email: false } });
      await expect(
        sendGameplaySessionEmail(appwrite, logger, { $id: 'ana', userId: 'u-ana' }, 'Assunto', '<p>oi</p>'),
      ).resolves.toBe(false);
      await expect(
        sendGameplaySessionEmail(appwrite, logger, { $id: 'bia', userId: 'u-bia' }, 'Assunto', '<p>oi</p>'),
      ).resolves.toBe(true);
      expect(messaging.createEmail).toHaveBeenCalledTimes(1);
      expect(messaging.createEmail.mock.calls[0][4]).toEqual(['u-bia']);
    });
  });
});
