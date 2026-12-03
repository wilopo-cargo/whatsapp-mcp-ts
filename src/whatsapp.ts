import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  Browsers,
  normalizeMessageContent,
  toNumber,
  downloadMediaMessage,
  assertMediaContent,
  type proto,
  type GroupMetadata,
  type Contact,
  type WAMessage,
  isJidGroup,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";
// `proto` is re-exported in a way Node's ESM loader can't see as a named export.
import baileys from "@whiskeysockets/baileys";
import P from "pino";
import path from "node:path";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import open from "open";

import {
  initializeDatabase,
  storeMessage,
  storeMessages,
  storeChat,
  nameChats,
  lookupGroupMemberNames,
  storeSavedContactNames,
  lookupRosterPhoneJids,
  storePhoneJidMapping,
  type Message as DbMessage,
} from "./database.ts";
import { downloadPublicImage, parsePublicImageUrl } from "./public-image.ts";

const AUTH_DIR = path.join(import.meta.dirname, "..", "auth_info");
const MEDIA_DIR = path.join(import.meta.dirname, "..", "data", "media");

export type WhatsAppSocket = ReturnType<typeof makeWASocket>;

// Replaced on every reconnect; WhatsApp forces one right after QR pairing.
let activeSocket: WhatsAppSocket | null = null;

// Closes since the last successful open. Drives the reconnect backoff, because
// reconnecting in a tight loop can get the number flagged by WhatsApp.
let failedConnects = 0;

// Baileys asks for group metadata on every group send; serve it from memory.
const groupCache = new Map<string, GroupMetadata>();

function cacheGroup(meta: GroupMetadata): void {
  groupCache.set(meta.id, meta);
  storeChat({ jid: meta.id, name: meta.subject });
}

const PHONE_JID = /^\d+@s\.whatsapp\.net$/;

function recordPhoneJidMapping(
  accountJid: string,
  lid: string | null | undefined,
  phone: string | null | undefined,
): void {
  if (!accountJid || !lid || !phone) return;
  const normalizedLid = jidNormalizedUser(lid);
  const phoneJid = jidNormalizedUser(phone);
  if (/^\d+@lid$/.test(normalizedLid) && PHONE_JID.test(phoneJid)) {
    storePhoneJidMapping(accountJid, normalizedLid, phoneJid);
  }
}

// A saved address-book name replaces any name; the contact's own push name only fills a gap.
function nameChatsFromContacts(
  contacts: Partial<Contact>[],
  saveAddressBook = false,
  accountJid = "",
): void {
  for (const c of contacts) {
    recordPhoneJidMapping(accountJid, c.lid, c.id);
    // History uses conversation titles as Contact.name; only contact events
    // supply saved address-book names.
    if (saveAddressBook && c.name !== undefined) {
      const jids = new Set<string>();
      for (const id of [c.id, c.lid]) {
        if (!id) continue;
        const jid = jidNormalizedUser(id);
        if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) jids.add(jid);
      }
      if (jids.size) storeSavedContactNames([...jids], c.name);
    }
    const name = c.name ?? c.notify ?? c.verifiedName;
    if (name) {
      nameChats([c.id, c.lid], name, Boolean(c.name));
    }
  }
}

