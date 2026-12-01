import {
  DiaryDateValidationError,
  assertDiaryOrder,
  autoFillDiaryDates,
  diaryDay,
  diaryToday,
  parseDiaryDateInput,
} from './entry-diary-date';

const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof DiaryDateValidationError ? error.reason : error;
  }
  return null;
};

describe('entry diary dates', () => {
  const now = new Date('2026-11-30T15:00:00.000Z');

  it('normalizes calendar days to midnight UTC and keeps undefined/null semantics', () => {
    expect(parseDiaryDateInput('2026-03-10', now)).toBe(
      '2026-03-10T00:00:00.000Z',
    );
    expect(parseDiaryDateInput(undefined, now)).toBeUndefined();
    expect(parseDiaryDateInput(null, now)).toBeNull();
    expect(parseDiaryDateInput('', now)).toBeNull();
  });

  it('rejects malformed, impossible, too old and future days', () => {
    expect(reason(() => parseDiaryDateInput('10/03/2026', now))).toBe(
      'invalid',
    );
    expect(reason(() => parseDiaryDateInput('2026-02-30', now))).toBe(
      'invalid',
    );
    expect(reason(() => parseDiaryDateInput(20260310, now))).toBe('invalid');
    expect(reason(() => parseDiaryDateInput('1949-12-31', now))).toBe(
      'too_old',
    );
    expect(reason(() => parseDiaryDateInput('2026-12-02', now))).toBe(
      'future',
    );
  });

  it('accepts "today" for people in time zones ahead of UTC', () => {
    // 15:00 UTC is already 2026-12-01 in Kiribati (UTC+14).
    expect(parseDiaryDateInput('2026-12-01', now)).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });

  it('reads stored Appwrite datetimes as calendar days without shifting', () => {
    expect(diaryDay('2026-03-10T00:00:00.000+00:00')).toBe('2026-03-10');
    expect(diaryDay(null)).toBeNull();
    expect(diaryDay('lixo')).toBeNull();
  });

  it('requires the start to be on or before the finish', () => {
    expect(() =>
      assertDiaryOrder('2026-03-10T00:00:00.000Z', '2026-03-10T00:00:00.000Z'),
    ).not.toThrow();
    expect(() => assertDiaryOrder('2026-03-10T00:00:00.000Z', null)).not.toThrow();
    expect(
      reason(() =>
        assertDiaryOrder(
          '2026-03-11T00:00:00.000Z',
          '2026-03-10T00:00:00.000+00:00',
        ),
      ),
    ).toBe('start_after_finish');
  });

  it('uses the São Paulo civil day as the product "today"', () => {
    // 01:30 UTC on Dec 1st is still Nov 30th in São Paulo (UTC-3).
    expect(diaryToday(new Date('2026-12-01T01:30:00.000Z'))).toBe(
      '2026-11-30',
    );
  });

  describe('auto fill on one-tap status', () => {
    it('fills the finish day when marking completed without one', () => {
      expect(autoFillDiaryDates('playing', 'completed', {}, now)).toEqual({
        finishedAt: '2026-11-30T00:00:00.000Z',
      });
      expect(autoFillDiaryDates(undefined, 'completed', {}, now)).toEqual({
        finishedAt: '2026-11-30T00:00:00.000Z',
      });
    });

    it('never overwrites an informed date', () => {
      expect(
        autoFillDiaryDates(
          'playing',
          'completed',
          { finishedAt: '2025-01-02T00:00:00.000+00:00' },
          now,
        ),
      ).toEqual({});
      expect(
        autoFillDiaryDates(
          'backlog',
          'playing',
          { startedAt: '2026-01-01T00:00:00.000Z' },
          now,
        ),
      ).toEqual({});
    });

    it('fills the start day for "playing" only when the entry has no dates', () => {
      expect(autoFillDiaryDates('backlog', 'playing', {}, now)).toEqual({
        startedAt: '2026-11-30T00:00:00.000Z',
      });
      // A replay of a finished game cannot get a start after its finish.
      expect(
        autoFillDiaryDates(
          'completed',
          'playing',
          { finishedAt: '2025-01-02T00:00:00.000Z' },
          now,
        ),
      ).toEqual({});
    });

    it('does nothing when the status did not change or was cleared', () => {
      expect(autoFillDiaryDates('completed', 'completed', {}, now)).toEqual({});
      expect(autoFillDiaryDates('completed', undefined, {}, now)).toEqual({});
      expect(autoFillDiaryDates('backlog', 'dropped', {}, now)).toEqual({});
    });
  });
});
