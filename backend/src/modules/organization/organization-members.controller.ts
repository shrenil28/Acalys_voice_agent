import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { RouteConfig } from "@nestjs/platform-fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ChangeMemberRoleSchema, InvitationTokenSchema, InviteMemberSchema, OrganizationSecuritySchema } from "./organization.schemas.js";
import { OrganizationMembersService } from "./organization-members.service.js";

/** Inviting mails an address that did not ask for it, so it is budgeted per hour. */
const INVITE_RATE_LIMIT_MAX = 30;
const INVITE_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1_000;

@ApiTags("Organization Members")
@Controller("dashboard/v1/organization/members")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class OrganizationMembersController {
  constructor(private readonly members: OrganizationMembersService) {}

  @Get()
  @RequirePermissions("member:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.members.listMembers(principal.orgId);
  }

  @Patch(":userId")
  @RequirePermissions("member:write")
  async changeRole(
    @Param("userId") userId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(ChangeMemberRoleSchema, body);
    await this.members.changeRole(principal, userId, input.role, requestId);
    return { ok: true };
  }

  @Delete(":userId")
  @RequirePermissions("member:write")
  async remove(
    @Param("userId") userId: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const result = await this.members.removeMember(principal, userId, requestId);
    // How many sessions this ended: removing someone who was signed in is not the same as removing someone
    // who never was.
    return { ok: true, endedSessions: result.endedSessions };
  }
}

@ApiTags("Organization Members")
@Controller("dashboard/v1/organization/security")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class OrganizationSecurityController {
  constructor(private readonly members: OrganizationMembersService) {}

  @Get()
  @RequirePermissions("member:read")
  async read(@CurrentPrincipal() principal: Principal) {
    // Reported through the members permission: who must hold a second factor is a fact about membership.
    return { requireMfa: (await this.members.listSecurity(principal.orgId)).requireMfa };
  }

  @Patch()
  @RequirePermissions("member:write")
  async update(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(OrganizationSecuritySchema, body);
    return this.members.setSecurity(principal, input, requestId);
  }
}

@ApiTags("Organization Members")
@Controller("dashboard/v1/organization/invitations")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class OrganizationInvitationsController {
  constructor(private readonly members: OrganizationMembersService) {}

  @Get()
  @RequirePermissions("member:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.members.listInvitations(principal.orgId);
  }

  @Post()
  @HttpCode(202)
  @RequirePermissions("member:write")
  @RouteConfig({ rateLimit: { max: INVITE_RATE_LIMIT_MAX, timeWindow: INVITE_RATE_LIMIT_WINDOW_MS, groupId: "org-invite" } })
  async invite(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(InviteMemberSchema, body);
    return this.members.invite(principal, input, requestId);
  }

  @Post(":invitationId/resend")
  @HttpCode(202)
  @RequirePermissions("member:write")
  @RouteConfig({ rateLimit: { max: INVITE_RATE_LIMIT_MAX, timeWindow: INVITE_RATE_LIMIT_WINDOW_MS, groupId: "org-invite" } })
  async resend(
    @Param("invitationId") invitationId: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.members.resend(principal, invitationId, requestId);
  }

  @Delete(":invitationId")
  @RequirePermissions("member:write")
  async revoke(
    @Param("invitationId") invitationId: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.members.revokeInvitation(principal, invitationId, requestId);
    return { ok: true };
  }
}

/**
 * Answering an invitation, which cannot sit behind the member permissions.
 *
 * The invitee is not a member of the organization yet -- that is the entire point -- so these routes require
 * a session and nothing more. Authorization comes from holding the token AND the address it was sent to.
 */
@ApiTags("Organization Members")
@Controller("dashboard/v1/invitations")
@UseGuards(DashboardOriginGuard, SessionAuthGuard)
export class InvitationResponseController {
  constructor(private readonly members: OrganizationMembersService) {}

  @Post("accept")
  @HttpCode(200)
  async accept(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(InvitationTokenSchema, body);
    const joined = await this.members.accept(principal, input.token, requestId);
    // The caller's session still belongs to whichever organization it was already in: joining does not
    // silently move someone. Switching is an explicit act with its own route.
    return { ok: true, organization: { id: joined.orgId, name: joined.organizationName }, role: joined.role };
  }

  @Post("decline")
  @HttpCode(200)
  async decline(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(InvitationTokenSchema, body);
    await this.members.decline(principal, input.token, requestId);
    return { ok: true };
  }
}
