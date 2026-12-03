import { expect } from 'chai'
import { Substitute as Sub, Arg, SubstituteOf } from '@fluffy-spoon/substitute'
import { Acl, EventAccessType, EventRole, EventRolePermissions, MageEvent, MageEventRepository } from '../../../lib/entities/events/entities.events'
import { User, UserRepository } from '../../../lib/entities/users/entities.users'
import * as api from '../../../lib/app.api/events/app.api.events.acl'
import { EventRequest } from '../../../lib/app.api/events/app.api.events'
import { ListEventAcl, RemoveEventAclUser, SetEventAclRole } from '../../../lib/app.impl/events/app.impl.events.acl'
import { ErrEntityNotFound, ErrInfrastructure, ErrInvalidInput, ErrPermissionDenied, permissionDenied } from '../../../lib/app.api/app.api.errors'
import { EventPermissionServiceImpl } from '../../../lib/permissions/permissions.events'
import { UserWithRole } from '../../../lib/permissions/permissions.role-based.base'
import { Logger } from '../../../lib/entities/entities.logging'

function principalFor(user: User, rolePermissions: string[] = []): UserWithRole {
  return { ...user, roleId: { permissions: rolePermissions } } as unknown as UserWithRole
}

function aclOf(roles: Record<string, EventRole>): Acl {
  return Object.entries(roles).reduce((acl, [ userId, role ]) => {
    acl[userId] = { role, permissions: [ ...EventRolePermissions[role] ] }
    return acl
  }, {} as Acl)
}

function eventWith(roles: Record<string, EventRole>): MageEvent {
  return new MageEvent({
    id: 123,
    name: 'Access Test',
    teamIds: [],
    layerIds: [],
    style: {},
    forms: [],
    feedIds: [],
    acl: aclOf(roles)
  })
}

function userWith(id: string, displayName: string): User {
  return { id, username: displayName.toLowerCase(), displayName, email: `${id}@test.mage` } as User
}

