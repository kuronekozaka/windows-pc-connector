import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { EdgeBridge } from "./edgeBridge.js";
import { toolFailure } from "./toolFailure.js";

export function registerBookmarkTools(server: McpServer, bridge: EdgeBridge) {
  // お気に入りはEdgeの正規APIで管理し、画面表示や言語に依存させない。
  server.registerTool("read_bookmarks", {
    description: "Read/search Microsoft Edge favorites and folders. Without query, lists children of parentId (default root 0); use returned folder IDs to browse deeper. query searches title/URL. Results are paginated by offset/nextOffset. Does not change favorites.",
    inputSchema: z.object({ parentId: z.string().default("0"), query: z.string().min(1).optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(500).default(100) }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try {
      const result = await bridge.request<Record<string, unknown>>("read_bookmarks", args);
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) { return toolFailure(error); }
  });
  const id = z.string().min(1).describe("Use an observed favorite/folder ID from read_bookmarks.");
  const url = z.url().refine(value => /^(https?:|edge:)/i.test(value), "Only web or Edge page URLs are supported.");
  server.registerTool("manage_bookmark", {
    description: "Create, rename/edit, move or remove an Edge favorite/folder. This may sync to the user's other devices. Only make requested changes; use observed IDs. Omit url when creating a folder. remove defaults to a single favorite or empty folder; recursive=true deletes a folder and all descendants and requires explicit user authorization for that entire subtree. Re-read favorites afterward to verify.",
    inputSchema: z.discriminatedUnion("action", [
      z.object({ controlToken: z.string(), action: z.literal("create"), parentId: id, title: z.string().min(1), url: url.optional(), index: z.number().int().nonnegative().optional() }).strict(),
      z.object({ controlToken: z.string(), action: z.literal("update"), id, title: z.string().min(1).optional(), url: url.optional() }).strict(),
      z.object({ controlToken: z.string(), action: z.literal("move"), id, parentId: id, index: z.number().int().nonnegative().optional() }).strict(),
      z.object({ controlToken: z.string(), action: z.literal("remove"), id, recursive: z.boolean().default(false) }).strict(),
    ]),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async args => {
    try {
      const result = await bridge.request<Record<string, unknown>>("manage_bookmark", args);
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) { return toolFailure(error); }
  });
}
