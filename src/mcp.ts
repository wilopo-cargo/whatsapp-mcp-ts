import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import fs from "node:fs";
import { jidNormalizedUser } from "@whiskeysockets/baileys";

import {
  type Message as DbMessage,
  type Chat as DbChat,
  getMessages,
  getChats,
  getChat,
  getMessagesAround,
  searchDbForContacts,
  searchMessages,
  getMessagesInRange,
  getMessageMedia,
} from "./database.ts";

import {
  sendWhatsAppMessage,
  sendWhatsAppImages,
  downloadMedia,
  getGroupMembers,
} from "./whatsapp.ts";
import { parsePublicImageUrl } from "./public-image.ts";
import { type P } from "pino";

function formatDbMessageForJson(msg: DbMessage) {
  return {
    id: msg.id,
    chat_jid: msg.chat_jid,
    chat_name: msg.chat_name ?? "Unknown Chat",
    sender_jid: msg.sender ?? null,
    sender_display: msg.is_from_me
      ? "Me"
      : msg.sender_name ?? msg.sender?.split("@")[0] ?? "Unknown",
    content: msg.content,
    timestamp: msg.timestamp.toISOString(),
    is_from_me: msg.is_from_me,
  };
}

function formatDbChatForJson(chat: DbChat) {
  return {
    jid: chat.jid,
    name: chat.name ?? chat.jid.split("@")[0] ?? "Unknown Chat",
    is_group: chat.jid.endsWith("@g.us"),
    last_message_time: chat.last_message_time?.toISOString() ?? null,
    last_message_preview: chat.last_message ?? null,
    last_sender_jid: chat.last_sender ?? null,
    last_sender_display: chat.last_sender
      ? chat.last_sender.split("@")[0]
      : chat.last_is_from_me
        ? "Me"
        : null,
    last_is_from_me: chat.last_is_from_me ?? null,
  };
}

