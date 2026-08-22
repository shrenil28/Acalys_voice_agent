import { z } from "zod";

export const CreateFolderSchema = z.object({
  name: z.string().trim().min(1).max(80),
}).strict();

export const RenameFolderSchema = z.object({
  name: z.string().trim().min(1).max(80),
}).strict();

export const ReorderFoldersSchema = z.object({
  folderIds: z.array(z.string().min(1).max(100)).max(500),
}).strict();

export type CreateFolderInput = z.infer<typeof CreateFolderSchema>;
