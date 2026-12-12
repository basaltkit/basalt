import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { BasaltError, parseDuration, type DurationInput, type HookBus } from '@basaltkit/core'
import {
  canonicalInviteEmail,
  MemoryInvitationStore,
  MemoryMembershipStore,
  type Invitation,
  type InvitationStore,
  type MemberUser,
  type MemberUserSource,
  type Membership,
  type MembershipStore,
  type PublicInvitation,
  type TeamMemberWithUser,
  type TeamRole,
} from './stores.js'

/** SHA-256 of an invite token — only this is persisted, never the raw value. */
const hashInviteToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** An invite token was unknown, already used, revoked, or expired. */
export class TeamInviteInvalidError extends BasaltError {
  readonly status = 400
  constructor() {
    super('TEAM_INVITE_INVALID', 'This invitation link is invalid or has expired.')
  }
}

/** The acting user is not a member of the team. */
export class NotATeamMemberError extends BasaltError {
  readonly status = 403
  constructor() {
    super('TEAM_NOT_A_MEMBER', 'You are not a member of this team.')
  }
}

/** The acting user's role is below what the action requires. */
export class InsufficientTeamRoleError extends BasaltError {
  readonly status = 403
  constructor(required: TeamRole) {
    super('TEAM_ROLE_REQUIRED', `This action requires the "${required}" role or higher.`)
  }
}

/**
 * The role is not part of the ranked hierarchy (`roleRank`) and was not listed
 * in `grantableRoles`, so an acting user may not grant it.
 */
export class TeamRoleNotGrantableError extends BasaltError {
  readonly status = 403
  constructor(role: TeamRole) {
    super('TEAM_ROLE_NOT_GRANTABLE', `The role "${role}" cannot be granted by a team member.`)
  }
}

/**
 * A role requirement (e.g. `meta.teamRole`) names a role that is neither ranked
 * (`roleRank`) nor listed in `grantableRoles` — almost always a typo (`'Admin'`,
 * `'adimn'`) or an empty value. A server misconfiguration, so it fails closed
 * with a 500 instead of ranking the unknown role 0 and admitting every member.
 */
export class UnknownTeamRoleError extends BasaltError {
  readonly status = 500
  constructor(role: unknown) {
    super(
      'TEAM_ROLE_UNKNOWN',
      `The required team role ${JSON.stringify(role) ?? String(role)} is not a known role — add it to roleRank or grantableRoles, or fix the typo.`,
    )
  }
}

/**
 * A contact listing (`membersWithUsers` / `roleRecipients`) was requested
 * without a `users` directory configured on the service.
 */
export class TeamUserSourceMissingError extends BasaltError {
  readonly status = 500
  constructor() {
    super(
      'TEAM_USER_SOURCE_MISSING',
      'Team member contacts need a user directory — pass `users` to teamsPlugin()/new Teams() (e.g. your @basaltkit/auth UserSource).',
    )
  }
}

/** Refused because it would leave the team with no owner. */
export class LastOwnerError extends BasaltError {
  readonly status = 400
  constructor() {
    super('TEAM_LAST_OWNER', 'A team must keep at least one owner.')
  }
}

/** Minimal role-store surface — a @basaltkit/permissions AccessStore satisfies it. */
export interface RoleAssigner {
  assignRole(userId: string, role: string, scope: string): Promise<void>
  removeRole(userId: string, role: string, scope: string): Promise<void>
}

/** Default role hierarchy; higher rank outranks lower. */
export const DEFAULT_ROLE_RANK: Readonly<Record<string, number>> = { owner: 3, admin: 2, member: 1 }
export const OWNER: TeamRole = 'owner'

