import type {
  Invitation,
  InvitationStore,
  Membership,
  MembershipStore,
  TeamRole,
} from '@basaltkit/teams'
import { assertColumnLengths, type ColumnLimits, MYSQL_VARCHAR_DEFAULT as V, resolveColumnLimits } from './column-limits.js'

import { type StoreRlsOptions, TenantScope } from './tenant-scope.js'

export { ColumnLengthError, type ColumnLimit, type ColumnLimits } from './column-limits.js'
export { StoreRlsError, type StoreRlsOptions } from './tenant-scope.js'

const PKG = '@basaltkit/teams-prisma'

/**
 * Prisma-backed implementations of the `@basaltkit/teams` stores (memberships and
 * invitations) for production databases (PostgreSQL, MySQL, …). Bring your
 * generated `PrismaClient` whose schema includes the `Team*` models (see the
 * bundled `prisma/schema.prisma`); the stores only touch those delegates.
 *
 * The production counterpart to `@basaltkit/teams-sqlite` — same contracts,
 * different backend.
 */

// Prisma-return row shapes (DateTime → Date; nullable columns → null).
interface PMembership {
  tenantId: string
  userId: string
  role: string
  createdAt: Date
}
interface PInvitation {
  id: string
  tenantId: string
  email: string
  role: string
  token: string
  invitedBy: string | null
  expiresAt: Date
  acceptedAt: Date | null
  revokedAt: Date | null
}

/**
 * The minimal Prisma delegate surface the stores call — a real `PrismaClient`
 * with the `Team*` models is assignable, so pass it directly. Method arguments
 * are typed `any` on purpose (Prisma's generated method generics can't be
 * reproduced by a hand-written interface); return types stay precise.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export interface PrismaTeamsClient {
  teamMembership: {
    findUnique(a: any): Promise<PMembership | null>
    findMany(a: any): Promise<PMembership[]>
    upsert(a: any): Promise<PMembership>
    updateMany(a: any): Promise<{ count: number }>
    deleteMany(a: any): Promise<{ count: number }>
  }
  teamInvitation: {
    findUnique(a: any): Promise<PInvitation | null>
    findFirst(a: any): Promise<PInvitation | null>
    findMany(a: any): Promise<PInvitation[]>
    create(a: any): Promise<PInvitation>
    updateMany(a: any): Promise<{ count: number }>
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// The @basaltkit/teams contracts model time as epoch-ms numbers; Prisma models it
// as DateTime. Convert at the edges.
// Same folding as `canonicalInviteEmail` in @basaltkit/teams (kept local so this
// store works against any 3.x/4.x teams peer).
const canonicalEmail = (email: string): string => email.trim().toLowerCase()
const ms = (d: Date): number => d.getTime()
const at = (n: number): Date => new Date(n)

// --- column limits ----------------------------------------------------------

export type TeamsColumnLimits = ColumnLimits<{
  TeamMembership: 'tenantId' | 'userId' | 'role'
  TeamInvitation: 'id' | 'tenantId' | 'email' | 'role' | 'token' | 'invitedBy'
}>

/**
 * The capacities of the bundled `schema.mysql.prisma` — what `columnLimits:
 * 'mysql'` selects. `email` is VARCHAR(254), the longest valid address; the
 * rest are keys or short identifiers at VARCHAR(191). Spread it to override
 * one column after widening it.
 */
export const teamsMysqlColumnLimits: TeamsColumnLimits = {
  TeamMembership: { tenantId: V, userId: V, role: V },
  TeamInvitation: { id: V, tenantId: V, email: 254, role: V, token: V, invitedBy: V },
}

export interface PrismaTeamsStoreOptions {
  /**
   * Refuse (throw `ColumnLengthError`) a value longer than its column instead
   * of letting the database truncate it — on MySQL outside strict mode a cut
   * invitation email no longer matches its recipient and a cut token hash no
   * longer matches the link that was sent. `'mysql'` uses the limits of the bundled
   * `schema.mysql.prisma`; pass an object for a schema of your own. Default:
   * unchecked (PostgreSQL and SQLite store any length).
   */
  columnLimits?: 'mysql' | TeamsColumnLimits
  /**
   * PostgreSQL row-level security: every operation tells the database which
   * tenant it is for, so the policies of `rlsPolicySql` (@basaltkit/prisma)
   * apply to these tables too. Off by default; see the README for the
   * migration it needs. Pass a plain PrismaClient, not one extended with
   * `tenancyExtension`.
   */
  rls?: boolean | StoreRlsOptions
}