function parseMessageForDb(msg: WAMessage): DbMessage | null {
  // Unwraps ephemeral (disappearing), view-once and similar containers.
  const m = normalizeMessageContent(msg.message);
  if (!m || !msg.key || !msg.key.remoteJid) {
    return null;
  }

  let content: string | null = null;

  if (m.conversation) {
    content = m.conversation;
  } else if (m.extendedTextMessage?.text) {
    content = m.extendedTextMessage.text;
  } else if (m.imageMessage) {
    content = `[Image] ${m.imageMessage.caption ?? ""}`.trim();
  } else if (m.videoMessage) {
    content = `[Video] ${m.videoMessage.caption ?? ""}`.trim();
  } else if (m.documentMessage) {
    content = `[Document] ${
      m.documentMessage.caption || m.documentMessage.fileName || ""
    }`.trim();
  } else if (m.audioMessage) {
    content = `[Audio]`;
  } else if (m.stickerMessage) {
    content = `[Sticker]`;
  } else if (m.locationMessage?.address) {
    content = `[Location] ${m.locationMessage.address}`;
  } else if (m.contactMessage?.displayName) {
    content = `[Contact] ${m.contactMessage.displayName}`;
  } else if (m.pollCreationMessage?.name) {
    content = `[Poll] ${m.pollCreationMessage.name}`;
  }

  if (!content) {
    return null;
  }

  // History-sync timestamps arrive as protobuf Long, not number.
  const timestamp = new Date(toNumber(msg.messageTimestamp) * 1000 || Date.now());

  let senderJid: string | null | undefined = msg.key.participant;
  if (!msg.key.fromMe && !senderJid && !isJidGroup(msg.key.remoteJid)) {
    senderJid = msg.key.remoteJid;
  }
  if (msg.key.fromMe && !isJidGroup(msg.key.remoteJid)) {
    senderJid = null;
  }

  return {
    id: msg.key.id!,
    chat_jid: msg.key.remoteJid,
    sender: senderJid ? jidNormalizedUser(senderJid) : null,
    sender_name: msg.key.fromMe ? null : msg.pushName ?? null,
    content: content,
    timestamp: timestamp,
    is_from_me: msg.key.fromMe ?? false,
    // Keys needed to download the file later; WhatsApp only keeps it for a limited time.
    media:
      m.imageMessage || m.videoMessage || m.documentMessage || m.audioMessage
        ? baileys.proto.WebMessageInfo.encode(msg).finish()
        : null,
  };
}