export interface TeamsOptions {
  memberships?: MembershipStore
  invitations?: InvitationStore
  /**
   * A read-only user directory, used by `membersWithUsers` / `roleRecipients`
   * to attach contact details to memberships. An `@basaltkit/auth` `UserSource`
   * satisfies it structurally: `teamsPlugin({ users: yourUserSource })`. Teams
   * never imports auth — only this shape.
   */
  users?: MemberUserSource
  /** Wired to @basaltkit/permissions to mirror memberships into role grants. */
  access?: RoleAssigner
  /**
   * Which permission role each team role becomes when `access` is set.
   * Default (`true`): the same name — team `admin` holds permission role
   * `admin` in the tenant. A map renames (`{ admin: 'institution_admin' }`) or,
   * with `false`, skips a role; roles it does not list keep their name.
   * `false` mirrors nothing (then `access` is not needed at all).
   */
  mirrorRoles?: boolean | Readonly<Record<string, string | false>>
  hooks?: HookBus
  /** Invitation link lifetime. Default 7d. */
  inviteTtl?: DurationInput
  /** Override the role hierarchy (name → rank). */
  roleRank?: Record<string, number>
  /**
   * Extra, unranked role names an acting user may grant (e.g. `['viewer']`).
   * By default an acting user can only grant roles present in `roleRank`, so
   * a free-form role string can't smuggle in a custom permission role. Roles
   * listed here are unranked unless also in `roleRank`: `can()` and
   * `meta.teamRole` match them exactly. Trusted server-side calls
   * (no `actingUserId`) are never restricted.
   */
  grantableRoles?: readonly TeamRole[]
  /** Injectable clock for tests. */
  now?: () => number
}

const publicInvite = (i: Invitation): PublicInvitation => {
  const { token: _token, ...rest } = i
  return rest
}

/**
 * Projects whatever the directory returned onto the three safe fields. The
 * fallback path calls `findById`, which on an `@basaltkit/auth` `UserSource`
 * hands back the FULL stored record (password hash, and anything else the app
 * keeps on its user row) — this is the single place that guarantees none of it
 * reaches a caller.
 */
const toMemberUser = (user: MemberUser): MemberUser => ({
  id: user.id,
  email: user.email,
  emailVerified: user.emailVerified ?? false,
})

/**
 * Team membership and email invitations for multi-user tenants. Decoupled from
 * auth and tenancy: identifiers are passed in. Optionally mirrors role changes
 * into a {@link RoleAssigner} (e.g. @basaltkit/permissions).
 */
export class Teams {
  private readonly memberships: MembershipStore
  private readonly invitations: InvitationStore
  private readonly users: MemberUserSource | undefined
  private readonly access: RoleAssigner | undefined
  private readonly mirrorRoles: boolean | Readonly<Record<string, string | false>>
  private readonly hooks: HookBus | undefined
  private readonly inviteTtl: DurationInput
  private readonly roleRank: Record<string, number>
  private readonly grantableRoles: ReadonlySet<TeamRole>
  private readonly now: () => number

  /** The permission role a team role is mirrored as, or undefined when it is not mirrored. */
  private permissionRole(role: TeamRole): string | undefined {
    if (this.access === undefined || this.mirrorRoles === false) return undefined
    if (this.mirrorRoles === true) return role
    const target = Object.hasOwn(this.mirrorRoles, role) ? this.mirrorRoles[role] : role
    return target === false ? undefined : target
  }

  private async mirror(userId: string, role: TeamRole, tenantId: string): Promise<void> {
    const target = this.permissionRole(role)
    if (target !== undefined) await this.access?.assignRole(userId, target, tenantId)
  }

  private async unmirror(userId: string, role: TeamRole, tenantId: string): Promise<void> {
    const target = this.permissionRole(role)
    if (target !== undefined) await this.access?.removeRole(userId, target, tenantId)
  }

  constructor(options: TeamsOptions = {}) {
    this.memberships = options.memberships ?? new MemoryMembershipStore()
    this.invitations = options.invitations ?? new MemoryInvitationStore()
    this.users = options.users
    this.access = options.access
    this.mirrorRoles = options.mirrorRoles ?? true
    if (typeof this.mirrorRoles === 'object') {
      for (const [teamRole, target] of Object.entries(this.mirrorRoles)) {
        if (target !== false && (typeof target !== 'string' || target.length === 0)) {
          throw new TypeError(`Teams: mirrorRoles.${teamRole} must be a permission role name or false`)
        }
      }
    }
    this.hooks = options.hooks
    this.inviteTtl = options.inviteTtl ?? '7d'
    this.roleRank = options.roleRank ?? { ...DEFAULT_ROLE_RANK }
    this.grantableRoles = new Set(options.grantableRoles ?? [])
    this.now = options.now ?? Date.now
  }

