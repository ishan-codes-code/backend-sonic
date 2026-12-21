import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ListeningService } from './listening.service';
import { PlaySource } from './dto/listening.dto';

describe('ListeningService', () => {
  it('updates a specific listening event without inserting a duplicate', async () => {
    const updatedEvent = {
      id: 'event-1',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 214,
      completed: true,
      isManualAdd: true,
    };
    const db = createDbMock({ updatedEvents: [updatedEvent] });
    const service = new ListeningService(db as any);

    await expect(
      service.recordPlay('user-1', {
        id: 'event-1',
        durationListenedSeconds: 214,
        completed: true,
      }),
    ).resolves.toEqual(updatedEvent);

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.query.listeningEvents.findFirst).not.toHaveBeenCalled();
  });

  it('throws when updating an event that does not belong to the user', async () => {
    const db = createDbMock({ updatedEvents: [] });
    const service = new ListeningService(db as any);

    await expect(
      service.recordPlay('user-1', {
        id: 'missing-event',
        completed: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('requires a song id when creating a new listening event', async () => {
    const db = createDbMock();
    const service = new ListeningService(db as any);

    await expect(service.recordPlay('user-1', {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('always updates the row when the same song played within 30 minutes', async () => {
    const lastEvent = {
      id: 'event-1',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 100,
      completed: false,
    };
    const updatedEvent = { ...lastEvent };
    const db = createDbMock({ updatedEvents: [updatedEvent], lastEvent });
    const service = new ListeningService(db as any);

    // A replay with less progress and no completion flag still refreshes the row.
    await expect(
      service.recordPlay('user-1', {
        songId: 'song-1',
        durationListenedSeconds: 50,
        completed: false,
      }),
    ).resolves.toEqual(updatedEvent);

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
    const setArg = db.mocks.updateSet.mock.calls[0][0];
    expect(rendered(setArg.durationListenedSeconds)).toEqual({
      sql: 'GREATEST(COALESCE("listening_events"."duration_listened_seconds", 0), $1)',
      params: [50],
    });
    expect(rendered(setArg.completed)).toEqual({
      sql: 'COALESCE("listening_events"."completed", false) OR $1',
      params: [false],
    });
    expect(rendered(setArg.playedAt)).toEqual({ sql: 'now()', params: [] });
  });

  it('inserts a new row instead of updating a completed (locked) row', async () => {
    const lastEvent = {
      id: 'event-1',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 200,
      completed: true,
    };
    const insertedEvent = {
      id: 'event-2',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 30,
      completed: false,
    };
    const db = createDbMock({ insertedEvents: [insertedEvent], lastEvent });
    const service = new ListeningService(db as any);

    await expect(
      service.recordPlay('user-1', {
        songId: 'song-1',
        durationListenedSeconds: 30,
        completed: false,
      }),
    ).resolves.toEqual(insertedEvent);

    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.mocks.insertValues.mock.calls[0][0]).toMatchObject({
      songId: 'song-1',
      durationListenedSeconds: 30,
      completed: false,
    });
  });

  it('merges completion when the replay completes the song', async () => {
    const lastEvent = {
      id: 'event-1',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 120,
      completed: false,
    };
    const updatedEvent = {
      ...lastEvent,
      durationListenedSeconds: 180,
      completed: true,
    };
    const db = createDbMock({ updatedEvents: [updatedEvent], lastEvent });
    const service = new ListeningService(db as any);

    await expect(
      service.recordPlay('user-1', {
        songId: 'song-1',
        durationListenedSeconds: 180,
        completed: true,
      }),
    ).resolves.toEqual(updatedEvent);

    const setArg = db.mocks.updateSet.mock.calls[0][0];
    expect(rendered(setArg.durationListenedSeconds)).toEqual({
      sql: 'GREATEST(COALESCE("listening_events"."duration_listened_seconds", 0), $1)',
      params: [180],
    });
    expect(rendered(setArg.completed)).toEqual({
      sql: 'COALESCE("listening_events"."completed", false) OR $1',
      params: [true],
    });
    expect(rendered(setArg.playedAt)).toEqual({ sql: 'now()', params: [] });
  });

  describe('syncProgress heard tracking', () => {
    const T0 = 1_710_000_000_000;
    const SONG = 'song-1';
    const USER = 'user-1';

    async function report(
      service: ListeningService,
      position: number,
      atSec: number,
      duration: number = 200,
    ) {
      return service.syncProgress(USER, {
        mediaId: SONG,
        position,
        duration,
        timestamp: T0 + atSec * 1000,
      });
    }

    async function playFullSong(service: ListeningService) {
      const positions = [10, 40, 70, 100, 130, 160, 190];
      for (let i = 0; i < positions.length; i++) {
        await report(service, positions[i], i * 30);
      }
    }

    it('does not write to the DB under 30s heard', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 0, 0);
      await report(service, 15, 15);
      await report(service, 29, 29);

      expect(db.rows).toHaveLength(0);
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('ignores missing or non-positive duration without seeding a tracker', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await expect(report(service, 100, 0, 0)).resolves.toEqual({
        success: true,
      });
      await expect(report(service, 100, 0, -5)).resolves.toEqual({
        success: true,
      });
      await expect(
        service.syncProgress(USER, {
          mediaId: SONG,
          position: 100,
          timestamp: T0,
        }),
      ).resolves.toEqual({ success: true });
      expect(db.rows).toHaveLength(0);

      // Still a first report (heard = position), so the ignored reports at
      // position 100 did not seed tracker state.
      await report(service, 30, 30);
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
    });

    it('records a normal full play as one completed row', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await playFullSong(service);

      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(190);
      expect(db.rows[0].completed).toBe(true);
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it('completes a short song once heard reaches 30s near the end', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 5, 0, 40);
      await report(service, 35, 30, 40);

      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(35);
      expect(db.rows[0].completed).toBe(true);
    });

    it('ignores tail reports after completion (no second row, playedAt untouched)', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);
      await playFullSong(service);
      const playedAt = db.rows[0].playedAt.getTime();
      const updates = db.update.mock.calls.length;

      await report(service, 195, 210);
      await report(service, 200, 240);

      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(190);
      expect(db.rows[0].playedAt.getTime()).toBe(playedAt);
      expect(db.update).toHaveBeenCalledTimes(updates);
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it('treats repeated reports at the completion position as tail, not restart', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      // 60s song completes at position 30 (30s from the end, heard 30 >= 30).
      await report(service, 0, 0, 60);
      await report(service, 30, 30, 60);
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      expect(db.rows[0].completed).toBe(true);
      const playedAt = db.rows[0].playedAt.getTime();
      const updates = db.update.mock.calls.length;

      // Position 30 is <= 35 but not below lastPosition (30): tail, no write.
      await report(service, 30, 60, 60);
      await report(service, 30, 90, 60);
      await report(service, 30, 120, 60);

      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      expect(db.rows[0].playedAt.getTime()).toBe(playedAt);
      expect(db.update).toHaveBeenCalledTimes(updates);
      expect(db.insert).toHaveBeenCalledTimes(1);

      // A drop below the last position still restarts and inserts a new row.
      await report(service, 0, 150, 60);
      await report(service, 30, 180, 60);
      expect(db.rows).toHaveLength(2);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      expect(db.rows[0].playedAt.getTime()).toBe(playedAt);
      expect(db.rows[1].durationListenedSeconds).toBe(30);
      expect(db.rows[1].completed).toBe(true);
    });

    it('never stores more than duration when parts of the song are replayed', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 0, 0, 120);
      await report(service, 30, 30, 120);
      await report(service, 60, 60, 120);
      expect(db.rows[0].durationListenedSeconds).toBe(60);
      await report(service, 0, 90, 120); // rewind adds nothing
      await report(service, 30, 120, 120);
      await report(service, 60, 150, 120); // heard reaches the 120s cap
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      await report(service, 0, 180, 120); // rewind again
      await report(service, 30, 210, 120); // uncapped heard would be 150
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      await report(service, 60, 240, 120); // uncapped heard would be 180
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      expect(db.rows[0].completed).toBe(false);
      await report(service, 90, 270, 120);
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      expect(db.rows[0].completed).toBe(true);
    });

    it('inserts a new row on replay after completion, even within 30 minutes', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);
      await playFullSong(service);
      const firstPlayedAt = db.rows[0].playedAt.getTime();

      await report(service, 5, 210); // restart: heard 5, no write yet
      expect(db.rows).toHaveLength(1);
      await report(service, 35, 240); // heard 35: new row, locked row untouched
      expect(db.rows).toHaveLength(2);
      expect(db.rows[0].durationListenedSeconds).toBe(190);
      expect(db.rows[0].completed).toBe(true);
      expect(db.rows[0].playedAt.getTime()).toBe(firstPlayedAt);
      expect(db.rows[1].durationListenedSeconds).toBe(35);
      expect(db.rows[1].completed).toBe(false);

      await report(service, 65, 270); // merges into the new row only
      expect(db.rows).toHaveLength(2);
      expect(db.rows[1].durationListenedSeconds).toBe(65);
      expect(db.rows[0].durationListenedSeconds).toBe(190);
    });

    it('does not count a seek to 80%', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 30, 0);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      await report(service, 160, 30); // seek: advance 130 > elapsed + 5
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      await report(service, 190, 60); // advance 30 counts; heard 60 < half
      expect(db.rows[0].durationListenedSeconds).toBe(60);
      expect(db.rows[0].completed).toBe(false);
    });

    it('does not count a first report past 35s (seek or server restart)', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 160, 0);
      expect(db.rows).toHaveLength(0);
      await report(service, 190, 30);
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      expect(db.rows[0].completed).toBe(false);
    });

    it('adds nothing on rewind, then counts forward advances again', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 30, 0);
      await report(service, 60, 30);
      await report(service, 90, 60);
      expect(db.rows[0].durationListenedSeconds).toBe(90);
      await report(service, 30, 90); // rewind: advance -60 adds nothing
      expect(db.rows[0].durationListenedSeconds).toBe(90);
      await report(service, 60, 120);
      expect(db.rows[0].durationListenedSeconds).toBe(120);
    });

    it('counts 1-2 missed reports (elapsed up to 90s)', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 30, 0, 300);
      await report(service, 90, 90, 300); // two missed: advance 60 in 90s
      expect(db.rows[0].durationListenedSeconds).toBe(90);
      await report(service, 150, 150, 300); // one missed: advance 60 in 60s
      expect(db.rows[0].durationListenedSeconds).toBe(150);
    });

    it('adds nothing after a gap over 90s', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      await report(service, 30, 0, 300);
      await report(service, 150, 180, 300); // elapsed 180 > 90
      expect(db.rows[0].durationListenedSeconds).toBe(30);
      await report(service, 180, 210, 300);
      expect(db.rows[0].durationListenedSeconds).toBe(60);
    });

    it('never drops the stored value after a server restart mid-song', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);
      await report(service, 30, 0, 400);
      await report(service, 60, 30, 400);
      await report(service, 90, 60, 400);
      await report(service, 120, 90, 400);
      expect(db.rows[0].durationListenedSeconds).toBe(120);

      const restarted = new ListeningService(db as any);
      await report(restarted, 150, 120, 400); // first report: heard 0
      await report(restarted, 180, 150, 400); // segment heard 30 < stored 120
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      await report(restarted, 210, 180, 400);
      await report(restarted, 240, 210, 400);
      expect(db.rows[0].durationListenedSeconds).toBe(120);
      await report(restarted, 270, 240, 400);
      await report(restarted, 300, 270, 400);
      await report(restarted, 330, 300, 400);
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0].durationListenedSeconds).toBe(180);
      expect(db.rows[0].completed).toBe(false);
    });

    it('resets the tracker after 30 minutes idle', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);
      await report(service, 30, 0);
      expect(db.rows).toHaveLength(1);

      const nowSpy = jest.spyOn(Date, 'now');
      let nowMs = Date.now();
      nowSpy.mockImplementation(() => nowMs);
      try {
        nowMs += 31 * 60 * 1000;
        await report(service, 40, 31 * 60); // idle-expired: first report, heard 0
        expect(db.rows).toHaveLength(1);
        expect(db.rows[0].durationListenedSeconds).toBe(30);
        await report(service, 70, 31 * 60 + 30); // heard 30, outside the old row window
        expect(db.rows).toHaveLength(2);
        expect(db.rows[1].durationListenedSeconds).toBe(30);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('caps the number of trackers', async () => {
      const db = createFakeDb();
      const service = new ListeningService(db as any);

      for (let i = 0; i < 10_001; i++) {
        await service.syncProgress(USER, {
          mediaId: `song-${i}`,
          position: 0,
          duration: 200,
          timestamp: T0,
        });
      }

      expect((service as any).progressTrackers.size).toBe(10_000);
    });
  });

  it('syncProgress returns success and logs a warning when recordPlay fails', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      const db = createDbMock();
      const service = new ListeningService(db as any);
      const failure = Object.assign(new Error('connection reset'), {
        code: 'ECONNRESET',
      });
      jest.spyOn(service, 'recordPlay').mockRejectedValue(failure);

      // First report at 30s: heard = 30, so a write is attempted.
      await expect(
        service.syncProgress('user-1', {
          mediaId: 'song-9',
          position: 30,
          duration: 200,
          timestamp: 0,
        }),
      ).resolves.toEqual({ success: true });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('song-9');
      expect(message).toContain('ECONNRESET');
      expect(message).toContain('connection reset');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('syncProgress logs the cause code and message without SQL or params', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      const db = createDbMock();
      const service = new ListeningService(db as any);
      const failure = Object.assign(
        new Error(
          'Failed query: select * from "songs" where "id" = $1\nparams: secret-song-id',
        ),
        {
          cause: Object.assign(new Error('connection refused'), {
            code: 'ECONNREFUSED',
          }),
        },
      );
      jest.spyOn(service, 'recordPlay').mockRejectedValue(failure);

      await expect(
        service.syncProgress('user-1', {
          mediaId: 'song-9',
          position: 30,
          duration: 200,
          timestamp: 0,
        }),
      ).resolves.toEqual({ success: true });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('song-9');
      expect(message).toContain('ECONNREFUSED');
      expect(message).toContain('connection refused');
      expect(message).not.toContain('Failed query');
      expect(message).not.toContain('select * from');
      expect(message).not.toContain('secret-song-id');
    } finally {
      warnSpy.mockRestore();
    }
  });

  describe('recordPlay playSource', () => {
    it('stores playSource when inserting a fresh event', async () => {
      const insertedEvent = {
        id: 'event-9',
        userId: 'user-1',
        songId: 'song-1',
        durationListenedSeconds: 10,
        completed: false,
        playSource: 'radio',
      };
      const db = createDbMock({ insertedEvents: [insertedEvent] });
      const service = new ListeningService(db as any);

      await expect(
        service.recordPlay('user-1', {
          songId: 'song-1',
          durationListenedSeconds: 10,
          playSource: PlaySource.RADIO,
        }),
      ).resolves.toEqual(insertedEvent);

      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(db.mocks.insertValues).toHaveBeenCalledTimes(1);
      expect(db.mocks.insertValues.mock.calls[0][0]).toMatchObject({
        playSource: 'radio',
      });
    });

    it('does not change playSource on replay-coalesce', async () => {
      const lastEvent = {
        id: 'event-1',
        userId: 'user-1',
        songId: 'song-1',
        durationListenedSeconds: 100,
        completed: false,
        playSource: 'playlist',
      };
      const db = createDbMock({
        updatedEvents: [{ ...lastEvent }],
        lastEvent,
      });
      const service = new ListeningService(db as any);

      await service.recordPlay('user-1', {
        songId: 'song-1',
        durationListenedSeconds: 50,
        playSource: PlaySource.RADIO,
      });

      expect(db.update).toHaveBeenCalledTimes(1);
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.mocks.updateSet.mock.calls[0][0]).not.toHaveProperty(
        'playSource',
      );
    });

    it('does not change playSource on the dto.id update path', async () => {
      const updatedEvent = {
        id: 'event-1',
        userId: 'user-1',
        songId: 'song-1',
        durationListenedSeconds: 214,
        completed: true,
        playSource: 'search',
      };
      const db = createDbMock({ updatedEvents: [updatedEvent] });
      const service = new ListeningService(db as any);

      await service.recordPlay('user-1', {
        id: 'event-1',
        completed: true,
        playSource: PlaySource.QUEUE,
      });

      expect(db.update).toHaveBeenCalledTimes(1);
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.mocks.updateSet.mock.calls[0][0]).not.toHaveProperty(
        'playSource',
      );
    });
  });

  it('syncProgress never logs a message starting with "Failed query"', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      const db = createDbMock();
      const service = new ListeningService(db as any);
      jest
        .spyOn(service, 'recordPlay')
        .mockRejectedValue(
          new Error(
            'Failed query: select * from "songs"\nparams: secret-song-id',
          ),
        );

      await expect(
        service.syncProgress('user-1', {
          mediaId: 'song-9',
          position: 30,
          duration: 200,
          timestamp: 0,
        }),
      ).resolves.toEqual({ success: true });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('database query failed');
      expect(message).not.toContain('Failed query');
      expect(message).not.toContain('select * from');
      expect(message).not.toContain('secret-song-id');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

function rendered(value: SQL) {
  const { sql, params } = new PgDialect().sqlToQuery(value);
  return { sql, params };
}

function createDbMock({
  updatedEvents = [],
  insertedEvents = [],
  lastEvent = null,
}: {
  updatedEvents?: unknown[];
  insertedEvents?: unknown[];
  lastEvent?: unknown;
} = {}) {
  const updateReturning = jest.fn().mockResolvedValue(updatedEvents);
  const updateWhere = jest.fn().mockReturnValue({ returning: updateReturning });
  const updateSet = jest.fn().mockReturnValue({ where: updateWhere });

  const insertReturning = jest.fn().mockResolvedValue(insertedEvents);
  const insertValues = jest
    .fn()
    .mockReturnValue({ returning: insertReturning });

  return {
    query: {
      listeningEvents: {
        findFirst: jest.fn().mockResolvedValue(lastEvent),
      },
    },
    update: jest.fn().mockReturnValue({ set: updateSet }),
    insert: jest.fn().mockReturnValue({ values: insertValues }),
    mocks: { updateSet, updateWhere, updateReturning, insertValues },
  };
}

// In-memory listening_events stand-in for syncProgress sequence tests: it
// applies the GREATEST / completed-OR / now() SQL the service emits, and
// findFirst returns the latest row inside the 30-minute cutoff the service
// passes (single user+song per test). Rows are exposed for assertions.
function createFakeDb() {
  const rows: any[] = [];
  let seq = 0;
  let playedAtSeq = 0;
  const nextPlayedAt = () => new Date(Date.now() + ++playedAtSeq);
  const dialect = new PgDialect();

  const findFirst = jest.fn(async (args: any) => {
    const { params } = dialect.sqlToQuery(args.where);
    // PgDialect serializes the cutoff Date param to an ISO string.
    const cutoffParam = params.find(
      (p: unknown) => typeof p === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(p),
    ) as string | undefined;
    const cutoff = cutoffParam ? new Date(cutoffParam) : undefined;
    const candidates = rows
      .filter((row) => !cutoff || row.playedAt >= cutoff)
      .sort((a, b) => b.playedAt.getTime() - a.playedAt.getTime());
    return candidates[0] ?? null;
  });

  const insertValues = jest.fn((values: any) => ({
    returning: async () => {
      const row = {
        id: `event-${++seq}`,
        playedAt: nextPlayedAt(),
        playSource: null,
        ...values,
      };
      rows.push(row);
      return [row];
    },
  }));

  const updateSet = jest.fn((setArg: any) => ({
    where: (whereArg: any) => ({
      returning: async () => {
        const { params } = dialect.sqlToQuery(whereArg);
        const row = rows.find((candidate) => candidate.id === params[0]);
        if (!row) {
          return [];
        }
        for (const [field, value] of Object.entries<any>(setArg)) {
          if (value instanceof SQL) {
            const { sql, params: valueParams } = dialect.sqlToQuery(value);
            if (sql.includes('GREATEST')) {
              row[field] = Math.max(row[field] ?? 0, Number(valueParams[0]));
            } else if (sql.includes(' OR ')) {
              row[field] = Boolean(row[field]) || Boolean(valueParams[0]);
            } else if (sql === 'now()') {
              row[field] = nextPlayedAt();
            }
          } else {
            row[field] = value;
          }
        }
        return [row];
      },
    }),
  }));

  return {
    rows,
    query: { listeningEvents: { findFirst } },
    update: jest.fn().mockReturnValue({ set: updateSet }),
    insert: jest.fn().mockReturnValue({ values: insertValues }),
  };
}
