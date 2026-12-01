import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { TransactionService } from 'src/infra/appwrite/transaction.service';
import { ProfileService } from './profile.service';
import { AppwriteException, Models } from 'node-appwrite';

type MockRow = { $id: string; [key: string]: unknown };
type ReadArgs = { tableId: string; rowId: string };
type WriteArgs = ReadArgs & {
  data: Record<string, unknown>;
  transactionId?: string;
};

describe('Registration completion receipts', () => {
  function setup() {
    const rows = new Map<string, MockRow>();
    const inviter = {
      $id: 'inviter-profile',
      userId: 'inviter',
      status: 'active',
      inviteCode: 'valid',
    };
    const db = {
      listRows: jest.fn(({ queries }: { queries: string[] }) => {
        const parsed = queries.map(
          (query) =>
            JSON.parse(query) as { attribute?: string; values: string[] },
        );
        const invite = parsed.find((q) => q.attribute === 'inviteCode');
        const identity = parsed.find((q) =>
          ['userId', 'fingerprint'].includes(q.attribute ?? ''),
        );
        const profiles = [...rows.entries()]
          .filter(([key]) => key.startsWith('user_profiles:'))
          .map(([, value]) => value)
          .filter(
            (profile) =>
              !identity || profile[identity.attribute!] === identity.values[0],
          );
        return Promise.resolve(
          invite
            ? {
                rows: invite.values[0] === 'valid' ? [inviter] : [],
                total: invite.values[0] === 'valid' ? 1 : 0,
              }
            : { rows: profiles, total: profiles.length },
        );
      }),
      getRow: jest.fn(({ tableId, rowId }: ReadArgs) => {
        const row = rows.get(`${tableId}:${rowId}`);
        if (!row)
          return Promise.reject(new AppwriteException('Not found', 404));
        return Promise.resolve(row);
      }),
      createRow: jest.fn(({ tableId, rowId, data }: WriteArgs) => {
        const row = { $id: rowId, ...data };
        rows.set(`${tableId}:${rowId}`, row);
        return Promise.resolve(row);
      }),
      updateRow: jest.fn(({ tableId, rowId, data }: WriteArgs) => {
        const row = { $id: rowId, ...rows.get(`${tableId}:${rowId}`), ...data };
        rows.set(`${tableId}:${rowId}`, row);
        return Promise.resolve(row);
      }),
      createOperations: jest.fn(),
    };
    const service = new ProfileService(
      { tablesDB: db } as unknown as Appwrite,
      {
        runInTransaction: <T>(work: (ctx: { txId: string }) => Promise<T>) =>
          work({ txId: 'tx' }),
      } as TransactionService,
      { sync: jest.fn().mockResolvedValue(undefined) } as any,
      { set: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, db, rows };
  }
  const user = { $id: 'user', email: 'test@example.com' } as Models.User;
  it('distinguishes an accepted invitation without exposing it in analytics metadata', async () => {
    const { service } = setup();
    const profile = await service.create(user, 'player', 'valid');
    expect(profile.registration).toEqual({
      created: true,
      inviteAccepted: true,
    });
    expect(
      (await service.create(user, 'player', 'valid')).registration.created,
    ).toBe(false);
  });
  it('rejects invalid invitations before creating the profile or granting a bonus', async () => {
    const { service, db } = setup();
    await expect(service.create(user, 'player', 'invalid')).rejects.toThrow(
      'Código de convite inválido',
    );
    expect(db.createRow).not.toHaveBeenCalled();
    expect(db.createOperations).not.toHaveBeenCalled();
  });
  it('resumes a failed completion without paying welcome/invitation twice', async () => {
    const { service, db } = setup();
    const update = db.updateRow.getMockImplementation()!;
    let failed = false;
    db.updateRow.mockImplementation(async (args) => {
      if (args.data.type === 'registration_complete' && !failed) {
        failed = true;
        throw new Error('completion unavailable');
      }
      return update(args);
    });
    await expect(service.create(user, 'player', 'valid')).rejects.toThrow(
      'completion unavailable',
    );
    const listRows = db.listRows.getMockImplementation()!;
    db.listRows.mockImplementation((args) => {
      if (
        args.queries.some(
          (query: string) =>
            (JSON.parse(query) as { attribute?: string }).attribute ===
            'inviteCode',
        )
      )
        return Promise.resolve({ rows: [], total: 0 });
      return listRows(args);
    });
    const result = await service.create(user, 'player');
    expect(result.registration).toEqual({
      created: true,
      inviteAccepted: true,
    });
    const rewards = db.createRow.mock.calls.filter(
      ([call]) => call.tableId === 'zcoin_transactions',
    );
    expect(rewards).toHaveLength(2);
    expect((await service.create(user, 'player')).registration.created).toBe(
      false,
    );
  });
  it('does not turn an existing legacy account into a new signup', async () => {
    const { service, rows, db } = setup();
    rows.set('user_profiles:legacy', {
      $id: 'legacy',
      userId: user.$id,
      gamertag: 'player',
      fingerprint: 'legacy',
    });
    expect(
      (await service.create(user, 'player', 'valid')).registration,
    ).toEqual({ created: false, inviteAccepted: false });
    expect(db.createOperations).not.toHaveBeenCalled();
  });
  it('preserves the profile and rewards after the account email changes', async () => {
    const { service, db } = setup();
    const original = await service.create(user, 'player');
    db.createRow.mockClear();
    db.updateRow.mockClear();
    db.createOperations.mockClear();
    const changedEmail = { ...user, email: 'new@example.com' };

    const restored = await service.create(changedEmail, 'player');

    expect(restored).toMatchObject({
      $id: original.$id,
      userId: user.$id,
      fingerprint: original.fingerprint,
      registration: { created: false, inviteAccepted: false },
    });
    expect(db.createRow).not.toHaveBeenCalled();
    expect(db.updateRow).not.toHaveBeenCalled();
    expect(db.createOperations).not.toHaveBeenCalled();
  });
  it('resumes a pending receipt after an email change without repeating rewards', async () => {
    const { service, db, rows } = setup();
    const update = db.updateRow.getMockImplementation()!;
    db.updateRow.mockImplementationOnce((args) => {
      if (args.data.type === 'registration_complete')
        return Promise.reject(new Error('completion unavailable'));
      return update(args);
    });
    await expect(service.create(user, 'player')).rejects.toThrow(
      'completion unavailable',
    );
    const original = [...rows.values()].find(
      (row) => row.userId === user.$id && row.gamertag === 'player',
    )!;
    const restored = await service.create(
      { ...user, email: 'new@example.com' },
      'player',
    );
    expect(restored).toMatchObject({
      $id: original.$id,
      fingerprint: original.fingerprint,
      registration: { created: true, inviteAccepted: false },
    });
    expect(
      db.createRow.mock.calls.filter(
        ([call]) => call.tableId === 'zcoin_transactions',
      ),
    ).toHaveLength(1);
    expect(
      db.createRow.mock.calls.filter(
        ([call]) => call.tableId === 'user_profiles',
      ),
    ).toHaveLength(1);
  });
  it('does not claim a different account profile through its email fingerprint', async () => {
    const { service, db } = setup();
    await service.create(user, 'player');
    db.createRow.mockClear();
    db.createOperations.mockClear();
    await expect(
      service.create({ ...user, $id: 'another-account' }, 'other'),
    ).rejects.toThrow('Perfil já vinculado a outra conta');
    expect(db.createRow).not.toHaveBeenCalled();
    expect(db.createOperations).not.toHaveBeenCalled();
  });
  it('identifies which registration field needs fixing with a stable code', async () => {
    const { service, db } = setup();
    const codeOf = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error: { getResponse?: () => unknown }) => error.getResponse?.(),
      );
    expect(await codeOf(service.create(user, 'player', 'invalid'))).toEqual(
      expect.objectContaining({
        statusCode: 400,
        code: 'REGISTRATION_INVITE_INVALID',
        message: 'Código de convite inválido',
      }),
    );
    expect(await codeOf(service.create(user, 'no spaces!'))).toEqual(
      expect.objectContaining({ code: 'REGISTRATION_GAMERTAG_INVALID' }),
    );
    expect(
      await codeOf(
        service.create({ ...user, $id: 'inviter' }, 'player', 'valid'),
      ),
    ).toEqual(expect.objectContaining({ code: 'REGISTRATION_INVITE_SELF' }));
    expect(db.createRow).not.toHaveBeenCalled();
  });
  it('refuses a social account without email before touching any profile', async () => {
    const { service, db } = setup();
    for (const email of ['', '   ', undefined]) {
      await expect(
        service.create({ ...user, email } as Models.User, 'player'),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'REGISTRATION_EMAIL_REQUIRED',
        }),
      });
    }
    expect(db.listRows).not.toHaveBeenCalled();
    expect(db.createRow).not.toHaveBeenCalled();
  });
  it('registers a social sign-in account with only a gamertag', async () => {
    const { service } = setup();
    const social = {
      $id: 'oauth-user',
      email: 'gamer@gmail.com',
      passwordUpdate: '',
    } as Models.User;
    const profile = await service.create(social, 'gamer_one');
    expect(profile).toMatchObject({
      userId: 'oauth-user',
      gamertag: 'gamer_one',
      registration: { created: true, inviteAccepted: false },
    });
  });
});