// --- memberships ------------------------------------------------------------

const toMembership = (r: PMembership): Membership => ({
  tenantId: r.tenantId,
  userId: r.userId,
  role: r.role,
  createdAt: ms(r.createdAt),
})

export class PrismaMembershipStore implements MembershipStore {
  private readonly limits: TeamsColumnLimits | undefined
  private readonly scope: TenantScope<PrismaTeamsClient>

  constructor(
    private readonly client: PrismaTeamsClient,
    options: PrismaTeamsStoreOptions = {},
  ) {
    this.limits = resolveColumnLimits(PKG, options.columnLimits, teamsMysqlColumnLimits)
    this.scope = new TenantScope(PKG, () => this.client, options.rls)
  }

  async add(membership: Membership): Promise<void> {
    assertColumnLengths(PKG, this.limits, 'TeamMembership', {
      tenantId: membership.tenantId,
      userId: membership.userId,
      role: membership.role,
    })
    await this.scope.run(membership.tenantId, (client) =>
      client.teamMembership.upsert({
        where: { tenantId_userId: { tenantId: membership.tenantId, userId: membership.userId } },
        create: {
          tenantId: membership.tenantId,
          userId: membership.userId,
          role: membership.role,
          createdAt: at(membership.createdAt),
        },
        update: { role: membership.role, createdAt: at(membership.createdAt) },
      }),
    )
  }

  async find(tenantId: string, userId: string): Promise<Membership | null> {
    const r = await this.scope.run(tenantId, (client) =>
      client.teamMembership.findUnique({ where: { tenantId_userId: { tenantId, userId } } }),
    )
    return r ? toMembership(r) : null
  }

  async list(tenantId: string): Promise<Membership[]> {
    const rows = await this.scope.run(tenantId, (client) =>
      client.teamMembership.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } }),
    )
    return rows.map(toMembership)
  }

  /**
   * Every membership of one user, across tenants — "which organisations am I
   * in?". Call it for the signed-in user only: it is not scoped to a tenant.
   */
  async listForUser(userId: string): Promise<Membership[]> {
    const find = (client: PrismaTeamsClient): Promise<PMembership[]> =>
      client.teamMembership.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
    if (!this.scope.enabled) return (await find(this.client)).map(toMembership)
    const found: PMembership[] = []
    for (const tenantId of await this.scope.tenantsOf('team_memberships', 'userId', userId)) {
      found.push(...(await this.scope.run(tenantId, find)))
    }
    return found.map(toMembership).sort((a, b) => a.createdAt - b.createdAt)
  }

  async setRole(tenantId: string, userId: string, role: TeamRole): Promise<void> {
    assertColumnLengths(PKG, this.limits, 'TeamMembership', { role })
    await this.scope.run(tenantId, (client) => client.teamMembership.updateMany({ where: { tenantId, userId }, data: { role } }))
  }

  async remove(tenantId: string, userId: string): Promise<void> {
    await this.scope.run(tenantId, (client) => client.teamMembership.deleteMany({ where: { tenantId, userId } }))
  }
}

// --- invitations ------------------------------------------------------------

const toInvitation = (r: PInvitation): Invitation => {
  const inv: Invitation = {
    id: r.id,
    tenantId: r.tenantId,
    email: r.email,
    role: r.role,
    token: r.token,
    expiresAt: ms(r.expiresAt),
  }
  if (r.invitedBy !== null) inv.invitedBy = r.invitedBy
  if (r.acceptedAt !== null) inv.acceptedAt = ms(r.acceptedAt)
  if (r.revokedAt !== null) inv.revokedAt = ms(r.revokedAt)
  return inv
}

// pending = not accepted and not revoked (expiry is the caller's concern)
const PENDING = { acceptedAt: null, revokedAt: null }
const INVITATIONS = 'team_invitations'

export class PrismaInvitationStore implements InvitationStore {
  private readonly limits: TeamsColumnLimits | undefined
  private readonly scope: TenantScope<PrismaTeamsClient>

  constructor(
    private readonly client: PrismaTeamsClient,
    options: PrismaTeamsStoreOptions = {},
  ) {
    this.limits = resolveColumnLimits(PKG, options.columnLimits, teamsMysqlColumnLimits)
    this.scope = new TenantScope(PKG, () => this.client, options.rls)
  }

