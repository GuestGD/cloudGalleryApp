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
  url_fetched_at: number;
}

/**
 * Связь «локальный файл → документ в облаке», заполняется только в момент
 * реальной выгрузки. Именно она (а не совпадение имени/размера) определяет,
 * что файл действительно лежит в облаке и его локальную копию можно удалять.
 */
export interface UploadedLocalLink {
  local_path: string;
  size: number;
  mtime: number;
  doc_key: string;
  msg_id: number;
  verified_at: number;
}

/** Точная локальная копия скачанного из облака документа. */
export interface CloudDownloadRow {
  doc_key: string;
  local_uri: string;
  asset_id: string | null;
  file_name: string;
  downloaded_at: number;
}

export interface PendingChatRow {
  pkey: string;
  chat_key: string;
  attach: string;
  title: string;
  size: number;
  folder: string;
  random_id: number;
  doc_json: string;
}

const SECURE_VK_TOKEN_KEY = "vk_token";
/** Флаг: пользователь согласился, что файлы станут документами сообщества (S-06). */
const UPLOAD_PRIVACY_ACK_KEY = "uploadPrivacyAck";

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
    // Если открыть базу не удалось, кешированный промис навсегда остался бы
    // отклонённым и приложение пришлось бы переустанавливать (B-10).
    dbPromise = SQLite.openDatabaseAsync("vkcloud.db").catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

async function ensureColumn(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const rows = await db.getAllAsync<{ name: string }>(
    `PRAGMA table_info(${table})`,
  );
  if (!rows.some((r) => r.name === column)) {
    await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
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
      tags_json TEXT NOT NULL,
      url_fetched_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_date ON cloud_docs(date DESC);
    CREATE INDEX IF NOT EXISTS idx_cloud_match ON cloud_docs(title, size);
    CREATE INDEX IF NOT EXISTS idx_cloud_msg ON cloud_docs(msg_id);
    CREATE TABLE IF NOT EXISTS pending_chat (
      pkey TEXT PRIMARY KEY NOT NULL,
      attach TEXT NOT NULL,
      title TEXT NOT NULL,
      size INTEGER NOT NULL,
      folder TEXT NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      random_id INTEGER NOT NULL DEFAULT 0,
      doc_json TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS local_cloud (
      local_path TEXT PRIMARY KEY NOT NULL,
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL,
      doc_key TEXT NOT NULL,
      msg_id INTEGER NOT NULL,
      verified_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_local_cloud_doc ON local_cloud(doc_key);
    CREATE TABLE IF NOT EXISTS cloud_downloads (
      doc_key TEXT PRIMARY KEY NOT NULL,
      local_uri TEXT NOT NULL,
      asset_id TEXT,
      file_name TEXT NOT NULL,
      downloaded_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_downloads_name ON cloud_downloads(file_name);
  `);

  // Миграции для уже существующих баз.
  await ensureColumn(
    db,
    "cloud_docs",
    "url_fetched_at",
    "INTEGER NOT NULL DEFAULT 0",
  );
  await ensureColumn(db, "pending_chat", "chat_key", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "pending_chat", "random_id", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "pending_chat", "doc_json", "TEXT NOT NULL DEFAULT ''");

  // Старые записи pending_chat не привязаны к диалогу: ключ был «имя|размер»,
  // поэтому их нельзя безопасно отправлять (могли уйти в чужой чат).
  await db.runAsync("DELETE FROM pending_chat WHERE chat_key = ''");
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
    if (__DEV__) {
      console.warn(
        "SecureStore.getItemAsync failed; returning empty token fallback:",
        error,
      );
    }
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
        if (__DEV__) {
          console.warn(
            "SecureStore.setItemAsync failed during legacy token migration; keeping SQLite copy:",
            error,
          );
        }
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
  const previous = new Map(
    (
      await db.getAllAsync<{ key: string; value: string }>(
        "SELECT key, value FROM settings",
      )
    ).map((r) => [r.key, r.value]),
  );
  const nextGroupId = s.groupId.trim().replace(/\D/g, "");
  const nextPeerId = s.peerId.trim();
  const chatChanged =
    (previous.get("groupId") ?? "") !== nextGroupId ||
    (previous.get("peerId") ?? "") !== nextPeerId;

  const pairs: [string, string][] = [
    ["groupId", nextGroupId],
    ["peerId", nextPeerId],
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

  // При смене чата очередь недоотправленных вложений больше не принадлежит
  // текущему диалогу — её нельзя отправлять (иначе файлы уйдут не туда).
  // Связи local_cloud тоже относятся к документам старого чата: если их
  // оставить, вкладка «Устройство» сочтёт файлы выгруженными в новый чат.
  if (chatChanged) {
    await db.withTransactionAsync(async () => {
      await db.runAsync("DELETE FROM pending_chat");
      await db.runAsync("DELETE FROM local_cloud");
    });
  }

  // Токен хранится только в защищённом аппаратном хранилище, никогда в SQLite.
  const cleanToken = s.vkToken.trim();
  try {
    if (cleanToken) {
      await SecureStore.setItemAsync(SECURE_VK_TOKEN_KEY, cleanToken);
    } else {
      await SecureStore.deleteItemAsync(SECURE_VK_TOKEN_KEY);
    }
  } catch (error) {
    if (__DEV__) {
      console.warn("SecureStore write failed; token was not persisted:", error);
    }
  }
  // Очистка остатка старого ключа, если он ещё не был удалён при миграции.
  await db.runAsync("DELETE FROM settings WHERE key = 'vkToken'");
}

/**
 * Одноразовое предупреждение о том, что загруженные файлы становятся
 * документами сообщества ВК (S-06).
 */
export async function hasUploadPrivacyAck(): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    UPLOAD_PRIVACY_ACK_KEY,
  );
  return row?.value === "1";
}

export async function setUploadPrivacyAck(): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
    UPLOAD_PRIVACY_ACK_KEY,
    "1",
  );
}

export async function replaceCloudDocs(docs: CloudDoc[]): Promise<void> {
  const db = await getDb();
  if (!docs.length) {
    await db.withTransactionAsync(async () => {
      await db.runAsync("DELETE FROM cloud_docs");
      // Без документов облака связи local_cloud осиротели бы.
      await db.runAsync("DELETE FROM local_cloud");
    });
    return;
  }

  const statement = await db.prepareAsync(`
    INSERT OR REPLACE INTO cloud_docs
    (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json, url_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          d.url_fetched_at,
        );
      }
      // Связи на удалённые из чата документы больше не подтверждают, что
      // локальная копия лежит в облаке, — иначе её разрешат удалить.
      await db.runAsync(
        "DELETE FROM local_cloud WHERE doc_key NOT IN (SELECT doc_key FROM cloud_docs)",
      );
    });
  } finally {
    await statement.finalizeAsync();
  }
}

