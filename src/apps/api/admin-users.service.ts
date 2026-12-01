import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, isNull, or } from 'drizzle-orm';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { DRIZZLE_PROVIDER } from '../../infrastructure/database/database.module';
import * as schema from '../../infrastructure/database/schema';

export interface AdminUserEntry {
  id: string;
  name: string;
  email: string;
  role: string;
  approved: boolean;
  createdAt: Date;
}

/**
 * Admin user management: list, approve, reject, promote, demote. Single
 * statements only (neon-http has no interactive transactions); related rows
 * (sessions, playlists including Favorites, listening history, taste
 * signals) are removed by the schema's onDelete cascades when a user row is
 * deleted.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    @Inject(DRIZZLE_PROVIDER)
    private readonly db: NeonHttpDatabase<typeof schema>,
  ) {}

  async listUsers(): Promise<AdminUserEntry[]> {
    const rows = await this.db.query.users.findMany({
      columns: {
        id: true,
        name: true,
        email: true,
        role: true,
        emailVerified: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      approved: row.emailVerified === true,
      createdAt: row.createdAt,
    }));
  }

  async approveUser(id: string): Promise<{ id: string; approved: true }> {
    const existing = await this.findById(id);
    if (!existing) {
      throw new NotFoundException('User not found.');
    }
    if (existing.emailVerified === true) {
      throw new BadRequestException('User is already approved.');
    }
    const updated = await this.db
      .update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, id))
      .returning({ id: schema.users.id });
    if (updated.length === 0) {
      throw new NotFoundException('User not found.');
    }
    return { id, approved: true };
  }

  /**
   * Deletes a pending user only. The pending-only condition lives in the
   * delete itself, so a concurrent approval leaves zero rows to delete and
   * the call fails instead of removing an approved user or admin.
   */
  async rejectUser(id: string): Promise<{ id: string; rejected: true }> {
    const deleted = await this.db
      .delete(schema.users)
      .where(
        and(
          eq(schema.users.id, id),
          eq(schema.users.role, 'user'),
          or(
            eq(schema.users.emailVerified, false),
            isNull(schema.users.emailVerified),
          ),
        ),
      )
      .returning({ id: schema.users.id });
    if (deleted.length > 0) {
      return { id, rejected: true };
    }
    const existing = await this.findById(id);
    if (!existing) {
      throw new NotFoundException('User not found.');
    }
    throw new BadRequestException('Only pending users can be rejected.');
  }

  async makeAdmin(id: string): Promise<{ id: string; role: 'admin' }> {
    const existing = await this.findById(id);
    if (!existing) {
      throw new NotFoundException('User not found.');
    }
    if (existing.emailVerified !== true) {
      throw new BadRequestException('Only approved users can be made admin.');
    }
    if (existing.role === 'admin') {
      throw new BadRequestException('User is already an admin.');
    }
    const updated = await this.db
      .update(schema.users)
      .set({ role: 'admin' })
      .where(eq(schema.users.id, id))
      .returning({ id: schema.users.id });
    if (updated.length === 0) {
      throw new NotFoundException('User not found.');
    }
    return { id, role: 'admin' };
  }

  async removeAdmin(
    id: string,
    currentUserId: string,
  ): Promise<{ id: string; role: 'user' }> {
    if (id === currentUserId) {
      throw new BadRequestException('You cannot remove your own admin role.');
    }
    const existing = await this.findById(id);
    if (!existing) {
      throw new NotFoundException('User not found.');
    }
    if (existing.role !== 'admin') {
      throw new BadRequestException('User is not an admin.');
    }
    const updated = await this.db
      .update(schema.users)
      .set({ role: 'user' })
      .where(eq(schema.users.id, id))
      .returning({ id: schema.users.id });
    if (updated.length === 0) {
      throw new NotFoundException('User not found.');
    }
    return { id, role: 'user' };
  }

  private findById(id: string) {
    return this.db.query.users.findFirst({
      where: eq(schema.users.id, id),
    });
  }
}
