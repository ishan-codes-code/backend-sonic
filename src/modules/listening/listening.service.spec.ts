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

  it('never turns completed back to false and never drops duration on replay', async () => {
    const lastEvent = {
      id: 'event-1',
      userId: 'user-1',
      songId: 'song-1',
      durationListenedSeconds: 200,
      completed: true,
    };
    const updatedEvent = { ...lastEvent };
    const db = createDbMock({ updatedEvents: [updatedEvent], lastEvent });
    const service = new ListeningService(db as any);

    await expect(
      service.recordPlay('user-1', {
        songId: 'song-1',
        durationListenedSeconds: 30,
        completed: false,
      }),
    ).resolves.toEqual(updatedEvent);

    const setArg = db.mocks.updateSet.mock.calls[0][0];
    expect(rendered(setArg.durationListenedSeconds)).toEqual({
      sql: 'GREATEST(COALESCE("listening_events"."duration_listened_seconds", 0), $1)',
      params: [30],
    });
    expect(rendered(setArg.completed)).toEqual({
      sql: 'COALESCE("listening_events"."completed", false) OR $1',
      params: [false],
    });
    expect(rendered(setArg.playedAt)).toEqual({ sql: 'now()', params: [] });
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

  describe.each([
    { duration: 200, position: 165, completed: true },
    { duration: 200, position: 164, completed: false },
    { duration: 40, position: 5, completed: false },
    { duration: 40, position: 20, completed: true },
    { duration: 0, position: 0, completed: false },
    { duration: 200, position: 10, completed: false },
  ])(
    'syncProgress marks completed=$completed for duration=$duration position=$position',
    ({ duration, position, completed }) => {
      it('computes completion from the 35s and halfway rules', async () => {
        const db = createDbMock();
        const service = new ListeningService(db as any);
        const recordPlaySpy = jest
          .spyOn(service, 'recordPlay')
          .mockResolvedValue({} as any);

        await expect(
          service.syncProgress('user-1', {
            mediaId: 'song-1',
            position,
            duration,
            timestamp: 0,
          }),
        ).resolves.toEqual({ success: true });

        expect(recordPlaySpy).toHaveBeenCalledWith('user-1', {
          songId: 'song-1',
          durationListenedSeconds: Math.floor(position),
          completed,
        });
      });
    },
  );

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

      await expect(
        service.syncProgress('user-1', {
          mediaId: 'song-9',
          position: 10,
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
          position: 10,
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
          position: 10,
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