function createServer(mcpLogger: P.Logger, waLogger: P.Logger): McpServer {
  const server = new McpServer(
    { name: "whatsapp-baileys-ts", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.tool(
    "search_contacts",
    {
      query: z
        .string()
        .min(1)
        .describe("Search term for contact name or phone number part of JID"),
    },
    async ({ query }) => {
      mcpLogger.info(
        `[MCP Tool] Executing search_contacts with query: "${query}"`,
      );
      try {
        const contacts = searchDbForContacts(query, 20);
        const formattedContacts = contacts.map((c) => ({
          jid: c.jid,
          name: c.name ?? c.jid.split("@")[0],
        }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedContacts, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] search_contacts failed: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error searching contacts: ${error.message}`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    "list_messages",
    {
      chat_jid: z
        .string()
        .describe(
          "The JID of the chat (e.g., '123456@s.whatsapp.net' or 'group@g.us')",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .default(20)
        .describe("Max messages per page (default 20)"),
      page: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(0)
        .describe("Page number (0-indexed, default 0)"),
    },
    async ({ chat_jid, limit, page }) => {
      mcpLogger.info(
        `[MCP Tool] Executing list_messages for chat ${chat_jid}, limit=${limit}, page=${page}`,
      );
      try {
        const messages = getMessages(chat_jid, limit, page);
        if (!messages.length && page === 0) {
          return {
            content: [
              { type: "text", text: `No messages found for chat ${chat_jid}.` },
            ],
          };
        } else if (!messages.length) {
          return {
            content: [
              {
                type: "text",
                text: `No more messages found on page ${page} for chat ${chat_jid}.`,
              },
            ],
          };
        }
        const formattedMessages = messages.map(formatDbMessageForJson);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedMessages, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] list_messages failed for ${chat_jid}: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error listing messages for ${chat_jid}: ${error.message}`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    "list_chats",
    {
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .default(20)
        .describe("Max chats per page (default 20)"),
      page: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(0)
        .describe("Page number (0-indexed, default 0)"),
      sort_by: z
        .enum(["last_active", "name"])
        .optional()
        .default("last_active")
        .describe("Sort order: 'last_active' (default) or 'name'"),
      query: z
        .string()
        .optional()
        .describe("Optional filter by chat name or JID"),
      include_last_message: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include last message details (default true)"),
    },
    async ({ limit, page, sort_by, query, include_last_message }) => {
      mcpLogger.info(
        `[MCP Tool] Executing list_chats: limit=${limit}, page=${page}, sort=${sort_by}, query=${query}, lastMsg=${include_last_message}`,
      );
      try {
        const chats = getChats(
          limit,
          page,
          sort_by,
          query ?? null,
          include_last_message,
        );
        if (!chats.length && page === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No chats found${query ? ` matching "${query}"` : ""}.`,
              },
            ],
          };
        } else if (!chats.length) {
          return {
            content: [
              {
                type: "text",
                text: `No more chats found on page ${page}${
                  query ? ` matching "${query}"` : ""
                }.`,
              },
            ],
          };
        }
        const formattedChats = chats.map(formatDbChatForJson);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedChats, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(`[MCP Tool Error] list_chats failed: ${error.message}`);
        return {
          isError: true,
          content: [
            { type: "text", text: `Error listing chats: ${error.message}` },
          ],
        };
      }
    },
  );

  server.tool(
    "get_chat",
    {
      chat_jid: z.string().describe("The JID of the chat to retrieve"),
      include_last_message: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include last message details (default true)"),
    },
    async ({ chat_jid, include_last_message }) => {
      mcpLogger.info(
        `[MCP Tool] Executing get_chat for ${chat_jid}, lastMsg=${include_last_message}`,
      );
      try {
        const chat = getChat(chat_jid, include_last_message);
        if (!chat) {
          return {
            isError: true,
            content: [
              { type: "text", text: `Chat with JID ${chat_jid} not found.` },
            ],
          };
        }
        const formattedChat = formatDbChatForJson(chat);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedChat, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] get_chat failed for ${chat_jid}: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error retrieving chat ${chat_jid}: ${error.message}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "list_group_members",
    {
      description: "Fetch the current WhatsApp group roster, including quiet members. Names and phone JIDs are returned only when known to the linked account.",
      inputSchema: {
        chat_jid: z.string()
          .regex(/^\d+(?:-\d+)?@g\.us$/, "Use a group JID from list_chats")
          .describe("WhatsApp group JID from list_chats"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ chat_jid }) => {
      try {
        const roster = await getGroupMembers(chat_jid);
        return { content: [{ type: "text", text: JSON.stringify(roster, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        mcpLogger.error({ err: error, chat_jid }, "Could not list WhatsApp group members");
        return {
          isError: true,
          content: [{ type: "text", text: `Could not list WhatsApp group members: ${message}` }],
        };
      }
    },
  );

  server.registerTool(
    "list_messages_in_range",
    {
      description:
        "Fetch every synced message sent in a time range across all chats in one call, grouped by chat. " +
        "Use this for audits or daily reviews instead of calling list_messages per chat. " +
        "`chats_in_range` lists every chat with messages in the range (the full coverage list); " +
        "keep calling with `next_page` until `has_more` is false to read them all.",
      inputSchema: {
        since: z.string().datetime({ offset: true })
          .describe("Inclusive start, ISO 8601 with offset, e.g. 2026-12-07T00:00:00+07:00 for WIB midnight"),
        until: z.string().datetime({ offset: true })
          .describe("Exclusive end, ISO 8601 with offset, e.g. 2026-12-08T00:00:00+07:00"),
        groups_only: z.boolean().optional().default(true)
          .describe("Only group chats (default true); false includes one-to-one chats"),
        chat_jids: z.array(z.string()).optional()
          .describe("Optional: restrict to these chat JIDs"),
        limit: z.number().int().positive().max(1000).optional().default(300)
          .describe("Max messages per page (default 300, max 1000)"),
        page: z.number().int().nonnegative().optional().default(0)
          .describe("Page number (0-indexed, default 0)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ since, until, groups_only, chat_jids, limit, page }) => {
      const start = new Date(since);
      const end = new Date(until);
      if (start >= end) {
        return { isError: true, content: [{ type: "text", text: "`since` must be earlier than `until`." }] };
      }
      try {
        const { chats, messages } = getMessagesInRange(start, end, {
          chatJids: chat_jids,
          groupsOnly: groups_only,
          limit,
          page,
        });
        const total = chats.reduce((sum, c) => sum + c.count, 0);
        const byChat = new Map<string, { chat_jid: string; chat_name: string; messages: object[] }>();
        for (const msg of messages) {
          const m = formatDbMessageForJson(msg);
          let group = byChat.get(m.chat_jid);
          if (!group) byChat.set(m.chat_jid, (group = { chat_jid: m.chat_jid, chat_name: m.chat_name, messages: [] }));
          group.messages.push({ id: m.id, time: m.timestamp, sender: m.sender_display, sender_jid: m.sender_jid, text: m.content });
        }
        const hasMore = (page + 1) * limit < total;
        const result = {
          since: start.toISOString(),
          until: end.toISOString(),
          total_chats: chats.length,
          total_messages: total,
          page,
          has_more: hasMore,
          next_page: hasMore ? page + 1 : null,
          chats_in_range: chats.map((c) => ({ jid: c.jid, name: c.name ?? c.jid.split("@")[0], messages: c.count })),
          messages_by_chat: [...byChat.values()],
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        mcpLogger.error({ err: error, since, until }, "Could not list WhatsApp messages in range");
        return { isError: true, content: [{ type: "text", text: `Could not list messages in range: ${message}` }] };
      }
    },
  );

  server.tool(
    "get_message_context",
    {
      message_id: z
        .string()
        .describe("The ID of the target message to get context around"),
      before: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(5)
        .describe("Number of messages before (default 5)"),
      after: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(5)
        .describe("Number of messages after (default 5)"),
    },
    async ({ message_id, before, after }) => {
      mcpLogger.info(
        `[MCP Tool] Executing get_message_context for msg ${message_id}, before=${before}, after=${after}`,
      );
      try {
        const context = getMessagesAround(message_id, before, after);
        if (!context.target) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Message with ID ${message_id} not found.`,
              },
            ],
          };
        }
        const formattedContext = {
          target: formatDbMessageForJson(context.target),
          before: context.before.map(formatDbMessageForJson),
          after: context.after.map(formatDbMessageForJson),
        };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedContext, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] get_message_context failed for ${message_id}: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error retrieving context for message ${message_id}: ${error.message}`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    "send_message",
    {
      recipient: z
        .string()
        .describe(
          "Recipient JID (user or group, e.g., '12345@s.whatsapp.net' or 'group123@g.us')",
        ),
      message: z.string().min(1).describe("The text message to send"),
    },
    async ({ recipient, message }) => {
      mcpLogger.info(`[MCP Tool] Executing send_message to ${recipient}`);

      let normalizedRecipient: string;
      try {
        normalizedRecipient = jidNormalizedUser(recipient);
        if (!normalizedRecipient.includes("@")) {
          throw new Error('JID must contain "@" symbol');
        }
      } catch (normError: any) {
        mcpLogger.error(
          `[MCP Tool Error] Invalid recipient JID format: ${recipient}. Error: ${normError.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid recipient format: "${recipient}". Please provide a valid JID (e.g., number@s.whatsapp.net or group@g.us).`,
            },
          ],
        };
      }

      try {
        const result = await sendWhatsAppMessage(
          waLogger,
          normalizedRecipient,
          message,
        );

        if (result && result.key && result.key.id) {
          return {
            content: [
              {
                type: "text",
                text: `Message sent successfully to ${normalizedRecipient} (ID: ${result.key.id}).`,
              },
            ],
          };
        } else {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to send message to ${normalizedRecipient}. See server logs for details.`,
              },
            ],
          };
        }
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] send_message failed for ${recipient}: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            { type: "text", text: `Error sending message: ${error.message}` },
          ],
        };
      }
    },
  );

  const imageUrl = z.string().refine((url) => parsePublicImageUrl(url) !== null, {
    message: "Use a public Google Cloud Storage HTTPS URL or a Google Drive file share link.",
  });

  server.tool(
    "send_images",
    {
      recipient: z
        .string()
        .describe(
          "Recipient JID (user or group, e.g., '12345@s.whatsapp.net' or 'group123@g.us')",
        ),
      images: z
        .array(
          z.object({
            url: imageUrl.describe(
              "Public GCS image URL or a Google Drive image shared as Anyone with the link",
            ),
            caption: z.string().optional().describe("Caption shown under this image"),
          }),
        )
        .min(1)
        .max(30)
        .describe("Images in send order; each one becomes its own WhatsApp message"),
    },
    async ({ recipient, images }) => {
      mcpLogger.info(
        `[MCP Tool] Executing send_images to ${recipient} (${images.length} images)`,
      );
      if (!recipient.includes("@")) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid recipient format: "${recipient}". Use number@s.whatsapp.net or group@g.us.`,
            },
          ],
        };
      }
      try {
        const ids = await sendWhatsAppImages(waLogger, recipient, images);
        return {
          content: [
            {
              type: "text",
              text: `Sent ${ids.length} images to ${jidNormalizedUser(recipient)} (IDs: ${ids.join(", ")}).`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        mcpLogger.error(
          `[MCP Tool Error] send_images failed for ${recipient}: ${message}`,
        );
        return {
          isError: true,
          content: [{ type: "text", text: `Error sending images: ${message}` }],
        };
      }
    },
  );

  server.tool(
    "download_media",
    {
      message_id: z
        .string()
        .describe(
          "ID of an [Image], [Video], [Audio] or [Document] message, from list_messages or search_messages",
        ),
    },
    async ({ message_id }) => {
      mcpLogger.info(`[MCP Tool] Executing download_media for ${message_id}`);
      const media = getMessageMedia(message_id);
      if (!media) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No downloadable media for message ${message_id}.` },
          ],
        };
      }
      try {
        const file = await downloadMedia(waLogger, message_id, media);
        // 5 MB is the largest image most model APIs accept inline.
        const inline =
          file.mimetype.startsWith("image/") && fs.statSync(file.path).size <= 5_000_000;
        return {
          content: [
            { type: "text", text: `Saved ${file.mimetype} to ${file.path}` },
            ...(inline
              ? [
                  {
                    type: "image" as const,
                    data: fs.readFileSync(file.path).toString("base64"),
                    mimeType: file.mimetype,
                  },
                ]
              : []),
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] download_media failed for ${message_id}: ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error downloading media: ${error.message}. Old media needs the phone online to re-upload it.`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    "search_messages",
    {
      query: z
        .string()
        .min(1)
        .describe("The text content to search for within messages"),
      chat_jid: z
        .string()
        .optional()
        .describe(
          "Optional: The JID of a specific chat to search within (e.g., '123...net' or 'group@g.us'). If omitted, searches all chats.",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .default(10)
        .describe("Max messages per page (default 10)"),
      page: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .default(0)
        .describe("Page number (0-indexed, default 0)"),
    },
    async ({ chat_jid, query, limit, page }) => {
      const searchScope = chat_jid ? `in chat ${chat_jid}` : "across all chats";
      mcpLogger.info(
        `[MCP Tool] Executing search_messages ${searchScope}, query="${query}", limit=${limit}, page=${page}`,
      );
      try {
        const messages = searchMessages(query, chat_jid, limit, page);

        if (!messages.length && page === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No messages found containing "${query}" in chat ${chat_jid}.`,
              },
            ],
          };
        } else if (!messages.length) {
          return {
            content: [
              {
                type: "text",
                text: `No more messages found containing "${query}" on page ${page} for chat ${chat_jid}.`,
              },
            ],
          };
        }

        const formattedMessages = messages.map(formatDbMessageForJson);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formattedMessages, null, 2),
            },
          ],
        };
      } catch (error: any) {
        mcpLogger.error(
          `[MCP Tool Error] search_messages_in_chat failed for ${chat_jid} / "${query}": ${error.message}`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error searching messages in chat ${chat_jid}: ${error.message}`,
            },
          ],
        };
      }
    },
  );

  server.resource("db_schema", "schema://whatsapp/main", async (uri) => {
    mcpLogger.info(`[MCP Resource] Request for ${uri.href}`);
    const schemaText = `
TABLE chats (jid TEXT PK, name TEXT, last_message_time TIMESTAMP)
TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, sender_name TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN, media BLOB, PK(id, chat_jid), FK(chat_jid) REFERENCES chats(jid))
TABLE saved_contacts (jid TEXT PK, name TEXT NOT NULL)
TABLE contact_phone_jids (account_jid TEXT NOT NULL, lid TEXT NOT NULL, phone_jid TEXT NOT NULL, PK(account_jid, lid))
            `.trim();
    return {
      contents: [
        {
          uri: uri.href,
          text: schemaText,
        },
      ],
    };
  });

  return server;
}

export async function startMcpServer(
  mcpLogger: P.Logger,
  waLogger: P.Logger,
): Promise<void> {
  await createServer(mcpLogger, waLogger).connect(new StdioServerTransport());
  mcpLogger.info("MCP server listening on stdio.");
}

// Stateless Streamable HTTP at /mcp, for Open WebUI and other remote clients.
export function startHttpMcpServer(
  port: number,
  token: string,
  mcpLogger: P.Logger,
  waLogger: P.Logger,
): void {
  // The server can read and send WhatsApp messages: every request needs the token.
  const expected = Buffer.from(`Bearer ${token}`);
  createHttpServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(401).end();
      return;
    }
    if (req.url?.split("?")[0] !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const server = createServer(mcpLogger, waLogger);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      mcpLogger.error({ err: error }, "[MCP HTTP] Request failed");
      if (!res.headersSent) {
        res.writeHead(500).end();
      }
    }
  }).listen(port, () => {
    mcpLogger.info(`MCP server listening on http://0.0.0.0:${port}/mcp`);
  });
}
