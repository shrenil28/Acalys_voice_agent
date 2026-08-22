import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { AssistantFolderService } from "./folder.service.js";
import { CreateFolderSchema, RenameFolderSchema, ReorderFoldersSchema } from "./folder.schemas.js";

@ApiTags("Assistant Folders")
@Controller("dashboard/v1/assistant-folders")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class AssistantFolderController {
  constructor(private readonly folders: AssistantFolderService) {}

  @Get()
  @RequirePermissions("folder:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.folders.list(principal.orgId);
  }

  @Post()
  @RequirePermissions("folder:write")
  create(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(CreateFolderSchema, body);
    return this.folders.create(principal.orgId, input.name, principal, requestId);
  }

  @Put("order")
  @RequirePermissions("folder:write")
  async reorder(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(ReorderFoldersSchema, body);
    await this.folders.reorder(principal.orgId, input.folderIds, principal, requestId);
    return { ok: true };
  }

  @Patch(":id")
  @RequirePermissions("folder:write")
  rename(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(RenameFolderSchema, body);
    return this.folders.rename(principal.orgId, id, input.name, principal, requestId);
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("folder:write")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.folders.delete(principal.orgId, id, principal, requestId);
  }
}