  rankOf(role: TeamRole): number {
    // Own keys only: 'constructor' / '__proto__' must not resolve to a prototype member.
    const rank = Object.hasOwn(this.roleRank, role) ? this.roleRank[role] : undefined
    return typeof rank === 'number' ? rank : 0
  }

  private isRanked(role: TeamRole): boolean {
    return Object.hasOwn(this.roleRank, role) && typeof this.roleRank[role] === 'number'
  }

  /**
   * True for a role this service knows: ranked in `roleRank` or listed in
   * `grantableRoles`. The `meta.teamRole` guard refuses anything else with
   * {@link UnknownTeamRoleError}, so a typo can never rank 0 and admit everyone.
   */
  isKnownRole(role: unknown): role is TeamRole {
    return typeof role === 'string' && role !== '' && (this.isRanked(role) || this.grantableRoles.has(role))
  }

  /**
   * Guards a role grant against privilege escalation. When `actingUserId` is
   * given, the actor must be a member who ranks at least as high as the role
   * being granted (so an admin can never mint or self-promote to owner) and at
   * least as high as the target's current role (so they can't demote someone
   * who outranks them). The granted role must be ranked (or explicitly listed
   * in `grantableRoles`) — an unknown role would otherwise rank 0 and pass.
   * Omit the actor for trusted server-side seeding.
   */
  private async assertCanGrant(
    tenantId: string,
    actingUserId: string,
    grantedRole: TeamRole,
    currentTargetRole?: TeamRole,
  ): Promise<void> {
    const actorRole = await this.roleOf(tenantId, actingUserId)
    if (actorRole === null) throw new NotATeamMemberError()
    if (!this.isRanked(grantedRole) && !this.grantableRoles.has(grantedRole)) {
      throw new TeamRoleNotGrantableError(grantedRole)
    }
    const actorRank = this.rankOf(actorRole)
    if (this.rankOf(grantedRole) > actorRank) throw new InsufficientTeamRoleError(grantedRole)
    if (currentTargetRole !== undefined && this.rankOf(currentTargetRole) > actorRank) {
      throw new InsufficientTeamRoleError(currentTargetRole)
    }
  }

  /** Directly adds/updates a membership — used to seed a team's first owner. */
  async addMember(
    tenantId: string,
    userId: string,
    role: TeamRole,
    opts: { actingUserId?: string } = {},
  ): Promise<Membership> {
    const existing = await this.memberships.find(tenantId, userId)
    // Snapshot before the write — the store may hand out a live record.
    const previous: Membership | null = existing ? { ...existing } : null
    // An upsert over an existing membership is a role change: the actor must
    // also outrank the target's CURRENT role (an admin can't overwrite an owner).
    if (opts.actingUserId !== undefined) await this.assertCanGrant(tenantId, opts.actingUserId, role, previous?.role)
    const demotesOwner = previous !== null && previous.role === OWNER && role !== OWNER
    if (demotesOwner) await this.assertNotLastOwner(tenantId, userId)

    const membership: Membership = { tenantId, userId, role, createdAt: previous?.createdAt ?? this.now() }
    await this.memberships.add(membership)
    if (demotesOwner && !(await this.hasOwner(tenantId))) {
      // Lost a race with a concurrent demotion/removal: restore and refuse.
      await this.memberships.add(previous)
      throw new LastOwnerError()
    }
    if (previous !== null && previous.role !== role) {
      await this.unmirror(userId, previous.role, tenantId)
      await this.revokeInvitesBeyond(tenantId, userId, role)
    }
    await this.mirror(userId, role, tenantId)
    await this.hooks?.emit('team:joined', { membership })
    return membership
  }

