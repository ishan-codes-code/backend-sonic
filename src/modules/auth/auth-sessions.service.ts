import { Injectable, Inject } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../../infrastructure/database/schema';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';

type InsertSession = typeof schema.sessions.$inferInsert;

@Injectable()
export class AuthSessionsService {
  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
  ) {}

  async create(session: InsertSession) {
    const [newSession] = await this.db
      .insert(schema.sessions)
      .values(session)
      .returning();
    return newSession;
  }

  async findById(id: string) {
    return this.db.query.sessions.findFirst({
      where: eq(schema.sessions.id, id),
    });
  }

  async delete(id: string) {
    await this.db.delete(schema.sessions).where(eq(schema.sessions.id, id));
  }

  async updateHashIfMatches(
    id: string,
    oldHash: string,
    newHash: string,
    expiresAt: Date,
  ): Promise<boolean> {
    const updated = await this.db
      .update(schema.sessions)
      .set({ refreshTokenHash: newHash, expiresAt })
      .where(
        and(
          eq(schema.sessions.id, id),
          eq(schema.sessions.refreshTokenHash, oldHash),
        ),
      )
      .returning();
    return updated.length > 0;
  }

  async deleteAllForUser(userId: string) {
    await this.db
      .delete(schema.sessions)
      .where(eq(schema.sessions.userId, userId));
  }
}
