import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";

export interface AppSettings {
  vkToken: string;
  groupId: string;
  peerId: string;
  uploadedDir: string;
  moveAfterUpload: boolean;
}

export interface CloudDoc {
  msg_id: number;
  doc_key: string;
  owner_id: number;
  doc_id: number;
  title: string;
  size: number;
  ext: string;
  date: number;
  url: string;
  preview_url: string;
  text: string;
  tags_json: string;
}

export interface PendingChatRow {
  pkey: string;
  attach: string;
  title: string;
  size: number;
  folder: string;
}

const SECURE_VK_TOKEN_KEY = "vk_token";

const DEFAULT_SETTINGS: AppSettings = {
  vkToken: "",
  groupId: "",
  peerId: "",
  uploadedDir: "/storage/emulated/0/Pictures/vkUploaded",
  moveAfterUpload: true,
};

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = SQLite.openDatabaseAsync("vkcloud.db");
  }
  return dbPromise;
}

export async function initDb(): Promise<void> {
  const db = await getDb();
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cloud_docs (
      msg_id INTEGER NOT NULL,
      doc_key TEXT PRIMARY KEY NOT NULL,
      owner_id INTEGER NOT NULL,
      doc_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      size INTEGER NOT NULL,
      ext TEXT NOT NULL,
      date INTEGER NOT NULL,
      url TEXT NOT NULL,
      preview_url TEXT NOT NULL,
      text TEXT NOT NULL,
      tags_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_date ON cloud_docs(date DESC);
    CREATE INDEX IF NOT EXISTS idx_cloud_match ON cloud_docs(title, size);
    CREATE TABLE IF NOT EXISTS pending_chat (
      pkey TEXT PRIMARY KEY NOT NULL,
      attach TEXT NOT NULL,
      title TEXT NOT NULL,
      size INTEGER NOT NULL,
      folder TEXT NOT NULL
    );
  `);
}

export async function loadSettings(): Promise<AppSettings> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    "SELECT key, value FROM settings",
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));

  let secureToken = "";
  try {
    secureToken = (await SecureStore.getItemAsync(SECURE_VK_TOKEN_KEY)) ?? "";
  } catch (error) {
    console.warn(
      "SecureStore.getItemAsync failed; returning empty token fallback:",
      error,
    );
  }
  if (!secureToken) {
    // Автоматическая миграция: переносим старый токен из SQLite в SecureStore.
    const legacyToken = map.get("vkToken");
    if (legacyToken) {
      try {
        await SecureStore.setItemAsync(SECURE_VK_TOKEN_KEY, legacyToken);
        await db.runAsync("DELETE FROM settings WHERE key = 'vkToken'");
        secureToken = legacyToken;
      } catch (error) {
        console.warn(
          "SecureStore.setItemAsync failed during legacy token migration; keeping SQLite copy:",
          error,
        );
      }
    }
  }

  return {
    vkToken: secureToken ?? DEFAULT_SETTINGS.vkToken,
    groupId: map.get("groupId") ?? DEFAULT_SETTINGS.groupId,
    peerId: map.get("peerId") ?? DEFAULT_SETTINGS.peerId,
    uploadedDir: map.get("uploadedDir") ?? DEFAULT_SETTINGS.uploadedDir,
    moveAfterUpload: (map.get("moveAfterUpload") ?? "1") === "1",
  };
}

export async function saveSettings(s: AppSettings): Promise<void> {
  const db = await getDb();
  const pairs: [string, string][] = [
    ["groupId", s.groupId.trim().replace("-", "")],
    ["peerId", s.peerId.trim()],
    ["uploadedDir", s.uploadedDir.trim() || DEFAULT_SETTINGS.uploadedDir],
    ["moveAfterUpload", s.moveAfterUpload ? "1" : "0"],
  ];
  await db.withTransactionAsync(async () => {
    for (const [key, value] of pairs) {
      await db.runAsync(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
        key,
        value,
      );
    }
  });

  // Токен хранится только в защищённом аппаратном хранилище, никогда в SQLite.
  const cleanToken = s.vkToken.trim();
  try {
    if (cleanToken) {
      await SecureStore.setItemAsync(SECURE_VK_TOKEN_KEY, cleanToken);
    } else {
      await SecureStore.deleteItemAsync(SECURE_VK_TOKEN_KEY);
    }
  } catch (error) {
    console.warn("SecureStore write failed; token was not persisted:", error);
  }
  // Очистка остатка старого ключа, если он ещё не был удалён при миграции.
  await db.runAsync("DELETE FROM settings WHERE key = 'vkToken'");
}

export async function replaceCloudDocs(docs: CloudDoc[]): Promise<void> {
  const db = await getDb();
  if (!docs.length) {
    await db.runAsync("DELETE FROM cloud_docs");
    return;
  }

  const statement = await db.prepareAsync(`
    INSERT OR REPLACE INTO cloud_docs
    (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  try {
    await db.withTransactionAsync(async () => {
      await db.runAsync("DELETE FROM cloud_docs");
      for (const d of docs) {
        await statement.executeAsync(
          d.msg_id,
          d.doc_key,
          d.owner_id,
          d.doc_id,
          d.title,
          d.size,
          d.ext,
          d.date,
          d.url,
          d.preview_url,
          d.text,
          d.tags_json,
        );
      }
    });
  } finally {
    await statement.finalizeAsync();
  }
}

export async function upsertCloudDoc(d: CloudDoc): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO cloud_docs
     (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    d.msg_id,
    d.doc_key,
    d.owner_id,
    d.doc_id,
    d.title,
    d.size,
    d.ext,
    d.date,
    d.url,
    d.preview_url,
    d.text,
    d.tags_json,
  );
}

export async function upsertCloudDocs(docs: CloudDoc[]): Promise<void> {
  if (!docs.length) return;
  const db = await getDb();
  const statement = await db.prepareAsync(`
    INSERT OR REPLACE INTO cloud_docs
    (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  try {
    await db.withTransactionAsync(async () => {
      for (const d of docs) {
        await statement.executeAsync(
          d.msg_id,
          d.doc_key,
          d.owner_id,
          d.doc_id,
          d.title,
          d.size,
          d.ext,
          d.date,
          d.url,
          d.preview_url,
          d.text,
          d.tags_json,
        );
      }
    });
  } finally {
    await statement.finalizeAsync();
  }
}

export async function getMaxCloudMsgId(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ max_id: number }>(
    "SELECT COALESCE(MAX(msg_id), 0) AS max_id FROM cloud_docs",
  );
  return Number(row?.max_id ?? 0);
}

export async function getCloudDocs(): Promise<CloudDoc[]> {
  const db = await getDb();
  return db.getAllAsync<CloudDoc>(
    "SELECT * FROM cloud_docs ORDER BY msg_id DESC",
  );
}

export async function getCloudMatchSet(): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ title: string; size: number }>(
    "SELECT title, size FROM cloud_docs",
  );
  return new Set(rows.map((r) => `${r.title}|${r.size}`));
}

export async function removeCloudDocByMsgId(msgId: number): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM cloud_docs WHERE msg_id = ?", msgId);
}

export async function getPendingChat(
  pkey: string,
): Promise<PendingChatRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<PendingChatRow>(
    "SELECT * FROM pending_chat WHERE pkey = ?",
    pkey,
  );
  return row ?? null;
}

export async function savePendingChat(row: PendingChatRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO pending_chat (pkey, attach, title, size, folder)
     VALUES (?, ?, ?, ?, ?)`,
    row.pkey,
    row.attach,
    row.title,
    row.size,
    row.folder,
  );
}

export async function removePendingChat(pkey: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM pending_chat WHERE pkey = ?", pkey);
}

export async function clearCloudDocs(): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM cloud_docs");
}