  /**
   * Creates (or refreshes) an invitation and emits `team:invited` for the app
   * to email. Returns the public invitation plus the token (for building the
   * link). One pending invite per email per team — a new one supersedes it.
   */
  async invite(input: {
    tenantId: string
    email: string
    role?: TeamRole
    invitedBy?: string
    /** When set, enforce that the inviter can't grant a role above their own. */
    actingUserId?: string
  }): Promise<{ invitation: PublicInvitation; token: string }> {
    const role = input.role ?? 'member'
    if (input.actingUserId !== undefined) await this.assertCanGrant(input.tenantId, input.actingUserId, role)
    // One pending invite per ADDRESS: `Bob@x` and `bob@x` are the same mailbox,
    // so the new invite must supersede every pending one for it — including
    // mixed-case rows written before emails were canonicalised, and any
    // duplicates such rows left behind. Filtered here (not via the store's
    // `findPending`) so the rule holds on every store implementation.
    const email = canonicalInviteEmail(input.email)
    for (const pending of await this.invitations.listPending(input.tenantId)) {
      if (canonicalInviteEmail(pending.email) === email) await this.invitations.revoke(pending.id, this.now())
    }

    const token = randomBytes(24).toString('base64url')
    const invitation: Invitation = {
      id: randomUUID(),
      tenantId: input.tenantId,
      email,
      role,
      // Persist only the hash — a leak of the invitations table can't be replayed
      // to accept an invite (the raw token lives only in the emailed link).
      token: hashInviteToken(token),
      expiresAt: this.now() + parseDuration(this.inviteTtl),
      ...(input.invitedBy !== undefined ? { invitedBy: input.invitedBy } : {}),
    }
    await this.invitations.create(invitation)
    // Emit and return the RAW token (for the link); the stored record holds the hash.
    await this.hooks?.emit('team:invited', { invitation: publicInvite(invitation), token })
    return { invitation: publicInvite(invitation), token }
  }

  /**
   * Consumes an invitation token and enrolls `userId` at the invited role.
   * Idempotent for an already-accepted membership of the same user.
   */
  async accept(token: string, userId: string, acceptingEmail?: string): Promise<Membership> {
    const invitation = await this.invitations.findByToken(hashInviteToken(token))
    if (!invitation || !this.isLive(invitation)) throw new TeamInviteInvalidError()
    // Bind acceptance to the invited address: a leaked or forwarded invite link
    // must not enroll a different account. Same error as an invalid token so a
    // wrong recipient can't tell a real token from a fake one. Pass the caller's
    // *verified* email. Omit only for trusted server-side flows.
    if (acceptingEmail !== undefined && canonicalInviteEmail(acceptingEmail) !== canonicalInviteEmail(invitation.email)) {
      throw new TeamInviteInvalidError()
    }
    const membership = await this.consume(invitation, userId)
    if (membership === null) throw new TeamInviteInvalidError()
    return membership
  }

  /**
   * Accepts the pending invitation of ONE tenant for an account whose address
   * is already proven — the link-free twin of {@link accept}. The link carries
   * a token that proves the invitation was received; a **verified** email equal
   * to the invited address proves the same thing, so a person who signs up and
   * confirms their address (or an already-verified user invited later, who
   * then signs in) becomes a member without hunting for the invitation email.
   *
   * Same guarantees as {@link accept}: only a pending, unrevoked, unexpired
   * invitation; exact canonical address match; compare-and-set on the
   * invitation (concurrent calls enroll once); never demotes an existing
   * membership of equal or higher rank.
   *
   * Returns `[]` unless `emailVerified === true`. Tenant-scoped on purpose: it
   * never sweeps other tenants, so an address is not enrolled into
   * organisations it is not currently signing in to.
   */
  async acceptByEmail(input: {
    tenantId: string
    userId: string
    email: string
    emailVerified?: boolean
  }): Promise<Membership[]> {
    if (input.emailVerified !== true || !input.tenantId || !input.userId) return []
    const email = canonicalInviteEmail(input.email)
    if (email === '') return []
    const invitation = await this.invitations.findPending(input.tenantId, email)
    // Re-check what the store promised: a lax store must not widen the match.
    if (
      !invitation ||
      invitation.tenantId !== input.tenantId ||
      canonicalInviteEmail(invitation.email) !== email ||
      !this.isLive(invitation)
    ) {
      return []
    }
    const membership = await this.consume(invitation, input.userId)
    return membership === null ? [] : [membership]
  }

