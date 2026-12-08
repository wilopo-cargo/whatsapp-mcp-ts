import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";

const DATA_DIR = path.join(import.meta.dirname, "..", "data");
const DB_PATH = path.join(DATA_DIR, "whatsapp.db");

export interface Chat {
  jid: string;
  name?: string | null;
  last_message_time?: Date | null;
  last_message?: string | null;
  last_sender?: string | null;
  last_is_from_me?: boolean | null;
}

export type Message = {
  id: string;
  chat_jid: string;
  sender?: string | null;
  sender_name?: string | null; // WhatsApp push name; group senders may only have a LID
  content: string;
  timestamp: Date;
  is_from_me: boolean;
  chat_name?: string | null;
  media?: Uint8Array | null; // Encoded WebMessageInfo for downloadable media
};

let dbInstance: DatabaseSync | null = null;

function getDb(): DatabaseSync {
  if (!dbInstance) {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    dbInstance = new DatabaseSync(DB_PATH);
  }
  return dbInstance;
}

export function initializeDatabase(): DatabaseSync {
  const db = getDb();

  db.exec("PRAGMA journal_mode = WAL");

  db.exec(`
        CREATE TABLE IF NOT EXISTS chats (
            jid TEXT PRIMARY KEY,
            name TEXT,
            last_message_time TEXT -- Store dates as ISO strings
        );
    `);

  db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
            id TEXT,
            chat_jid TEXT,
            sender TEXT,      -- JID of the sender (can be group participant or contact)
            sender_name TEXT, -- Sender's WhatsApp push name
            content TEXT,
            timestamp TEXT, -- Store dates as ISO strings
            is_from_me INTEGER, -- Store booleans as 0 or 1
            media BLOB,       -- Encoded WebMessageInfo, only for downloadable media
            PRIMARY KEY (id, chat_jid),
            FOREIGN KEY (chat_jid) REFERENCES chats(jid) ON DELETE CASCADE
        );
    `);

  // Databases created before these columns existed.
  const columns = new Set(
    (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name),
  );
  for (const [name, type] of [["sender_name", "TEXT"], ["media", "BLOB"]]) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
  }

  db.exec(`CREATE TABLE IF NOT EXISTS saved_contacts (
      jid TEXT PRIMARY KEY,
      name TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS contact_phone_jids (
      account_jid TEXT NOT NULL,
      lid TEXT NOT NULL,
      phone_jid TEXT NOT NULL,
      PRIMARY KEY (account_jid, lid)
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_sender_timestamp
    ON messages (sender, timestamp DESC)`);
  db.exec("DROP INDEX IF EXISTS idx_messages_sender");

  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp);`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_messages_chat_jid ON messages (chat_jid);`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_chats_last_message_time ON chats (last_message_time);`,
  );

  return db;
}

export function storeSavedContactNames(jids: string[], name: string): void {
  const db = getDb();
  const trimmedName = name.trim();
  const stmt = trimmedName
    ? db.prepare("INSERT INTO saved_contacts (jid, name) VALUES (?, ?) ON CONFLICT(jid) DO UPDATE SET name = excluded.name")
    : db.prepare("DELETE FROM saved_contacts WHERE jid = ?");
  for (const jid of jids) {
    trimmedName ? stmt.run(jid, trimmedName) : stmt.run(jid);
  }
}

export function lookupGroupMemberNames(
  jids: string[],
): Map<string, { name: string; source: "saved_contact" | "message" }> {
  const db = getDb();
  const savedContact = db.prepare("SELECT name FROM saved_contacts WHERE jid = ?");
  const latestMessage = db.prepare(`
    SELECT sender_name AS name FROM messages
    WHERE sender = ? AND is_from_me = 0 AND TRIM(COALESCE(sender_name, '')) <> ''
    ORDER BY timestamp DESC LIMIT 1
  `);
  const names = new Map<string, { name: string; source: "saved_contact" | "message" }>();
  for (const jid of jids) {
    const saved = savedContact.get(jid) as { name: string } | undefined;
    if (saved) {
      names.set(jid, { name: saved.name, source: "saved_contact" });
      continue;
    }
    const message = latestMessage.get(jid) as { name: string } | undefined;
    if (message) names.set(jid, { name: message.name, source: "message" });
  }
  return names;
}