describe('event acl use case interactions', function() {

  const owner = userWith('owner1', 'Owner User')
  const manager = userWith('manager1', 'Manager User')
  const guest = userWith('guest1', 'Guest User')
  const byOwner = principalFor(owner)
  const byManager = principalFor(manager)
  const byAdmin = principalFor(guest, [ 'UPDATE_EVENT' ])

  let eventRepo: SubstituteOf<MageEventRepository>
  let userRepo: SubstituteOf<UserRepository>
  let permissionService: SubstituteOf<EventPermissionServiceImpl>
  let event: MageEvent

  const requestBy = <P extends object>(principal: UserWithRole, params: P): EventRequest<UserWithRole> & P => {
    return {
      context: {
        requestToken: Symbol(),
        requestingPrincipal: () => principal,
        locale() { return null },
        mageEvent: event
      },
      ...params
    }
  }

  // Configure each of these once per test; substitutes cannot re-configure a call
  const allowUpdate = () => permissionService.authorizeEventAccess(Arg.all()).resolves(null)
  const denyUpdate = () => permissionService.authorizeEventAccess(Arg.all())
    .resolves(permissionDenied('UPDATE_EVENT', 'someone', String(event.id)))
  const usersFound = (users: Record<string, User | null>) => userRepo.findAllByIds(Arg.all()).resolves(users)

  beforeEach(function() {
    eventRepo = Sub.for<MageEventRepository>()
    userRepo = Sub.for<UserRepository>()
    permissionService = Sub.for<EventPermissionServiceImpl>()
    event = eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER })
  })

  describe('listing the acl', function() {

    let listEventAcl: api.ListEventAcl

    beforeEach(function() {
      listEventAcl = ListEventAcl(permissionService, userRepo)
    })

    it('returns the acl entries with user details sorted by display name', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager })

      const res = await listEventAcl(requestBy(byOwner, {}))

      expect(res.error).to.be.null
      expect(res.success).to.deep.equal([
        {
          user: { id: manager.id, username: manager.username, displayName: manager.displayName, email: manager.email },
          role: EventRole.MANAGER,
          permissions: [ EventAccessType.Read, EventAccessType.Update ]
        },
        {
          user: { id: owner.id, username: owner.username, displayName: owner.displayName, email: owner.email },
          role: EventRole.OWNER,
          permissions: [ EventAccessType.Read, EventAccessType.Update, EventAccessType.Delete ]
        }
      ])
    })

    it('omits entries for users that no longer exist', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: null })

      const res = await listEventAcl(requestBy(byOwner, {}))

      expect(res.success?.map(x => x.user.id)).to.deep.equal([ owner.id ])
    })

    it('checks permission to update the event', async function() {

      denyUpdate()

      const res = await listEventAcl(requestBy(byOwner, {}))

      expect(res.success).to.be.null
      expect(res.error?.code).to.equal(ErrPermissionDenied)
    })

    it('returns an infrastructure error if the user lookup fails', async function() {

      allowUpdate()
      userRepo.findAllByIds(Arg.all()).rejects(new Error('database unavailable'))

      const res = await listEventAcl(requestBy(byOwner, {}))

      expect(res.error?.code).to.equal(ErrInfrastructure)
    })
  })

  describe('setting a user role', function() {

    let setEventAclRole: api.SetEventAclRole

    beforeEach(function() {
      setEventAclRole = SetEventAclRole(permissionService, eventRepo, userRepo)
      userRepo.findById(guest.id).resolves(guest)
      userRepo.findById(owner.id).resolves(owner)
      userRepo.findById('nobody').resolves(null)
      userRepo.findById('broken').rejects(new Error('database unavailable'))
    })

    it('adds a user to the acl and returns the updated entries', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager, [guest.id]: guest })
      eventRepo.setAclRole(event.id, guest.id, EventRole.GUEST)
        .resolves(eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER, [guest.id]: EventRole.GUEST }))

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: guest.id, role: EventRole.GUEST }))

      expect(res.error).to.be.null
      expect(res.success?.map(x => [ x.user.id, x.role ])).to.deep.equal([
        [ guest.id, EventRole.GUEST ],
        [ manager.id, EventRole.MANAGER ],
        [ owner.id, EventRole.OWNER ]
      ])
      eventRepo.received(1).setAclRole(event.id, guest.id, EventRole.GUEST)
    })

    it('logs a user added to the acl', async function() {

      const log = Sub.for<Logger>()
      setEventAclRole = SetEventAclRole(permissionService, eventRepo, userRepo, log)
      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager, [guest.id]: guest })
      eventRepo.setAclRole(event.id, guest.id, EventRole.MANAGER)
        .resolves(eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER, [guest.id]: EventRole.MANAGER }))

      await setEventAclRole(requestBy(byOwner, { aclUserId: guest.id, role: EventRole.MANAGER }))

      log.received(1).info('user event role set', Arg.is((meta: any) =>
        meta.userId === guest.id && meta.user === guest.username && meta.event === event.name &&
        meta.previousRole === null && meta.newRole === EventRole.MANAGER && meta.setBy === owner.username))
    })

    it('logs the previous role when setting an existing role', async function() {

      const log = Sub.for<Logger>()
      setEventAclRole = SetEventAclRole(permissionService, eventRepo, userRepo, log)
      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager })
      userRepo.findById(manager.id).resolves(manager)
      eventRepo.setAclRole(event.id, manager.id, EventRole.MANAGER)
        .resolves(eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER }))

      await setEventAclRole(requestBy(byOwner, { aclUserId: manager.id, role: EventRole.MANAGER }))

      log.received(1).info('user event role set', Arg.is((meta: any) =>
        meta.userId === manager.id && meta.previousRole === EventRole.MANAGER && meta.newRole === EventRole.MANAGER))
    })

    it('rejects an invalid role', async function() {

      allowUpdate()

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: guest.id, role: 'NOTHING' }) as any)

      expect(res.error?.code).to.equal(ErrInvalidInput)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('fails if the user does not exist', async function() {

      allowUpdate()

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: 'nobody', role: EventRole.GUEST }))

      expect(res.error?.code).to.equal(ErrEntityNotFound)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('returns an infrastructure error if the user lookup fails', async function() {

      allowUpdate()

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: 'broken', role: EventRole.GUEST }))

      expect(res.error?.code).to.equal(ErrInfrastructure)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('does not demote the last owner', async function() {

      allowUpdate()

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: owner.id, role: EventRole.MANAGER }))

      expect(res.error?.code).to.equal(ErrInvalidInput)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('demotes an owner when another owner remains', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager })
      event.acl[manager.id] = { role: EventRole.OWNER, permissions: [ ...EventRolePermissions.OWNER ] }
      eventRepo.setAclRole(event.id, owner.id, EventRole.MANAGER)
        .resolves(eventWith({ [owner.id]: EventRole.MANAGER, [manager.id]: EventRole.OWNER }))

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: owner.id, role: EventRole.MANAGER }))

      expect(res.error).to.be.null
      eventRepo.received(1).setAclRole(event.id, owner.id, EventRole.MANAGER)
    })

    it('checks permission to update the event', async function() {

      denyUpdate()

      const res = await setEventAclRole(requestBy(byOwner, { aclUserId: guest.id, role: EventRole.GUEST }))

      expect(res.error?.code).to.equal(ErrPermissionDenied)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('lets a manager set the role of a guest or manager', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager, [guest.id]: guest })
      eventRepo.setAclRole(event.id, guest.id, EventRole.MANAGER)
        .resolves(eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER, [guest.id]: EventRole.MANAGER }))

      const res = await setEventAclRole(requestBy(byManager, { aclUserId: guest.id, role: EventRole.MANAGER }))

      expect(res.error).to.be.null
      eventRepo.received(1).setAclRole(event.id, guest.id, EventRole.MANAGER)
    })

    it('does not let a manager grant the owner role', async function() {

      allowUpdate()

      const res = await setEventAclRole(requestBy(byManager, { aclUserId: manager.id, role: EventRole.OWNER }))

      expect(res.error?.code).to.equal(ErrPermissionDenied)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('does not let a manager change the role of an owner', async function() {

      allowUpdate()
      event.acl[guest.id] = { role: EventRole.OWNER, permissions: [ ...EventRolePermissions.OWNER ] }

      const res = await setEventAclRole(requestBy(byManager, { aclUserId: owner.id, role: EventRole.GUEST }))

      expect(res.error?.code).to.equal(ErrPermissionDenied)
      eventRepo.didNotReceive().setAclRole(Arg.all())
    })

    it('lets a user with the update event role permission grant the owner role', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner, [manager.id]: manager, [guest.id]: guest })
      eventRepo.setAclRole(event.id, guest.id, EventRole.OWNER)
        .resolves(eventWith({ [owner.id]: EventRole.OWNER, [manager.id]: EventRole.MANAGER, [guest.id]: EventRole.OWNER }))

      const res = await setEventAclRole(requestBy(byAdmin, { aclUserId: guest.id, role: EventRole.OWNER }))

      expect(res.error).to.be.null
      eventRepo.received(1).setAclRole(event.id, guest.id, EventRole.OWNER)
    })
  })

  describe('removing a user', function() {

    let removeEventAclUser: api.RemoveEventAclUser

    beforeEach(function() {
      removeEventAclUser = RemoveEventAclUser(permissionService, eventRepo, userRepo)
    })

    it('removes the user and returns the updated entries', async function() {

      allowUpdate()
      usersFound({ [owner.id]: owner })
      eventRepo.removeAclUser(event.id, manager.id).resolves(eventWith({ [owner.id]: EventRole.OWNER }))

      const res = await removeEventAclUser(requestBy(byOwner, { aclUserId: manager.id }))

      expect(res.error).to.be.null
      expect(res.success?.map(x => x.user.id)).to.deep.equal([ owner.id ])
      eventRepo.received(1).removeAclUser(event.id, manager.id)
    })

    it('logs the removal', async function() {

      const log = Sub.for<Logger>()
      removeEventAclUser = RemoveEventAclUser(permissionService, eventRepo, userRepo, log)
      allowUpdate()
      usersFound({ [owner.id]: owner })
      eventRepo.removeAclUser(event.id, manager.id).resolves(eventWith({ [owner.id]: EventRole.OWNER }))

      await removeEventAclUser(requestBy(byOwner, { aclUserId: manager.id }))

      log.received(1).info('user event role removed', Arg.is((meta: any) =>
        meta.userId === manager.id && meta.event === event.name && meta.previousRole === EventRole.MANAGER && meta.removedBy === owner.username))
    })

    it('fails if the user is not in the acl', async function() {

      allowUpdate()

      const res = await removeEventAclUser(requestBy(byOwner, { aclUserId: guest.id }))

      expect(res.error?.code).to.equal(ErrEntityNotFound)
      eventRepo.didNotReceive().removeAclUser(Arg.all())
    })

    it('fails if the user id is an inherited object key', async function() {

      allowUpdate()

      const res = await removeEventAclUser(requestBy(byOwner, { aclUserId: 'constructor' }))

      expect(res.error?.code).to.equal(ErrEntityNotFound)
      eventRepo.didNotReceive().removeAclUser(Arg.all())
    })

    it('does not remove the last owner', async function() {

      allowUpdate()

      const res = await removeEventAclUser(requestBy(byOwner, { aclUserId: owner.id }))

      expect(res.error?.code).to.equal(ErrInvalidInput)
      eventRepo.didNotReceive().removeAclUser(Arg.all())
    })

    it('checks permission to update the event', async function() {

      denyUpdate()

      const res = await removeEventAclUser(requestBy(byOwner, { aclUserId: manager.id }))

      expect(res.error?.code).to.equal(ErrPermissionDenied)
      eventRepo.didNotReceive().removeAclUser(Arg.all())
    })

    it('does not let a manager remove an owner', async function() {

      allowUpdate()
      event.acl[guest.id] = { role: EventRole.OWNER, permissions: [ ...EventRolePermissions.OWNER ] }

      const res = await removeEventAclUser(requestBy(byManager, { aclUserId: owner.id }))

      expect(res.error?.code).to.equal(ErrPermissionDenied)
      eventRepo.didNotReceive().removeAclUser(Arg.all())
    })
  })
})
