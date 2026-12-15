import { BasaltError } from '@basaltkit/core'

/**
 * Prisma errors a client caused, given the status they deserve.
 *
 * Without a mapper a Prisma error has no `status`, so every adapter answers
 * 500 INTERNAL_ERROR: a duplicate email is a "server bug", an update of a
 * record someone else deleted is a "server bug". The adapters already keep the
 * driver's message out of the body; this gives the client the status and a
 * code it can act on, and still nothing of the driver's text.
 */
export class DbConflictError extends BasaltError {
  readonly status = 409
  constructor(
    code: 'DB_UNIQUE_VIOLATION' | 'DB_FOREIGN_KEY_VIOLATION',
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details === undefined ? undefined : { details })
  }
}

/** The record the operation needed does not exist (Prisma `P2025`). */
export class DbRecordNotFoundError extends BasaltError {
  readonly status = 404
  constructor() {
    super('DB_RECORD_NOT_FOUND', 'Record not found.')
  }
}

/** The database cannot be reached right now — retry later. */
export class DbUnreachableError extends BasaltError {
  readonly status = 503
  constructor() {
    super('DB_UNREACHABLE', 'The database is unavailable. Retry shortly.')
  }
}

/** Codes of a Prisma connection failure: can't reach, timed out, closed. */
const UNREACHABLE = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024'])

/**
 * Maps a Prisma client error to a toolkit error with a status, or returns
 * `undefined` for anything else. Duck-typed on `code` (`P2002`…) and the
 * error's class name, so it needs no import of `@prisma/client` and survives
 * a second copy of it.
 *
 * - `P2002` unique constraint → 409 `DB_UNIQUE_VIOLATION`, `details.fields`
 *   naming the columns when Prisma reports them (a form can mark the field);
 * - `P2003` foreign key → 409 `DB_FOREIGN_KEY_VIOLATION`;
 * - `P2025` record not found → 404 `DB_RECORD_NOT_FOUND`;
 * - a connection failure (`P1001`, `P1002`, `P1008`, `P1017`, pool timeout
 *   `P2024`, `PrismaClientInitializationError`) → 503 `DB_UNREACHABLE`.
 *
 * Every other Prisma error stays a 500: a missing table (`P2021`) or a bad
 * query is the server's fault, and saying otherwise would hide it.
 */
export function prismaErrorMapper(error: unknown): BasaltError | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const e = error as { code?: unknown; errorCode?: unknown; name?: unknown; meta?: unknown; constructor?: { name?: unknown } }
  const name = typeof e.name === 'string' ? e.name : typeof e.constructor?.name === 'string' ? e.constructor.name : ''
  if (!name.startsWith('PrismaClient')) return undefined
  const code = typeof e.code === 'string' ? e.code : typeof e.errorCode === 'string' ? e.errorCode : undefined
  if (name === 'PrismaClientInitializationError' || (code !== undefined && UNREACHABLE.has(code))) {
    return new DbUnreachableError()
  }
  switch (code) {
    case 'P2002': {
      const fields = uniqueFields(e.meta)
      return new DbConflictError(
        'DB_UNIQUE_VIOLATION',
        'A record with these values already exists.',
        fields ? { fields } : undefined,
      )
    }
    case 'P2003':
      return new DbConflictError('DB_FOREIGN_KEY_VIOLATION', 'The operation conflicts with a related record.')
    case 'P2025':
      return new DbRecordNotFoundError()
    default:
      return undefined
  }
}

/**
 * The columns of a unique violation, when Prisma names them: `meta.target` is
 * a list of fields on most providers and the index name (a string) on some.
 * Only a list of plain identifiers is passed on — never an index name or SQL.
 */
function uniqueFields(meta: unknown): string[] | undefined {
  const m = meta as { target?: unknown; driverAdapterError?: { cause?: { constraint?: { fields?: unknown } } } } | null | undefined
  // Driver adapters (`@prisma/adapter-pg`, …) leave `target` empty and report
  // the columns under `driverAdapterError.cause.constraint.fields`.
  const target = Array.isArray(m?.target) && m.target.length > 0 ? m.target : m?.driverAdapterError?.cause?.constraint?.fields
  if (!Array.isArray(target) || target.length === 0 || target.length > 16) return undefined
  const fields = target.filter((f): f is string => typeof f === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(f))
  return fields.length === target.length ? fields : undefined
}