  async create(invitation: Invitation): Promise<void> {
    const data = {
      id: invitation.id,
      tenantId: invitation.tenantId,
      email: invitation.email,
      role: invitation.role,
      token: invitation.token,
      invitedBy: invitation.invitedBy ?? null,
      expiresAt: at(invitation.expiresAt),
      acceptedAt: invitation.acceptedAt !== undefined ? at(invitation.acceptedAt) : null,
      revokedAt: invitation.revokedAt !== undefined ? at(invitation.revokedAt) : null,
    }
    assertColumnLengths(PKG, this.limits, 'TeamInvitation', data)
    await this.scope.run(invitation.tenantId, (client) => client.teamInvitation.create({ data }))
  }

  async findByToken(token: string): Promise<Invitation | null> {
    const r = await this.scope.byKey(INVITATIONS, 'token', token, (client) => client.teamInvitation.findUnique({ where: { token } }), null)
    return r ? toInvitation(r) : null
  }

  async findById(id: string): Promise<Invitation | null> {
    const r = await this.scope.byKey(INVITATIONS, 'id', id, (client) => client.teamInvitation.findUnique({ where: { id } }), null)
    return r ? toInvitation(r) : null
  }

  async listPending(tenantId: string): Promise<Invitation[]> {
    const rows = await this.scope.run(tenantId, (client) =>
      client.teamInvitation.findMany({ where: { tenantId, ...PENDING }, orderBy: { expiresAt: 'asc' } }),
    )
    return rows.map(toInvitation)
  }

  /**
   * Matches the canonical (trimmed, lower-cased) address on both sides, so a
   * mixed-case row written before `@basaltkit/teams` 4.0 canonicalised emails
   * is still found. Filtered in JS: Prisma's `mode: 'insensitive'` exists only
   * on PostgreSQL/MongoDB, and this store must work on every provider.
   */
  async findPending(tenantId: string, email: string): Promise<Invitation | null> {
    const wanted = canonicalEmail(email)
    const rows = await this.scope.run(tenantId, (client) => client.teamInvitation.findMany({ where: { tenantId, ...PENDING } }))
    const r = rows.find((row) => canonicalEmail(row.email) === wanted)
    return r ? toInvitation(r) : null
  }

  /** Compare-and-set: only a still-pending invitation flips; `false` means a concurrent accept/revoke won. */
  async markAccepted(id: string, at_: number): Promise<boolean> {
    const { count } = await this.scope.byKey(
      INVITATIONS, 'id', id,
      (client) => client.teamInvitation.updateMany({ where: { id, ...PENDING }, data: { acceptedAt: at(at_) } }),
      { count: 0 },
    )
    return count > 0
  }

  async revoke(id: string, at_: number): Promise<void> {
    await this.scope.byKey(
      INVITATIONS, 'id', id,
      (client) => client.teamInvitation.updateMany({ where: { id }, data: { revokedAt: at(at_) } }),
      { count: 0 },
    )
  }
}

// --- convenience ------------------------------------------------------------

export interface PrismaTeamsStores {
  memberships: PrismaMembershipStore
  invitations: PrismaInvitationStore
}

/**
 * Wire both team stores to your Prisma client, named to drop straight into
 * `teamsPlugin`:
 *
 * ```ts
 * const t = prismaTeamsStores(prisma) // on MySQL: prismaTeamsStores(prisma, { columnLimits: 'mysql' })
 * teamsPlugin({ memberships: t.memberships, invitations: t.invitations })
 * ```
 */
// Fail fast with an actionable message when the Prisma client lacks the models
// this package needs (the alternative is a cryptic "reading 'create' of undefined").
function ensureModel(client: unknown, delegate: string, pkg: string): void {
  let value: unknown
  try {
    value = (client as Record<string, unknown>)[delegate]
  } catch {
    return // lazy/proxy client (e.g. database-per-tenant) — validated at first use
  }
  if (value == null) {
    throw new Error(
      `${pkg}: the Prisma client has no \`${delegate}\` model. Add its models to your ` +
        `schema.prisma (run \`basalt prisma:sync\`, or copy from '${pkg}/schema.prisma'), then \`prisma generate\`.`,
    )
  }
}

export function prismaTeamsStores(client: PrismaTeamsClient, options: PrismaTeamsStoreOptions = {}): PrismaTeamsStores {
  ensureModel(client, 'teamMembership', PKG)
  return {
    memberships: new PrismaMembershipStore(client, options),
    invitations: new PrismaInvitationStore(client, options),
  }
}
