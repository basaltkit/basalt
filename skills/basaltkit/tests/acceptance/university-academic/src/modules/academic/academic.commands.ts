import type { CommandDefinition } from '@basaltkit/cli'
import { AUTH } from '@basaltkit/auth'
import { GATE, GLOBAL_SCOPE } from '@basaltkit/permissions'
import { ACADEMIC_ROLES, isAcademicRole } from './academic.permissions.js'

/**
 * `pnpm basalt academic:assign-role <email> <role> [--revoke]`
 *
 * Seeds/changes who holds an academic role. Goes through the Gate (not the
 * store), so every change emits an audited `permission:role_assigned|removed`
 * hook. Single-tenant app: the scope is GLOBAL_SCOPE.
 */
export const assignRoleCommand: CommandDefinition = {
  name: 'academic:assign-role',
  description: 'Give (or take away) an academic role to a registered user',
  usage: `<email> <${Object.values(ACADEMIC_ROLES).join('|')}> [--revoke]`,
  flags: { '--revoke': 'Remove the role instead of assigning it' },
  async handle({ container, io, args, flags }) {
    const [email, role] = args
    if (!email || !role || !isAcademicRole(role)) {
      io.error(`Usage: basalt academic:assign-role ${assignRoleCommand.usage}`)
      return 1
    }
    const user = await container.get(AUTH).users.findByEmail(email)
    if (!user) {
      io.error(`No registered user with email ${email}. Register first (POST /auth/register).`)
      return 1
    }
    const gate = container.get(GATE)
    if (flags['revoke'] === true) {
      await gate.removeRole(user.id, role, GLOBAL_SCOPE)
      io.log(`Removed ${role} from ${email}.`)
    } else {
      await gate.assignRole(user.id, role, GLOBAL_SCOPE)
      io.log(`Assigned ${role} to ${email}.`)
    }
    return 0
  },
}

export const academicCommands = (): CommandDefinition[] => [assignRoleCommand]