export function storePhoneJidMapping(accountJid: string, lid: string, phoneJid: string): void {
  const db = getDb();
  db.prepare(`INSERT INTO contact_phone_jids (account_jid, lid, phone_jid)
    VALUES (?, ?, ?) ON CONFLICT(account_jid, lid) DO UPDATE SET phone_jid = excluded.phone_jid`)
    .run(accountJid, lid, phoneJid);
}

export function lookupRosterPhoneJids(accountJid: string, jids: string[]): Map<string, string> {
  const db = getDb();
  const lookup = db.prepare(`SELECT phone_jid FROM contact_phone_jids
    WHERE account_jid = ? AND lid = ?`);
  const mappings = new Map<string, string>();
  for (const jid of jids) {
    const row = lookup.get(accountJid, jid) as { phone_jid: string } | undefined;
    if (row) mappings.set(jid, row.phone_jid);
  }
  return mappings;
}

export function storeChat(chat: Partial<Chat> & { jid: string }): void {
  const db = getDb();
  try {
    const stmt = db.prepare(`
            INSERT INTO chats (jid, name, last_message_time)
            VALUES (@jid, @name, @last_message_time)
            ON CONFLICT(jid) DO UPDATE SET
                name = COALESCE(excluded.name, name),
                last_message_time = COALESCE(excluded.last_message_time, last_message_time)
        `);
    stmt.run({
      jid: chat.jid,
      name: chat.name ?? null,
      last_message_time:
        chat.last_message_time instanceof Date
          ? chat.last_message_time.toISOString()
          : chat.last_message_time === null
            ? null
            : String(chat.last_message_time),
    });
  } catch (error) {
    console.error("Error storing chat:", error);
  }
}

export function storeMessage(message: Message): void {
  const db = getDb();
  try {
    storeChat({ jid: message.chat_jid, last_message_time: message.timestamp });

    const stmt = db.prepare(`
            INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, media)
            VALUES (@id, @chat_jid, @sender, @sender_name, @content, @timestamp, @is_from_me, @media)
        `);

    stmt.run({
      id: message.id,
      chat_jid: message.chat_jid,
      sender: message.sender ?? null,
      sender_name: message.sender_name ?? null,
      content: message.content,
      timestamp: message.timestamp.toISOString(),
      is_from_me: message.is_from_me ? 1 : 0,
      media: message.media ?? null,
    });

    const updateChatTimeStmt = db.prepare(`
            UPDATE chats
            SET last_message_time = MAX(COALESCE(last_message_time, '1970-01-01T00:00:00.000Z'), @timestamp)
            WHERE jid = @jid
        `);
    updateChatTimeStmt.run({
      timestamp: message.timestamp.toISOString(),
      jid: message.chat_jid,
    });

    // Individual chats have no subject: fall back to the sender's push name.
    if (!message.is_from_me && message.sender_name && !message.chat_jid.endsWith("@g.us")) {
      db.prepare("UPDATE chats SET name = ? WHERE jid = ? AND name IS NULL").run(
        message.sender_name,
        message.chat_jid,
      );
    }
  } catch (error) {
    console.error("Error storing message:", error);
  }
}