  /**
   * The live invitation of this tenant for this address (pending, unrevoked,
   * unexpired), or `null`. A read — nothing is consumed. Behind
   * {@link teamsInviteGate}.
   */
  async pendingInviteFor(tenantId: string, email: string): Promise<PublicInvitation | null> {
    const wanted = canonicalInviteEmail(email)
    if (!tenantId || wanted === '') return null
    const invitation = await this.invitations.findPending(tenantId, wanted)
    if (
      !invitation ||
      invitation.tenantId !== tenantId ||
      canonicalInviteEmail(invitation.email) !== wanted ||
      !this.isLive(invitation)
    ) {
      return null
    }
    return publicInvite(invitation)
  }

  /** Pending: not accepted, not revoked, not expired. */
  private isLive(invitation: Invitation): boolean {
    return (
      invitation.acceptedAt === undefined && invitation.revokedAt === undefined && this.now() < invitation.expiresAt
    )
  }

  /**
   * Enrolls `userId` through `invitation` — the one place both acceptance paths
   * share. `null` when the compare-and-set lost (the invitation was accepted
   * or revoked concurrently).
   */
  private async consume(invitation: Invitation, userId: string): Promise<Membership | null> {
    // Compare-and-set: only the caller that flips the invitation from pending to
    // accepted may enroll. A store returning `false` lost a concurrent race.
    // (Legacy stores returning void are treated as success.)
    if ((await this.invitations.markAccepted(invitation.id, this.now())) === false) return null
    // An invitation only ever ADDS access: it must never overwrite an existing
    // membership of equal or higher rank (e.g. an owner clicking a "member"
    // invite would otherwise be demoted — past the last-owner rule).
    const existing = await this.memberships.find(invitation.tenantId, userId)
    if (existing && this.rankOf(existing.role) >= this.rankOf(invitation.role)) return { ...existing }
    return this.addMember(invitation.tenantId, userId, invitation.role)
  }

  async members(tenantId: string): Promise<Membership[]> {
    return this.memberships.list(tenantId)
  }

  /**
   * The tenant's memberships with each member's contact details attached —
   * the primitive behind "notify everyone with this role", and the ONE place
   * the user lookup is batched.
   *
   * Requires a `users` directory (an `@basaltkit/auth` `UserSource` fits). When
   * it implements `findByIds` the whole team resolves in a single bulk lookup;
   * otherwise it falls back to one `findById` per member, so an app gets the
   * fast path automatically the day its driver grows one, with no code change.
   *
   * Tenant safety: the ids come from THIS tenant's membership records and
   * nowhere else — a caller never chooses which accounts are looked up — and a
   * user the directory returns that was not asked for is discarded. A
   * membership whose account does not exist is skipped (see
   * {@link TeamMemberWithUser}); the membership record itself is left alone.
   *
   * Order follows {@link members}.
   */
  async membersWithUsers(tenantId: string): Promise<TeamMemberWithUser[]> {
    const source = this.users
    if (!source) throw new TeamUserSourceMissingError()

    const memberships = await this.memberships.list(tenantId)
    if (memberships.length === 0) return []

    const ids = [...new Set(memberships.map((m) => m.userId))]
    const wanted = new Set(ids)
    const found = new Map<string, MemberUser>()
    if (typeof source.findByIds === 'function') {
      for (const user of await source.findByIds(ids)) {
        if (wanted.has(user.id)) found.set(user.id, toMemberUser(user))
      }
    } else {
      for (const id of ids) {
        const user = await source.findById(id)
        if (user && user.id === id) found.set(id, toMemberUser(user))
      }
    }

    const out: TeamMemberWithUser[] = []
    for (const membership of memberships) {
      const user = found.get(membership.userId)
      if (user) out.push({ ...membership, user })
    }
    return out
  }