export async function startWhatsAppConnection(
  logger: P.Logger
): Promise<WhatsAppSocket> {
  initializeDatabase();

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info(`Using WA v${version.join(".")}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    generateHighQualityLinkPreview: true,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    // WhatsApp only sends old messages when the device is linked, and only in
    // full to desktop clients. Changing this needs a fresh link (new QR scan).
    // Not macOS/Windows: Baileys 6.x then advertises the DARWIN/WIN32 web
    // sub-platform, which WhatsApp rejects with 428 before the QR
    // (WhiskeySockets/Baileys#2880). Ubuntu keeps WEB_BROWSER but still links as
    // a DESKTOP platform with requireFullSync.
    browser: Browsers.ubuntu("Desktop"),
    syncFullHistory: true,
  });
  activeSocket = sock;

  sock.ev.on("chats.phoneNumberShare", ({ lid, jid }) => {
    recordPhoneJidMapping(jidNormalizedUser(sock.user?.id), lid, jid);
  });

  sock.ev.process(async (events) => {
    if (events["connection.update"]) {
      const update = events["connection.update"];
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        const url = `https://quickchart.io/qr?text=${encodeURIComponent(qr)}`;
        // stderr, because stdout carries the MCP protocol in stdio mode.
        console.error(`Scan with WhatsApp > Linked Devices: ${url}`);
        logger.info({ qrCodeData: qr }, "QR code received");
        // Servers (HTTP mode) have no browser to open.
        if (!process.env.MCP_HTTP_PORT) {
          await open(url);
        }
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        logger.warn(
          `Connection closed. Reason: ${
            DisconnectReason[statusCode as number] || "Unknown"
          }`,
          lastDisconnect?.error
        );
        if (statusCode !== DisconnectReason.loggedOut) {
          const delayMs = Math.min(60_000, 1000 * 2 ** failedConnects++);
          if (failedConnects === 5) {
            logger.error(
              "Still can't connect. If this started after an update that changed the browser identity, the link is stale: delete auth_info and data, then scan a new QR."
            );
          }
          logger.info(`Reconnecting in ${delayMs / 1000}s...`);
          setTimeout(() => startWhatsAppConnection(logger), delayMs);
        } else {
          logger.error(
            "Connection closed: Logged Out. Please delete auth_info and restart."
          );
          process.exit(1);
        }
      } else if (connection === "open") {
        failedConnects = 0;
        logger.info(`Connection opened. WA user: ${sock.user?.name}`);
        console.error("Logged as", sock.user?.name);
        try {
          const groups = await sock.groupFetchAllParticipating();
          Object.values(groups).forEach(cacheGroup);
          logger.info(`Cached metadata for ${groupCache.size} groups.`);
        } catch (error) {
          logger.error({ err: error }, "Failed to fetch group metadata");
        }
      }
    }

    if (events["creds.update"]) {
      await saveCreds();
      logger.info("Credentials saved.");
    }

    if (events["messaging-history.set"]) {
      const { chats, contacts, messages, isLatest, progress, syncType } =
        events["messaging-history.set"];

      const accountJid = jidNormalizedUser(sock.user?.id);
      for (const chat of chats) {
        recordPhoneJidMapping(accountJid, chat.lidJid || chat.id, chat.pnJid || chat.id);
        storeChat({
          jid: chat.id,
          name: chat.name,
          last_message_time: chat.conversationTimestamp
            ? new Date(Number(chat.conversationTimestamp) * 1000)
            : undefined,
        });
      }
      nameChatsFromContacts(contacts, false, accountJid);

      const parsed = messages.map(parseMessageForDb).filter((m) => m !== null);
      storeMessages(parsed);
      logger.info(
        { syncType, progress, received: messages.length },
        `Stored ${parsed.length} messages from history sync.`
      );
    }

    if (events["contacts.upsert"]) {
      nameChatsFromContacts(events["contacts.upsert"], true, jidNormalizedUser(sock.user?.id));
    }
    if (events["contacts.update"]) {
      nameChatsFromContacts(events["contacts.update"], true, jidNormalizedUser(sock.user?.id));
    }

    if (events["messages.upsert"]) {
      const { messages, type } = events["messages.upsert"];
      logger.info(
        { type, count: messages.length },
        "Received messages.upsert event"
      );

      if (type === "notify" || type === "append") {
        for (const msg of messages) {
          const parsed = parseMessageForDb(msg);
          if (parsed) {
            logger.info(
              {
                msgId: parsed.id,
                chatId: parsed.chat_jid,
                fromMe: parsed.is_from_me,
                sender: parsed.sender,
              },
              `Storing message: ${parsed.content.substring(0, 50)}...`
            );
            storeMessage(parsed);
          } else {
            logger.warn(
              { msgId: msg.key?.id, chatId: msg.key?.remoteJid },
              "Skipped storing message (parsing failed or unsupported type)"
            );
          }
        }
      }
    }

    if (events["chats.update"]) {
      logger.info(
        { count: events["chats.update"].length },
        "Received chats.update event"
      );
      for (const chatUpdate of events["chats.update"]) {
        storeChat({
          jid: chatUpdate.id!,
          name: chatUpdate.name,
          last_message_time: chatUpdate.conversationTimestamp
            ? new Date(Number(chatUpdate.conversationTimestamp) * 1000)
            : undefined,
        });
      }
    }

    if (events["groups.upsert"]) {
      events["groups.upsert"].forEach(cacheGroup);
    }

    const changedGroups = new Set<string>();
    events["groups.update"]?.forEach((g) => g.id && changedGroups.add(g.id));
    if (events["group-participants.update"]) {
      changedGroups.add(events["group-participants.update"].id);
    }
    for (const id of changedGroups) {
      try {
        cacheGroup(await sock.groupMetadata(id));
      } catch (error) {
        logger.warn({ err: error, id }, "Failed to refresh group metadata");
      }
    }
  });

  return sock;
}

export async function getGroupMembers(chatJid: string) {
  const sock = activeSocket;
  if (!sock?.user || !sock.ws.isOpen) {
    throw new Error("WhatsApp is not connected. Try again once the linked account is online.");
  }

  const group = await sock.groupMetadata(chatJid);
  const jids = group.participants.map(({ id }) => jidNormalizedUser(id));
  const names = lookupGroupMemberNames(jids);
  const phoneJids = lookupRosterPhoneJids(jidNormalizedUser(sock.user.id), jids);
  return {
    chat_jid: group.id,
    chat_name: group.subject,
    member_count: group.participants.length,
    members: group.participants.map(({ id, admin }, index) => {
      const contact = names.get(jids[index]);
      return {
        jid: id,
        phone_jid: PHONE_JID.test(jids[index]) ? jids[index] : phoneJids.get(jids[index]) ?? null,
        role: admin ?? "member",
        name: contact?.name ?? null,
        name_source: contact?.source ?? null,
      };
    }),
  };
}

