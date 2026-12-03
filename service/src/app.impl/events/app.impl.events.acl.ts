import { EventAclEntry, ListEventAcl, ListEventAclRequest, RemoveEventAclUser, RemoveEventAclUserRequest, SetEventAclRole, SetEventAclRoleRequest } from '../../app.api/events/app.api.events.acl'
import { entityNotFound, infrastructureError, invalidInput, permissionDenied, PermissionDeniedError } from '../../app.api/app.api.errors'
import { AppRequestContext, AppResponse } from '../../app.api/app.api.global'
import { MageEventPermission } from '../../entities/authorization/entities.permissions'
import { Acl, EventAccessType, eventAclEntry, EventRole, MageEvent, MageEventRepository } from '../../entities/events/entities.events'
import { UserId, UserRepository } from '../../entities/users/entities.users'
import { EventPermissionServiceImpl } from '../../permissions/permissions.events'
import { userRoleHasPermission, UserWithRole } from '../../permissions/permissions.role-based.base'
import { Logger, NoopLogger } from '../../entities/entities.logging'

export function ListEventAcl(permissionService: EventPermissionServiceImpl, userRepo: UserRepository): ListEventAcl {
  return async function(req: ListEventAclRequest): ReturnType<ListEventAcl> {
    try {
      const event = req.context.mageEvent
      const denied = await ensureEventUpdatePermission(permissionService, event, req.context)
      if (denied) {
        return AppResponse.error(denied)
      }
      return AppResponse.success(await aclEntries(event.acl, userRepo))
    } catch (err) {
      return AppResponse.error(infrastructureError(err instanceof Error ? err : String(err)))
    }
  }
}

export function SetEventAclRole(permissionService: EventPermissionServiceImpl, eventRepo: MageEventRepository, userRepo: UserRepository, log: Logger = NoopLogger): SetEventAclRole {
  return async function(req: SetEventAclRoleRequest): ReturnType<SetEventAclRole> {
    try {
      const principal = req.context.requestingPrincipal() as UserWithRole
      if (!Object.values(EventRole).includes(req.role)) {
        return AppResponse.error(invalidInput('invalid event role', [ req.role, 'role' ]))
      }
      const event = req.context.mageEvent
      const denied = await ensureEventUpdatePermission(permissionService, event, req.context)
      if (denied) {
        return AppResponse.error(denied)
      }
      const previousRole = eventAclEntry(event.acl, req.aclUserId)?.role
      if (req.role === EventRole.OWNER || previousRole === EventRole.OWNER) {
        const ownerDenied = ensureCanManageOwners(event, principal)
        if (ownerDenied) {
          return AppResponse.error(ownerDenied)
        }
      }
      const aclUser = await userRepo.findById(req.aclUserId)
      if (!aclUser) {
        return AppResponse.error(entityNotFound(req.aclUserId, 'User'))
      }
      if (req.role !== EventRole.OWNER && isLastOwner(event.acl, req.aclUserId)) {
        return AppResponse.error(invalidInput('event must have at least one owner', [ req.role, 'role' ]))
      }
      const updated = await eventRepo.setAclRole(event.id, req.aclUserId, req.role)
      if (!updated) {
        return AppResponse.error(entityNotFound(event.id, 'MageEvent', 'event removed before update'))
      }

      log.info('user event role set', {
        event: event.name,
        userId: aclUser.id,
        user: aclUser.username,
        previousRole: previousRole ?? null,
        newRole: req.role,
        setBy: principal.username,
        setTime: new Date().toISOString()
      })
      return AppResponse.success(await aclEntries(updated.acl, userRepo))
    } catch (err) {
      return AppResponse.error(infrastructureError(err instanceof Error ? err : String(err)))
    }
  }
}

export function RemoveEventAclUser(permissionService: EventPermissionServiceImpl, eventRepo: MageEventRepository, userRepo: UserRepository, log: Logger = NoopLogger): RemoveEventAclUser {
  return async function(req: RemoveEventAclUserRequest): ReturnType<RemoveEventAclUser> {
    try {
      const principal = req.context.requestingPrincipal() as UserWithRole
      const event = req.context.mageEvent
      const denied = await ensureEventUpdatePermission(permissionService, event, req.context)
      if (denied) {
        return AppResponse.error(denied)
      }
      const aclEntry = eventAclEntry(event.acl, req.aclUserId)
      if (!aclEntry) {
        return AppResponse.error(entityNotFound(req.aclUserId, 'MageEvent.acl'))
      }
      if (aclEntry.role === EventRole.OWNER) {
        const ownerDenied = ensureCanManageOwners(event, principal)
        if (ownerDenied) {
          return AppResponse.error(ownerDenied)
        }
      }
      if (isLastOwner(event.acl, req.aclUserId)) {
        return AppResponse.error(invalidInput('the event must have at least one owner', [ req.aclUserId, 'user' ]))
      }
      const updated = await eventRepo.removeAclUser(event.id, req.aclUserId)
      if (!updated) {
        return AppResponse.error(entityNotFound(event.id, 'MageEvent', 'event removed before update'))
      }

      log.info('user event role removed', {
        event: event.name,
        userId: req.aclUserId,
        previousRole: aclEntry.role,
        removedBy: principal.username,
        removedTime: new Date().toISOString()
      })
      return AppResponse.success(await aclEntries(updated.acl, userRepo))
    } catch (err) {
      return AppResponse.error(infrastructureError(err instanceof Error ? err : String(err)))
    }
  }
}

function ensureEventUpdatePermission(permissionService: EventPermissionServiceImpl, event: MageEvent, context: AppRequestContext): Promise<PermissionDeniedError | null> {
  const principal = context.requestingPrincipal() as UserWithRole
  return permissionService.authorizeEventAccess(event, principal, MageEventPermission.UPDATE_EVENT, EventAccessType.Update)
}

function ensureCanManageOwners(event: MageEvent, principal: UserWithRole): PermissionDeniedError | null {
  if (userRoleHasPermission(principal, MageEventPermission.UPDATE_EVENT) || eventAclEntry(event.acl, principal.id)?.role === EventRole.OWNER) {
    return null
  }
  return permissionDenied(MageEventPermission.UPDATE_EVENT, principal.username, String(event.id))
}

function isLastOwner(acl: Acl, aclUserId: UserId): boolean {
  if (eventAclEntry(acl, aclUserId)?.role !== EventRole.OWNER) {
    return false
  }
  return Object.values(acl).filter(entry => entry.role === EventRole.OWNER).length === 1
}

async function aclEntries(acl: Acl, userRepo: UserRepository): Promise<EventAclEntry[]> {
  const userIds = Object.keys(acl)
  const users = await userRepo.findAllByIds(userIds)
  const entries: EventAclEntry[] = []
  for (const userId of userIds) {
    const user = users[userId]
    if (user) {
      const { id, username, displayName, email } = user
      entries.push({ user: { id, username, displayName, email }, role: acl[userId].role, permissions: acl[userId].permissions })
    }
  }
  return entries.sort((a, b) => a.user.displayName.localeCompare(b.user.displayName))
}