export async function upsertCloudDoc(d: CloudDoc): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO cloud_docs
     (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json, url_fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    d.url_fetched_at,
  );
}

export async function upsertCloudDocs(docs: CloudDoc[]): Promise<void> {
  if (!docs.length) return;
  const db = await getDb();
  const statement = await db.prepareAsync(`
    INSERT OR REPLACE INTO cloud_docs
    (msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json, url_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          d.url_fetched_at,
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

// ---------------------------------------------------------------------------
// Связь «локальный файл → облачный документ» (B-01).
// Заполняется только при реальной выгрузке, поэтому по ней безопасно
// определять, что локальную копию можно удалять.
// ---------------------------------------------------------------------------

export async function getUploadedLocalMap(): Promise<
  Map<
    string,
    { size: number; mtime: number; docKey: string; msgId: number }
  >
> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    local_path: string;
    size: number;
    mtime: number;
    doc_key: string;
    msg_id: number;
  }>("SELECT local_path, size, mtime, doc_key, msg_id FROM local_cloud");
  const map = new Map<
    string,
    { size: number; mtime: number; docKey: string; msgId: number }
  >();
  for (const r of rows) {
    map.set(r.local_path, {
      size: Number(r.size),
      mtime: Number(r.mtime),
      docKey: r.doc_key,
      msgId: Number(r.msg_id),
    });
  }
  return map;
}

export async function saveLocalCloudLink(
  link: UploadedLocalLink,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO local_cloud
     (local_path, size, mtime, doc_key, msg_id, verified_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    link.local_path,
    link.size,
    link.mtime,
    link.doc_key,
    link.msg_id,
    link.verified_at,
  );
}

export async function removeLocalCloudLink(localPath: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM local_cloud WHERE local_path = ?", localPath);
}

// ---------------------------------------------------------------------------
// Точные локальные копии облачных документов (B-02).
// Имя файла — только для отображения; удаление идёт по asset.id/URI.
// ---------------------------------------------------------------------------

export async function getCloudDownload(
  docKey: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE doc_key = ?",
    docKey,
  );
  return row ?? null;
}

export async function getCloudDownloadByUri(
  localUri: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE local_uri = ? LIMIT 1",
    localUri,
  );
  return row ?? null;
}

export async function getCloudDownloadByName(
  fileName: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE lower(file_name) = lower(?) LIMIT 1",
    fileName,
  );
  return row ?? null;
}

export async function getCloudDownloads(): Promise<CloudDownloadRow[]> {
  const db = await getDb();
  return db.getAllAsync<CloudDownloadRow>("SELECT * FROM cloud_downloads");
}

export async function saveCloudDownload(row: CloudDownloadRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO cloud_downloads
     (doc_key, local_uri, asset_id, file_name, downloaded_at)
     VALUES (?, ?, ?, ?, ?)`,
    row.doc_key,
    row.local_uri,
    row.asset_id,
    row.file_name,
    row.downloaded_at,
  );
}