  /**
   * Who to notify for a role — a thin filter over {@link membersWithUsers},
   * so it costs no extra lookup.
   *
   * A **ranked** role (one present in `roleRank`) includes everyone at or above
   * it: `roleRecipients(t, 'admin')` also returns the owners, which is what
   * "tell the admins" almost always means. Roles outside `roleRank` have no
   * hierarchy — every unranked role ranks 0, so treating them by rank would
   * notify all of them — and are therefore matched **exactly**; ranked roles
   * can be narrowed the same way with `{ exact: true }`.
   */
  async roleRecipients(
    tenantId: string,
    role: TeamRole,
    opts: { exact?: boolean } = {},
  ): Promise<TeamMemberWithUser[]> {
    const all = await this.membersWithUsers(tenantId)
    if (opts.exact === true || !this.isRanked(role)) return all.filter((m) => m.role === role)
    const minimum = this.rankOf(role)
    // `isRanked` on the member's role too: a custom, unranked role must never
    // be swept into a ranked query by ranking 0.
    return all.filter((m) => this.isRanked(m.role) && this.rankOf(m.role) >= minimum)
  }

  async pendingInvites(tenantId: string): Promise<PublicInvitation[]> {
    const list = await this.invitations.listPending(tenantId)
    return list.filter((i) => this.now() < i.expiresAt).map(publicInvite)
  }

  async invitation(id: string): Promise<PublicInvitation | null> {
    const i = await this.invitations.findById(id)
    return i ? publicInvite(i) : null
  }

  async revokeInvite(id: string): Promise<void> {
    const i = await this.invitations.findById(id)
    if (i && i.acceptedAt === undefined && i.revokedAt === undefined) {
      await this.invitations.revoke(id, this.now())
    }
  }

  async roleOf(tenantId: string, userId: string): Promise<TeamRole | null> {
    return (await this.memberships.find(tenantId, userId))?.role ?? null
  }

  /**
   * True when the user holds `required` or a higher-ranked role in the team.
   *
   * Only a **ranked** `required` role has a hierarchy, and only a ranked member
   * role can climb it. A `required` role outside `roleRank` (a custom role from
   * `grantableRoles`, or a typo such as `'Admin'`) is matched **exactly** — it
   * never ranks 0 and admits every member. An empty or non-string `required`
   * is always `false`.
   */
  async can(tenantId: string, userId: string, required: TeamRole): Promise<boolean> {
    if (typeof required !== 'string' || required === '') return false
    const role = await this.roleOf(tenantId, userId)
    if (role === null) return false
    if (!this.isRanked(required)) return role === required
    return this.isRanked(role) && this.rankOf(role) >= this.rankOf(required)
  }

  async changeRole(
    tenantId: string,
    userId: string,
    role: TeamRole,
    opts: { actingUserId?: string } = {},
  ): Promise<Membership> {
    const current = await this.memberships.find(tenantId, userId)
    if (!current) throw new NotATeamMemberError()
    // Snapshot before setRole — the store may mutate `current` in place.
    const previousRole = current.role
    // Block privilege escalation: an admin can't promote anyone (or themselves)
    // to owner, nor re-role a member who currently outranks them.
    if (opts.actingUserId !== undefined) await this.assertCanGrant(tenantId, opts.actingUserId, role, previousRole)
    const membership: Membership = { ...current, role }
    if (previousRole !== role && previousRole === OWNER) await this.assertNotLastOwner(tenantId, userId)

    await this.memberships.setRole(tenantId, userId, role)
    if (previousRole !== role && previousRole === OWNER && !(await this.hasOwner(tenantId))) {
      // Lost a race with a concurrent demotion/removal: restore and refuse.
      await this.memberships.setRole(tenantId, userId, previousRole)
      throw new LastOwnerError()
    }
    if (previousRole !== role) {
      await this.unmirror(userId, previousRole, tenantId)
      await this.mirror(userId, role, tenantId)
    }
    if (previousRole !== role) await this.revokeInvitesBeyond(tenantId, userId, role)
    await this.hooks?.emit('team:role_changed', { membership })
    return membership
  }

