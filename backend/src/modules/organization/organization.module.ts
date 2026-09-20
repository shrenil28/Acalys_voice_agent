import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { EmailModule } from "../email/email.module.js";
import {
  InvitationResponseController,
  OrganizationInvitationsController,
  OrganizationMembersController,
  OrganizationSecurityController,
} from "./organization-members.controller.js";
import { OrganizationMembersService } from "./organization-members.service.js";

/**
 * Production readiness R3, slice 4. Invitations are queued through slice 1's outbox, in the same transaction
 * as the invitation row, so an invitation that rolls back mails nobody.
 */
@Module({
  imports: [AuthModule, EmailModule],
  controllers: [OrganizationMembersController, OrganizationInvitationsController, OrganizationSecurityController, InvitationResponseController],
  providers: [OrganizationMembersService],
  exports: [OrganizationMembersService],
})
export class OrganizationModule {}