// One transaction per history batch; committing every row makes a full sync crawl.
export function storeMessages(messages: Message[]): void {
  const db = getDb();
  db.exec("BEGIN");
  try {
    messages.forEach(storeMessage);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Names only chats that already exist, so the address book doesn't flood list_chats.
export function nameChats(
  jids: (string | null | undefined)[],
  name: string,
  overwrite: boolean,
): void {
  const stmt = getDb().prepare(
    "UPDATE chats SET name = ? WHERE jid = ? AND (? OR name IS NULL)",
  );
  for (const jid of jids) {
    if (jid) {
      stmt.run(name, jid, overwrite ? 1 : 0);
    }
  }
}

export function getMessageMedia(messageId: string): Uint8Array | null {
  const row = getDb()
    .prepare("SELECT media FROM messages WHERE id = ? AND media IS NOT NULL LIMIT 1")
    .get(messageId) as { media: Uint8Array } | undefined;
  return row?.media ?? null;
}

function parseDateSafe(dateString: string | null | undefined): Date | null {
  if (!dateString) return null;
  try {
    const date = new Date(dateString);
    return isNaN(date.getTime()) ? null : date;
  } catch (e) {
    return null;
  }
}

function rowToMessage(row: any): Message {
  return {
    id: row.id,
    chat_jid: row.chat_jid,
    sender: row.sender,
    sender_name: row.sender_name,
    content: row.content,
    timestamp: parseDateSafe(row.timestamp)!,
    is_from_me: Boolean(row.is_from_me),
    chat_name: row.chat_name,
  };
}

function rowToChat(row: any): Chat {
  return {
    jid: row.jid,
    name: row.name,
    last_message_time: parseDateSafe(row.last_message_time),
    last_message: row.last_message,
    last_sender: row.last_sender,
    last_is_from_me:
      row.last_is_from_me !== null ? Boolean(row.last_is_from_me) : null,
  };
}

export function getMessages(
  chatJid: string,
  limit: number = 20,
  page: number = 0,
): Message[] {
  const db = getDb();
  try {
    const offset = page * limit;
    const stmt = db.prepare(`
            SELECT m.*, c.name as chat_name
            FROM messages m
            JOIN chats c ON m.chat_jid = c.jid
            WHERE m.chat_jid = ? -- Positional parameter 1
            ORDER BY m.timestamp DESC
            LIMIT ?             -- Positional parameter 2
            OFFSET ?            -- Positional parameter 3
        `);
    const rows = stmt.all(chatJid, limit, offset) as any[];
    return rows.map(rowToMessage);
  } catch (error) {
    console.error("Error getting messages:", error);
    return [];
  }
}

export function getChats(
  limit: number = 20,
  page: number = 0,
  sortBy: "last_active" | "name" = "last_active",
  query?: string | null,
  includeLastMessage: boolean = true,
): Chat[] {
  const db = getDb();
  try {
    const offset = page * limit;
    let sql = `
            SELECT
                c.jid,
                c.name,
                c.last_message_time
                ${
                  includeLastMessage
                    ? `,
                (SELECT m.content FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_message,
                (SELECT m.sender FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_sender,
                (SELECT m.is_from_me FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_is_from_me
                `
                    : ""
                }
            FROM chats c
        `;

    const params: (string | number)[] = [];

    if (query) {
      sql += ` WHERE (LOWER(c.name) LIKE LOWER(?) OR c.jid LIKE ?)`;
      params.push(`%${query}%`, `%${query}%`);
    }

    const orderByClause =
      sortBy === "last_active"
        ? "c.last_message_time DESC NULLS LAST"
        : "c.name ASC";
    sql += ` ORDER BY ${orderByClause}, c.jid ASC`;

    sql += ` LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const stmt = db.prepare(sql);
    const rows = stmt.all(...params) as any[];
    return rows.map(rowToChat);
  } catch (error) {
    console.error("Error getting chats:", error);
    return [];
  }
}

export function getChat(
  jid: string,
  includeLastMessage: boolean = true,
): Chat | null {
  const db = getDb();
  try {
    let sql = `
            SELECT
                c.jid,
                c.name,
                c.last_message_time
                ${
                  includeLastMessage
                    ? `,
                (SELECT m.content FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_message,
                (SELECT m.sender FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_sender,
                (SELECT m.is_from_me FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_is_from_me
                `
                    : ""
                }
            FROM chats c
            WHERE c.jid = ? -- Positional parameter 1
        `;

    const stmt = db.prepare(sql);
    const row = stmt.get(jid) as any | undefined;
    return row ? rowToChat(row) : null;
  } catch (error) {
    console.error("Error getting chat:", error);
    return null;
  }
}

export function getMessagesAround(
  messageId: string,
  before: number = 5,
  after: number = 5,
): { before: Message[]; target: Message | null; after: Message[] } {
  const db = getDb();
  const result: {
    before: Message[];
    target: Message | null;
    after: Message[];
  } = { before: [], target: null, after: [] };

  try {
    const targetStmt = db.prepare(`
             SELECT m.*, c.name as chat_name
             FROM messages m
             JOIN chats c ON m.chat_jid = c.jid
             WHERE m.id = ? -- Positional parameter 1
        `);
    const targetRow = targetStmt.get(messageId) as any | undefined;

    if (!targetRow) {
      return result;
    }
    result.target = rowToMessage(targetRow);
    const targetTimestamp = result.target.timestamp.toISOString();
    const chatJid = result.target.chat_jid;

    const beforeStmt = db.prepare(`
            SELECT m.*, c.name as chat_name
            FROM messages m
            JOIN chats c ON m.chat_jid = c.jid
            WHERE m.chat_jid = ? AND m.timestamp < ? -- Positional params 1, 2
            ORDER BY m.timestamp DESC
            LIMIT ?                                  -- Positional param 3
        `);
    const beforeRows = beforeStmt.all(
      chatJid,
      targetTimestamp,
      before,
    ) as any[];
    result.before = beforeRows.map(rowToMessage).reverse();

    const afterStmt = db.prepare(`
            SELECT m.*, c.name as chat_name
            FROM messages m
            JOIN chats c ON m.chat_jid = c.jid
            WHERE m.chat_jid = ? AND m.timestamp > ? -- Positional params 1, 2
            ORDER BY m.timestamp ASC
            LIMIT ?                                  -- Positional param 3
        `);
    const afterRows = afterStmt.all(chatJid, targetTimestamp, after) as any[];
    result.after = afterRows.map(rowToMessage);

    return result;
  } catch (error) {
    console.error("Error getting messages around:", error);
    return result;
  }
}

export function searchDbForContacts(
  query: string,
  limit: number = 20,
): Pick<Chat, "jid" | "name">[] {
  const db = getDb();
  try {
    const searchPattern = `%${query}%`;
    const stmt = db.prepare(`
            SELECT DISTINCT jid, name
            FROM chats
            WHERE (LOWER(name) LIKE LOWER(?) OR jid LIKE ?) -- Positional params 1, 2
              AND jid NOT LIKE '%@g.us' -- Exclude groups
            ORDER BY name ASC, jid ASC
            LIMIT ?                                         -- Positional param 3
        `);
    const rows = stmt.all(searchPattern, searchPattern, limit) as Pick<
      Chat,
      "jid" | "name"
    >[];
    return rows.map((row) => ({ jid: row.jid, name: row.name ?? null }));
  } catch (error) {
    console.error("Error searching contacts:", error);
    return [];
  }
}

export function searchMessages(
  searchQuery: string,
  chatJid?: string | null, 
  limit: number = 10,
  page: number = 0,
): Message[] {
  const db = getDb();
  try {
    const offset = page * limit;
    const searchPattern = `%${searchQuery}%`;
    let sql = `
            SELECT m.*, c.name as chat_name
            FROM messages m
            JOIN chats c ON m.chat_jid = c.jid
            WHERE LOWER(m.content) LIKE LOWER(?) -- Param 1: searchPattern
        `;
    const params: (string | number | null)[] = [searchPattern];

    if (chatJid) {
      sql += ` AND m.chat_jid = ?`; 
      params.push(chatJid);
    }

    sql += ` ORDER BY m.timestamp DESC`;
    sql += ` LIMIT ?`;
    params.push(limit);
    sql += ` OFFSET ?`; 
    params.push(offset);

    const stmt = db.prepare(sql);
    const rows = stmt.all(...params) as any[]; 
    return rows.map(rowToMessage);
  } catch (error) {
    console.error("Error searching messages:", error);
    return [];
  }
}

// Timestamps are stored via toISOString(), so ISO string comparison is chronological.
export function getMessagesInRange(
  since: Date,
  until: Date,
  options: { chatJids?: string[] | null; groupsOnly?: boolean; limit?: number; page?: number } = {},
): { chats: { jid: string; name: string | null; count: number }[]; messages: Message[] } {
  const { chatJids = null, groupsOnly = true, limit = 300, page = 0 } = options;
  let where = "m.timestamp >= ? AND m.timestamp < ?";
  const params: (string | number)[] = [since.toISOString(), until.toISOString()];
  if (groupsOnly) where += " AND m.chat_jid LIKE '%@g.us'";
  if (chatJids?.length) {
    where += " AND m.chat_jid IN (SELECT value FROM json_each(?))";
    params.push(JSON.stringify(chatJids));
  }
  const db = getDb();
  const chats = db.prepare(`
      SELECT m.chat_jid AS jid, c.name, COUNT(*) AS count
      FROM messages m JOIN chats c ON m.chat_jid = c.jid
      WHERE ${where}
      GROUP BY m.chat_jid ORDER BY m.chat_jid
  `).all(...params) as { jid: string; name: string | null; count: number }[];
  const rows = db.prepare(`
      SELECT m.id, m.chat_jid, m.sender, m.sender_name, m.content, m.timestamp, m.is_from_me, c.name AS chat_name
      FROM messages m JOIN chats c ON m.chat_jid = c.jid
      WHERE ${where}
      ORDER BY m.chat_jid, m.timestamp, m.id
      LIMIT ? OFFSET ?
  `).all(...params, limit, page * limit) as any[];
  return { chats, messages: rows.map(rowToMessage) };
}

export function closeDatabase(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
      dbInstance = null;
      console.log("Database connection closed.");
    } catch (error) {
      console.error("Error closing database:", error);
    }
  }
}