  /**
   * Removes a membership. When `actingUserId` is given (HTTP routes), the actor
   * must be a member and may only remove themselves or someone who does not
   * outrank them — an admin can't remove an owner. Omit the actor for trusted
   * server-side flows.
   */
  async removeMember(tenantId: string, userId: string, opts: { actingUserId?: string } = {}): Promise<void> {
    const current = await this.memberships.find(tenantId, userId)
    if (opts.actingUserId !== undefined) {
      const actorRole = await this.roleOf(tenantId, opts.actingUserId)
      if (actorRole === null) throw new NotATeamMemberError()
      if (current && opts.actingUserId !== userId && this.rankOf(current.role) > this.rankOf(actorRole)) {
        throw new InsufficientTeamRoleError(current.role)
      }
    }
    if (!current) return
    // Snapshot before remove — the store may hand out a live record.
    const snapshot: Membership = { ...current }
    if (snapshot.role === OWNER) await this.assertNotLastOwner(tenantId, userId)

    await this.memberships.remove(tenantId, userId)
    if (snapshot.role === OWNER && !(await this.hasOwner(tenantId))) {
      // Lost a race with a concurrent demotion/removal: restore and refuse.
      await this.memberships.add(snapshot)
      throw new LastOwnerError()
    }
    await this.unmirror(userId, snapshot.role, tenantId)
    await this.revokeInvitesBeyond(tenantId, userId, null)
    await this.hooks?.emit('team:member_removed', { tenantId, userId })
  }

  /**
   * An invitation carries its inviter's authority. When the inviter is removed
   * (`role === null`) or re-roled, revoke their pending invitations for roles
   * they could no longer grant — otherwise a removed admin could pre-invite an
   * alternate address as admin and walk straight back in.
   */
  private async revokeInvitesBeyond(tenantId: string, inviterId: string, role: TeamRole | null): Promise<void> {
    const pending = await this.invitations.listPending(tenantId)
    for (const inv of pending) {
      if (inv.invitedBy !== inviterId) continue
      if (role !== null && this.rankOf(inv.role) <= this.rankOf(role)) continue
      await this.invitations.revoke(inv.id, this.now())
    }
  }

  private async assertNotLastOwner(tenantId: string, exceptUserId: string): Promise<void> {
    const owners = (await this.memberships.list(tenantId)).filter(
      (m) => m.role === OWNER && m.userId !== exceptUserId,
    )
    if (owners.length === 0) throw new LastOwnerError()
  }

  /**
   * Post-write re-check for the owner invariant. The pre-check above is a
   * list-then-act and can race; re-reading after the write means the later of
   * two conflicting writers always observes both and rolls itself back.
   */
  private async hasOwner(tenantId: string): Promise<boolean> {
    return (await this.memberships.list(tenantId)).some((m) => m.role === OWNER)
  }
}

/**
 * The registration predicate of `@basaltkit/auth` (`RegisterPolicy`), shaped
 * structurally so teams never imports auth: `({ email, tenantId? }) => …`.
 */
export type TeamsRegisterPolicy = (input: { email: string; tenantId?: string }) => Promise<boolean>

/**
 * "Registration on a tenant host is invite-only" as a ready-made
 * `RegisterPolicy` for `authPlugin({ registerPolicy })` / `authRoutes({ register })`.
 * Admits every address on the apex (`tenantId` undefined) and, on a tenant,
 * only an address with a live invitation to THAT tenant
 * ({@link Teams.pendingInviteFor}). It only reads — nothing is accepted here;
 * the invitation is consumed later by the invite link or by
 * `acceptOnVerifiedEmail`.
 *
 * Pass a `Teams` instance, or a function returning one when the service is
 * resolved from the container after boot: `teamsInviteGate(() => app.container.get(TEAMS))`.
 */
export function teamsInviteGate(teams: Teams | (() => Teams)): TeamsRegisterPolicy {
  const resolve = typeof teams === 'function' ? teams : () => teams
  return async ({ email, tenantId }) => {
    if (tenantId === undefined) return true
    return (await resolve().pendingInviteFor(tenantId, email)) !== null
  }
}