export async function removeCloudDownload(docKey: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM cloud_downloads WHERE doc_key = ?", docKey);
}

// ---------------------------------------------------------------------------
// Индекс облака
// ---------------------------------------------------------------------------

export async function removeCloudDocByDocKey(docKey: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM cloud_docs WHERE doc_key = ?", docKey);
    // Документа в облаке больше нет — связь с локальным файлом недействительна.
    await db.runAsync("DELETE FROM local_cloud WHERE doc_key = ?", docKey);
  });
}

export async function getCloudDocKeysByMsgId(msgId: number): Promise<string[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ doc_key: string }>(
    "SELECT doc_key FROM cloud_docs WHERE msg_id = ?",
    msgId,
  );
  return rows.map((r) => r.doc_key);
}

export async function countCloudDocsByMsgId(msgId: number): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM cloud_docs WHERE msg_id = ?",
    msgId,
  );
  return Number(row?.cnt ?? 0);
}

export async function updateCloudDocUrls(
  updates: { docKey: string; url: string }[],
): Promise<void> {
  if (!updates.length) return;
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  const statement = await db.prepareAsync(
    "UPDATE cloud_docs SET url = ?, url_fetched_at = ? WHERE doc_key = ?",
  );
  try {
    await db.withTransactionAsync(async () => {
      for (const u of updates) {
        await statement.executeAsync(u.url, now, u.docKey);
      }
    });
  } finally {
    await statement.finalizeAsync();
  }
}

/**
 * Документы, чья временная ссылка (url) не обновлялась дольше maxAgeSec.
 * Ссылки VK протухают, поэтому их нужно периодически освежать (B-06).
 */
export async function getStaleCloudDocs(
  maxAgeSec: number,
  limit = 500,
): Promise<CloudDoc[]> {
  const db = await getDb();
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSec;
  return db.getAllAsync<CloudDoc>(
    `SELECT * FROM cloud_docs
     WHERE url_fetched_at <= ? AND url <> ''
     ORDER BY msg_id DESC
     LIMIT ?`,
    cutoff,
    limit,
  );
}

// ---------------------------------------------------------------------------
// Очередь недоотправленных вложений (B-04, B-08, B-09)
// ---------------------------------------------------------------------------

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
    `INSERT OR REPLACE INTO pending_chat
     (pkey, attach, title, size, folder, chat_key, random_id, doc_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.pkey,
    row.attach,
    row.title,
    row.size,
    row.folder,
    row.chat_key,
    row.random_id,
    row.doc_json,
  );
}

export async function removePendingChat(pkey: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM pending_chat WHERE pkey = ?", pkey);
}

export async function clearPendingChat(): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM pending_chat");
}

/** random_id должен быть уникален среди недоотправленных сообщений. */
export async function isRandomIdPending(randomId: number): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM pending_chat WHERE random_id = ?",
    randomId,
  );
  return Number(row?.cnt ?? 0) > 0;
}

export async function clearCloudDocs(): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM cloud_docs");
    // Индекса облака нет — привязки local_cloud к нему тоже недействительны.
    await db.runAsync("DELETE FROM local_cloud");
  });
}
