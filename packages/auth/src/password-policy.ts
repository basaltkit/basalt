import { z } from 'zod'
import { BasaltError } from '@basaltkit/core'

/**
 * How strong a password has to be.
 *
 * The rule was `min(8)`, fixed, with no way to change it — the 2012 minimum, in
 * routes an application either uses as they are or replaces wholesale. One that
 * needed more reached into the route's Zod object and swapped the field,
 * depending on the internal shape of a body it does not own.
 *
 * A whole schema and not just a number, because the interesting rules are not
 * lengths: "at least one symbol", "not the email address", "not in a breach
 * list". An option taking only a number would send those applications straight
 * back to patching.
 */
export interface PasswordPolicy {
  minLength?: number
}

/** Far above any passphrase; bounds the work an unauthenticated body can cause. */
export const MAX_PASSWORD_LENGTH = 1024

const DEFAULT_PASSWORD = z.string().min(8).max(MAX_PASSWORD_LENGTH)

/** The schema a CHOSEN password must pass: the policy, behind the length cap. */
export function passwordSchema(policy: PasswordPolicy | z.ZodType<string> | undefined): z.ZodType<string> {
  if (!policy) return DEFAULT_PASSWORD
  if (typeof (policy as z.ZodType).safeParse === 'function') {
    return z.string().max(MAX_PASSWORD_LENGTH).pipe(policy as unknown as z.ZodType<string, string>) as unknown as z.ZodType<string>
  }
  const { minLength } = policy as PasswordPolicy
  return minLength === undefined ? DEFAULT_PASSWORD : z.string().min(minLength).max(MAX_PASSWORD_LENGTH)
}

/** A password set through `Auth.setPassword` does not pass the password policy. */
export class PasswordPolicyError extends BasaltError {
  readonly status = 400
  constructor(issues: readonly { message: string; path?: readonly PropertyKey[] }[]) {
    super('AUTH_PASSWORD_POLICY', 'The password does not meet the password policy.', {
      details: { issues: issues.map((issue) => issue.message) },
    })
  }
}