export async function sendWhatsAppMessage(
  logger: P.Logger,
  recipientJid: string,
  text: string
): Promise<proto.WebMessageInfo | void> {
  const sock = activeSocket;
  if (!sock || !sock.user) {
    logger.error(
      "Cannot send message: WhatsApp socket not connected or initialized."
    );
    return;
  }
  if (!recipientJid) {
    logger.error("Cannot send message: Recipient JID is missing.");
    return;
  }
  if (!text) {
    logger.error("Cannot send message: Message text is empty.");
    return;
  }

  try {
    logger.info(
      `Sending message to ${recipientJid}: ${text.substring(0, 50)}...`
    );
    const normalizedJid = jidNormalizedUser(recipientJid);
    const result = await sock.sendMessage(normalizedJid, { text: text });
    logger.info({ msgId: result?.key.id }, "Message sent successfully");
    return result;
  } catch (error) {
    logger.error({ err: error, recipientJid }, "Failed to send message");
    return;
  }
}

// Send separate image messages in input order, stopping at the first failure.
export async function sendWhatsAppImages(
  logger: P.Logger,
  recipientJid: string,
  images: { url: string; caption?: string }[]
): Promise<string[]> {
  const sock = activeSocket;
  if (!sock?.user) {
    throw new Error("WhatsApp socket not connected.");
  }
  const jid = jidNormalizedUser(recipientJid);
  const ids: string[] = [];
  for (const { url, caption } of images) {
    try {
      const source = parsePublicImageUrl(url);
      if (!source) {
        throw new Error("Use a public Google Cloud Storage URL or a Google Drive file share link.");
      }
      const { image, mimetype } = await downloadPublicImage(source);
      const result = await sock.sendMessage(jid, { image, mimetype, caption });
      if (!result?.key.id) {
        throw new Error("WhatsApp did not return a message ID.");
      }
      ids.push(result.key.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Sent ${ids.length} of ${images.length} images; failed on image ${ids.length + 1}: ${message}`
      );
    }
  }
  logger.info({ recipientJid: jid, count: ids.length }, "Images sent");
  return ids;
}

// Downloads once into data/media/ and reuses the file afterwards.
export async function downloadMedia(
  logger: P.Logger,
  messageId: string,
  encoded: Uint8Array
): Promise<{ path: string; mimetype: string }> {
  const msg = baileys.proto.WebMessageInfo.decode(encoded);
  const mimetype =
    assertMediaContent(normalizeMessageContent(msg.message)).mimetype ??
    "application/octet-stream";
  const ext = mimetype.split("/")[1]?.split(";")[0].trim() || "bin";
  // Message IDs and mimetypes come from other clients; never let them escape MEDIA_DIR.
  const name = [messageId, ext].map((s) => s.replace(/[^\w-]/g, "_")).join(".");
  const file = path.join(MEDIA_DIR, name);
  if (fs.existsSync(file)) {
    return { path: file, mimetype };
  }

  const sock = activeSocket;
  if (!sock) {
    throw new Error("WhatsApp socket not connected.");
  }
  // Streamed to disk: documents can be up to 2 GB.
  const stream = await downloadMediaMessage(
    msg,
    "stream",
    {},
    // Asks the phone to re-upload media whose WhatsApp copy has expired.
    { logger, reuploadRequest: sock.updateMediaMessage }
  );
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  await pipeline(stream, fs.createWriteStream(`${file}.part`));
  fs.renameSync(`${file}.part`, file);
  logger.info({ messageId, file }, "Media downloaded");
  return { path: file, mimetype };
}
