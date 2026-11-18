import { Directory, File, Paths } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import { createMutex, runPool } from "./concurrency";
import {
  CloudDownloadRow,
  getCloudDownload,
  getCloudDownloadByName,
  getCloudDownloadByUri,
  getCloudDownloads,
  loadSettings,
  removeCloudDownload,
  saveCloudDownload,
  updateCloudDocUrls,
} from "./db";
import { normalizeVkUrl, refreshDocUrl } from "./vk";

export const VK_CLOUD_DIR = "file:///storage/emulated/0/Pictures/vkCloud";
const VK_CLOUD_PATH = "/storage/emulated/0/Pictures/vkCloud";
const ALBUM_NAME = "vkCloud";
const FILE_SCHEME = "file://";
/** Сколько ждём прогресса скачивания, прежде чем считать его зависшим (S-07). */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

// Сериализует только поиск/создание альбома. createAssetAsync(src, album)
// не перемещает файл, поэтому Android 11+ не показывает подтверждение
// на каждый файл (B-03); мьютекс нужен лишь чтобы не создать два альбома.
const albumMutex = createMutex();

const PHOTO_SET = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);
const VIDEO_SET = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

/** Предел длины имени по UTF-8 байтам: суффикс `_doc...` тоже должен влезть в 255 (B-19). */
const MAX_FILE_NAME_BYTES = 180;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** Обрезает строку по границе символа, не разрывая UTF-8 последовательность. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out;
}

export function getSafeDownloadName(title: string, ext?: string): string {
  const cleanExt = (ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  // Управляющие символы ломают имена, а ведущие точки создают скрытые файлы
  // на Android/Linux (B-19).
  let base = String(title ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  if (!base) base = "file";

  // Если расширение не передали явно — сохраняем то, что уже есть в имени,
  // чтобы обрезка по байтам не съела `.ext` (B-19).
  let effectiveExt = cleanExt;
  if (!effectiveExt) {
    const tail = base.match(/\.([a-z0-9]{1,10})$/i);
    if (tail) effectiveExt = tail[1].toLowerCase();
  }

  const hasExt =
    !!effectiveExt && base.toLowerCase().endsWith(`.${effectiveExt}`);
  const suffix = hasExt
    ? ""
    : effectiveExt
      ? `.${effectiveExt}`
      : "";
  let stem = hasExt
    ? base.slice(0, base.length - (effectiveExt.length + 1))
    : base;

  const maxStemBytes = Math.max(1, MAX_FILE_NAME_BYTES - utf8ByteLength(suffix));
  stem = truncateUtf8(stem, maxStemBytes).trim().replace(/^\.+/, "").trim();
  if (!stem) stem = "file";
  if (utf8ByteLength(stem) > maxStemBytes) {
    stem = truncateUtf8(stem, maxStemBytes) || "file";
  }

  return `${stem}${suffix}`;
}

function toFileUri(uri: string): string {
  if (!uri) return "";
  if (uri.startsWith(FILE_SCHEME)) return uri;
  if (uri.startsWith("/")) return `${FILE_SCHEME}${uri}`;
  return uri;
}

function toLocalPath(uri: string): string {
  if (!uri) return "";
  return uri.startsWith(FILE_SCHEME) ? uri.slice(FILE_SCHEME.length) : uri;
}

function isInsideVkCloud(uri: string): boolean {
  const path = toLocalPath(uri);
  return path === VK_CLOUD_PATH || path.startsWith(`${VK_CLOUD_PATH}/`);
}

function withDocSuffix(fileName: string, docKey: string): string {
  const suffix = `_${docKey.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const idx = fileName.lastIndexOf(".");
  if (idx <= 0) return `${fileName}${suffix}`;
  return `${fileName.slice(0, idx)}${suffix}${fileName.slice(idx)}`;
}


export interface DownloadDocOptions {
  /** doc_key документа: по нему определяется «уже скачано» и ведётся учёт (B-02). */
  docKey?: string;
  onProgress?: (fraction: number) => void;
  registerCancel?: (cancelFn: (() => Promise<void>) | null) => void;
  /** Освежить протухшую ссылку (B-06). Возвращает новый url или null. */
  refreshUrl?: () => Promise<string | null>;
}

export interface CloudDocRef {
  doc_key: string;
  msg_id: number;
  url: string;
  title: string;
  ext: string;
}

export interface DeleteDownloadTarget {
  docKey?: string;
  /** Точный URI локального файла (не имя!). */
  localUri?: string;
}

/** Точная локальная копия ещё существует на устройстве? */
function localCopyExists(row: CloudDownloadRow): boolean {
  const uri = row.local_uri ?? "";
  if (!uri) return false;
  if (!uri.startsWith(FILE_SCHEME)) {
    // iOS ph:// — проверяем хотя бы наличие asset id.
    return !!row.asset_id;
  }
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}

export async function isDocDownloaded(docKey: string): Promise<boolean> {
  if (!docKey) return false;
  const row = await getCloudDownload(docKey);
  if (!row) return false;
  if (localCopyExists(row)) return true;
  // Запись есть, файла нет — чистим «призрак».
  await removeCloudDownload(docKey);
  return false;
}

/**
 * Набор doc_key, чьи точные копии лежат на устройстве.
 * Используется вместо сопоставления по имени файла (B-02).
 */
export async function getDownloadedDocKeys(): Promise<Set<string>> {
  const rows = await getCloudDownloads();
  const keys = new Set<string>();
  const ghosts: string[] = [];
  // Проверяем существование копий пачками, чтобы не блокировать JS-поток
  // синхронными stat() на большой библиотеке.
  await runPool(rows, 16, async (row) => {
    const status = await localCopyStatusAsync(row);
    if (status === "present") {
      keys.add(row.doc_key);
    } else if (status === "missing") {
      ghosts.push(row.doc_key);
    }
    // status === "error": состояние копии неизвестно (ошибка доступа/ФС).
    // Такую запись нельзя считать «призраком» и удалять — иначе при сбое
    // чтения пропадёт учёт скачанного файла (S-08).
  });
  for (const key of ghosts) {
    try {
      await removeCloudDownload(key);
    } catch (error) {
      if (__DEV__) {
        console.warn("removeCloudDownload failed:", error);
      }
    }
  }
  return keys;
}

/** Результат проверки локальной копии: важно отличать «нет файла» от ошибки ФС. */
type LocalCopyStatus = "present" | "missing" | "error";

/**
 * LegacyFS.getInfoAsync возвращает { exists: false }, если файла нет, и
 * бросает исключение только при ошибке доступа/ФС — эти случаи нельзя
 * смешивать (S-08).
 */
async function localCopyStatusAsync(
  row: CloudDownloadRow,
): Promise<LocalCopyStatus> {
  const uri = row.local_uri ?? "";
  if (!uri) return "missing";
  if (!uri.startsWith(FILE_SCHEME)) {
    return row.asset_id ? "present" : "missing";
  }
  try {
    const info = await LegacyFS.getInfoAsync(uri);
    return info.exists ? "present" : "missing";
  } catch (error) {
    if (__DEV__) {
      console.warn("localCopyStatusAsync: не удалось прочитать файл:", error);
    }
    return "error";
  }
}

/** Асинхронная проверка наличия копии (для больших наборов). */
async function localCopyExistsAsync(row: CloudDownloadRow): Promise<boolean> {
  return (await localCopyStatusAsync(row)) === "present";
}

/**
 * Имя файла уникально для документа: при коллизии имён разных документов
 * добавляется doc-суффикс (photo_doc12345_678.jpg). Имя — только для
 * отображения, идентичность определяется doc_key (B-02).
 */
async function resolveDownloadName(
  docKey: string | undefined,
  title: string,
  ext?: string,
): Promise<string> {
  const base = getSafeDownloadName(title, ext);
  if (!docKey) return base;

  const own = await getCloudDownload(docKey);
  if (own?.file_name) return own.file_name;

  const owner = await getCloudDownloadByName(base);
  if (!owner || owner.doc_key === docKey) return base;

  return withDocSuffix(base, docKey);
}


export async function ensureDownloadPermission(): Promise<boolean> {
  const perm = await MediaLibrary.getPermissionsAsync(true);
  if (perm.granted) return true;
  const req = await MediaLibrary.requestPermissionsAsync(true);
  return req.granted;
}

class HttpStatusError extends Error {
  status: number;

  constructor(status: number) {
    super(`HTTP ${status || "unknown"}`);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

function extractHttpStatus(err: unknown): number {
  if (err instanceof HttpStatusError) return err.status;
  const message = String((err as any)?.message ?? err ?? "");
  const match = message.match(/HTTP\s+(\d{3})/i);
  return match ? Number(match[1]) : 0;
}

/**
 * Кладёт медиа в альбом vkCloud без перемещения между альбомами (B-03).
 * На Android 11+ move/addAssetsToAlbum требует подтверждения пользователя
 * на КАЖДЫЙ файл, поэтому используем createAssetAsync(src, album) и
 * createAlbumAsync(name, undefined, false, srcUri).
 */
async function saveMediaToAlbum(
  srcUri: string,
  safeName: string,
): Promise<{ assetId: string | null; localUri: string; fileName: string }> {
  const existing = await MediaLibrary.getAlbumAsync(ALBUM_NAME);
  if (existing) {
    const asset = await MediaLibrary.createAssetAsync(srcUri, existing);
    return {
      assetId: asset.id ?? null,
      localUri: toFileUri(asset.uri),
      fileName: asset.filename || safeName,
    };
  }

  let album: MediaLibrary.Album | null = null;
  try {
    // Альбом создаётся сразу с файлом внутри — без отдельного перемещения.
    album = await MediaLibrary.createAlbumAsync(
      ALBUM_NAME,
      undefined,
      false,
      srcUri,
    );
  } catch {
    album = null;
  }

  if (!album) {
    // Fallback для платформ, где initialAssetLocalUri не поддерживается.
    const asset = await MediaLibrary.createAssetAsync(srcUri);
    await MediaLibrary.createAlbumAsync(ALBUM_NAME, asset, false);
    return {
      assetId: asset.id ?? null,
      localUri: toFileUri(asset.uri),
      fileName: asset.filename || safeName,
    };
  }

  // createAlbumAsync вернул только альбом — находим созданный ассет,
  // чтобы хранить его точный id для удаления строго по нему (B-02).
  try {
    const page = await MediaLibrary.getAssetsAsync({
      album,
      first: 100,
      mediaType: ["photo", "video"],
      sortBy: "creationTime",
    });
    const matches = page.assets
      .filter((a) => a.filename.toLowerCase() === safeName.toLowerCase())
      .sort((a, b) => b.creationTime - a.creationTime);
    const asset = matches[0];
    if (asset) {
      return {
        assetId: asset.id ?? null,
        localUri: toFileUri(asset.uri),
        fileName: asset.filename || safeName,
      };
    }
  } catch {}

  // Ассет не нашли в альбоме, но на Android файл всё равно лежит в
  // Pictures/vkCloud/<name> — сохраняем точный путь, чтобы не потерять учёт.
  const guessUri = `${VK_CLOUD_DIR}/${safeName}`;
  try {
    if (new File(guessUri).exists) {
      return { assetId: null, localUri: guessUri, fileName: safeName };
    }
  } catch {}

  return { assetId: null, localUri: "", fileName: safeName };
}



export async function downloadDocToVkCloud(
  url: string,
  title: string,
  ext?: string,
  options: DownloadDocOptions = {},
): Promise<"downloaded" | "already"> {
  const { docKey, onProgress, registerCancel, refreshUrl } = options;

  // Старые записи в SQLite могли сохранить http:// — на Android это
  // блокируется, поэтому нормализуем перед скачиванием (B-15).
  const safeUrl = normalizeVkUrl(url);

  // Уже скачан именно ЭТОТ документ (сравнение по doc_key, а не по имени).
  if (docKey && (await isDocDownloaded(docKey))) {
    return "already";
  }

  const cleanExt = (ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const isMedia = PHOTO_SET.has(cleanExt) || VIDEO_SET.has(cleanExt);
  let fileName = await resolveDownloadName(docKey, title, ext);

  const destDir = isMedia ? null : new Directory(VK_CLOUD_DIR);
  if (destDir) {
    destDir.create({ intermediates: true, idempotent: true });
    const taken = await getCloudDownloadByName(fileName);
    const nameBusy =
      (taken && taken.doc_key !== docKey) || new File(destDir, fileName).exists;
    if (nameBusy) {
      fileName = withDocSuffix(fileName, docKey ?? String(Date.now()));
    }
  }

  // Временная папка с уникальным именем, внутри — файл с финальным именем:
  // MediaStore на Android получит настоящее имя файла, а не dl_...
  const tmpDirName = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = new Directory(Paths.cache, tmpDirName);
  tmpDir.create({ intermediates: true, idempotent: true });
  const tmpFile = new File(tmpDir, fileName);

  const runDownload = async (
    link: string,
  ): Promise<LegacyFS.FileSystemDownloadResult> => {
    try {
      if (tmpFile.exists) tmpFile.delete();
    } catch {}

    // Watchdog (S-07): 60 с без прогресса и без завершения — загрузка
    // считается зависшей, отменяется и отклоняется с понятной ошибкой.
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let failDownload: ((err: Error) => void) | null = null;
    let finished = false;

    const stopWatchdog = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armWatchdog = () => {
      // Поздний прогресс после завершения/отмены не должен оживлять таймер.
      if (finished) return;
      stopWatchdog();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        failDownload?.(
          new Error("Таймаут скачивания файла: нет прогресса 60 секунд"),
        );
      }, DOWNLOAD_IDLE_TIMEOUT_MS);
    };

    const resumable = LegacyFS.createDownloadResumable(
      link,
      tmpFile.uri,
      {},
      (p) => {
        // Прогресс есть — продлеваем ожидание.
        armWatchdog();
        if (onProgress && p.totalBytesExpectedToWrite > 0) {
          onProgress(
            Math.min(1, p.totalBytesWritten / p.totalBytesExpectedToWrite),
          );
        }
      },
    );

    // Отмена по кнопке «Стоп» гасит и таймер, и саму загрузку, поэтому
    // незавершённый промис отклоняется сразу (S-07).
    const cancel = async () => {
      finished = true;
      stopWatchdog();
      failDownload?.(new Error("Загрузка отменена"));
      try {
        await resumable.cancelAsync();
      } catch {}
    };
    registerCancel?.(cancel);

    const downloadOnce = () =>
      new Promise<Awaited<ReturnType<typeof resumable.downloadAsync>>>(
        (resolve, reject) => {
          let done = false;
          failDownload = (err: Error) => {
            if (done) return;
            done = true;
            finished = true;
            stopWatchdog();
            resumable.cancelAsync().catch(() => {});
            reject(err);
          };
          resumable.downloadAsync().then(
            (res) => {
              if (done) return;
              done = true;
              finished = true;
              stopWatchdog();
              resolve(res);
            },
            (err) => {
              if (done) return;
              done = true;
              finished = true;
              stopWatchdog();
              reject(err);
            },
          );
        },
      );

    armWatchdog();
    let res: Awaited<ReturnType<typeof resumable.downloadAsync>>;
    try {
      res = await downloadOnce();
    } finally {
      finished = true;
      stopWatchdog();
      failDownload = null;
    }

    if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
      throw new HttpStatusError(Number(res?.status ?? 0));
    }
    return res;
  };

  try {
    let res: LegacyFS.FileSystemDownloadResult;
    try {
      res = await runDownload(safeUrl);
    } catch (err) {
      const status = extractHttpStatus(err);
      // Ссылка документа протухла — освежаем и повторяем один раз (B-06).
      if ((status === 403 || status === 404) && refreshUrl) {
        const freshUrl = await refreshUrl();
        if (!freshUrl || freshUrl === safeUrl) throw err;
        res = await runDownload(freshUrl);
      } else {
        throw err;
      }
    }

    let saved: { assetId: string | null; localUri: string; fileName: string };
    if (isMedia) {
      saved = await albumMutex.runExclusive(() =>
        saveMediaToAlbum(res.uri, fileName),
      );
    } else {
      // Не-медиа (архив, PDF и т. п.): MediaLibrary умеет только фото/видео,
      // поэтому копируем файл в Pictures/vkCloud под точным именем.
      // Именно копирование, а не move: tmpDir лежит во внутреннем кэше, а
      // VK_CLOUD_DIR — на внешней памяти, перенос между разделами падает
      // с EXDEV (B-18).
      const dir = new Directory(VK_CLOUD_DIR);
      dir.create({ intermediates: true, idempotent: true });
      const destFile = new File(dir, fileName);
      try {
        if (destFile.exists) destFile.delete();
      } catch {}
      tmpFile.copy(destFile);

      let copiedExists = false;
      try {
        const info = await LegacyFS.getInfoAsync(destFile.uri);
        copiedExists = !!info.exists;
      } catch {
        copiedExists = false;
      }
      if (!copiedExists || !destFile.exists) {
        throw new Error("Не удалось сохранить файл в Pictures/vkCloud");
      }
      saved = { assetId: null, localUri: toFileUri(destFile.uri), fileName };
    }

    if (docKey) {
      try {
        await saveCloudDownload({
          doc_key: docKey,
          local_uri: saved.localUri,
          asset_id: saved.assetId,
          file_name: saved.fileName,
          downloaded_at: Math.floor(Date.now() / 1000),
        });
      } catch (e) {
        if (__DEV__) {
          console.warn("saveCloudDownload failed:", e);
        }
      }
    }

    return "downloaded";
  } finally {
    registerCancel?.(null);
    try {
      if (tmpDir.exists) tmpDir.delete();
    } catch {}
  }
}

/** Скачивание документа облака с авто-обновлением протухшей ссылки (B-06). */
export async function downloadCloudDoc(
  doc: CloudDocRef,
  options: Omit<DownloadDocOptions, "docKey" | "refreshUrl"> = {},
): Promise<"downloaded" | "already"> {
  return downloadDocToVkCloud(doc.url, doc.title, doc.ext, {
    ...options,
    docKey: doc.doc_key,
    refreshUrl: async () => {
      const settings = await loadSettings();
      if (!settings.vkToken || !settings.peerId) return null;
      const fresh = await refreshDocUrl(
        settings.vkToken,
        Number(settings.peerId),
        doc.msg_id,
        doc.doc_key,
      );
      if (fresh) {
        await updateCloudDocUrls([{ docKey: doc.doc_key, url: fresh }]);
      }
      return fresh;
    },
  });
}


/**
 * Удаляет локальные копии строго по doc_key / точному URI (B-02).
 * Никакого сопоставления по имени файла: одноимённых файлов может быть много.
 *
 * Медиа-ассеты удаляются ОДНИМ вызовом MediaLibrary.deleteAssetsAsync:
 * на Android 11+ каждый отдельный вызов показывает системный диалог
 * подтверждения, поэтому поштучный цикл неприемлем (P-02).
 */
export async function deleteDownloaded(
  targets: DeleteDownloadTarget[],
): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;

  // 1. Разбираем цели на точные записи cloud_downloads и «сиротские» пути.
  const rowsByKey = new Map<string, CloudDownloadRow>();
  const orphanUris: string[] = [];
  for (const target of targets) {
    try {
      let row: CloudDownloadRow | null = null;
      if (target.docKey) {
        row = await getCloudDownload(target.docKey);
      } else if (target.localUri) {
        row = await getCloudDownloadByUri(toFileUri(target.localUri));
      }

      if (row) {
        rowsByKey.set(row.doc_key, row);
      } else if (target.localUri && isInsideVkCloud(target.localUri)) {
        // Записи нет (копия скачана прошлой версией приложения), но точный
        // путь внутри Pictures/vkCloud удалять безопасно.
        orphanUris.push(toFileUri(target.localUri));
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }

  const rows = Array.from(rowsByKey.values());

  // 2. Собираем копии, которые ещё лежат на устройстве: все asset_id
  //    уходят в один вызов, не-медиа удаляются по точному пути.
  const existing: CloudDownloadRow[] = [];
  await runPool(rows, 16, async (row) => {
    if (await localCopyExistsAsync(row)) existing.push(row);
  });

  const assetIds = Array.from(
    new Set(existing.map((r) => r.asset_id).filter((id): id is string => !!id)),
  );
  if (assetIds.length) {
    try {
      const removedAll = await MediaLibrary.deleteAssetsAsync(assetIds);
      if (!removedAll) {
        // Не замалчиваем: ниже сверим фактическое состояние каждой строки.
        if (__DEV__) {
          console.warn("deleteAssetsAsync: часть ассетов осталась на устройстве");
        }
      }
    } catch (e) {
      // Отказ в системном диалоге — не успех, проверка состояния ниже.
      if (__DEV__) {
        console.warn("deleteAssetsAsync failed:", e);
      }
    }
  }

  await runPool(
    existing.filter((r) => !r.asset_id),
    16,
    async (row) => {
      if (row.local_uri) deleteExactFile(row.local_uri);
    },
  );

  // 3. Запись учёта живёт, только пока копия реально есть на устройстве:
  //    если пользователь отклонил диалог, строка остаётся и считается ошибкой.
  await runPool(rows, 16, async (row) => {
    if (await localCopyExistsVerifiedAsync(row)) {
      failed++;
      return;
    }
    try {
      await removeCloudDownload(row.doc_key);
      deleted++;
    } catch {
      failed++;
    }
  });

  await runPool(orphanUris, 8, async (uri) => {
    if (await deleteExactFileVerifiedAsync(uri)) deleted++;
    else failed++;
  });

  return { deleted, failed };
}

function deleteExactFile(uri: string): boolean {
  try {
    const file = new File(toFileUri(uri));
    if (file.exists) {
      file.delete();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function fileExistsAsync(uri: string): Promise<boolean> {
  try {
    const info = await LegacyFS.getInfoAsync(toFileUri(uri));
    return info.exists;
  } catch {
    return false;
  }
}

/** Удаляет точный файл и подтверждает, что его больше нет на устройстве. */
async function deleteExactFileVerifiedAsync(uri: string): Promise<boolean> {
  deleteExactFile(uri);
  return !(await fileExistsAsync(uri));
}

/**
 * Копия действительно ещё существует? Для URI вне file:// (iOS ph://) файла
 * по пути нет, поэтому проверяем сам ассет в MediaLibrary — иначе отклонённый
 * пользователем диалог удаления выглядел бы как успех.
 */
async function localCopyExistsVerifiedAsync(
  row: CloudDownloadRow,
): Promise<boolean> {
  const uri = row.local_uri ?? "";
  if (uri && !uri.startsWith(FILE_SCHEME) && row.asset_id) {
    try {
      const info = await MediaLibrary.getAssetInfoAsync(row.asset_id);
      return !!info;
    } catch {
      return false;
    }
  }
  return localCopyExistsAsync(row);
}

const LOCAL_DELETE_PAGE_SIZE = 100;
/** Жёсткий лимит страниц: альбом с тысячами фото не должен вешать UI. */
const LOCAL_DELETE_MAX_PAGES = 50;

function parentFolderName(uri: string): string {
  const path = toLocalPath(toFileUri(uri)).replace(/\/+$/, "");
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(idx + 1) : "";
}

async function canReadMediaLibrary(): Promise<boolean> {
  try {
    // Новых разрешений здесь не запрашиваем: это удаление, а не первый запуск.
    const perm = await MediaLibrary.getPermissionsAsync();
    return !!perm.granted;
  } catch {
    return false;
  }
}

/**
 * Ищет ассеты по точному URI внутри альбома с именем родительской папки.
 * Сопоставление строго по `toFileUri(asset.uri) === toFileUri(uri)`, без имён
 * файлов: одноимённых файлов в альбоме может быть много (B-16).
 */
async function findAssetIdsInAlbum(
  folderName: string,
  wanted: Set<string>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!folderName) return found;

  let album: MediaLibrary.Album | null = null;
  try {
    album = await MediaLibrary.getAlbumAsync(folderName);
  } catch {
    return found;
  }
  if (!album) return found;

  let after: string | null = null;
  for (let page = 0; page < LOCAL_DELETE_MAX_PAGES; page++) {
    let info: MediaLibrary.PagedInfo<MediaLibrary.Asset>;
    try {
      info = await MediaLibrary.getAssetsAsync({
        album,
        first: LOCAL_DELETE_PAGE_SIZE,
        mediaType: ["photo", "video"],
        sortBy: "creationTime",
        ...(after ? { after } : {}),
      });
    } catch {
      break;
    }

    for (const asset of info.assets ?? []) {
      const key = toFileUri(asset.uri);
      if (wanted.has(key) && !found.has(key) && asset.id) {
        found.set(key, asset.id);
      }
    }

    if (found.size >= wanted.size) break;
    if (!info.hasNextPage || !info.endCursor) break;
    after = String(info.endCursor);
  }

  return found;
}

function localFileExists(uri: string): boolean {
  try {
    return new File(toFileUri(uri)).exists;
  } catch {
    return false;
  }
}

/**
 * Удаляет локальные медиа, которые лежат ВНЕ Pictures/vkCloud (B-16).
 * Просто `File.delete()` оставляет битые thumbnail в системной галерее,
 * поэтому сначала пытаемся удалить ассеты через MediaLibrary — одним пакетным
 * вызовом на все найденные ассеты (на Android 11+ каждый отдельный вызов
 * показывает системный диалог). Не найденные в альбомах файлы (и платформы
 * без прав MediaLibrary) удаляются напрямую.
 */
export async function deleteLocalMediaFiles(
  uris: string[],
): Promise<{ deleted: number; failed: number }> {
  const unique = Array.from(
    new Set(
      (uris ?? [])
        .filter((uri): uri is string => typeof uri === "string" && !!uri.trim())
        .map((uri) => toFileUri(uri.trim())),
    ),
  );
  if (!unique.length) return { deleted: 0, failed: 0 };

  // 1. Группируем URI по имени родительской папки = имени альбома.
  const byFolder = new Map<string, Set<string>>();
  for (const uri of unique) {
    const folder = parentFolderName(uri);
    if (!folder) continue;
    const bucket = byFolder.get(folder) ?? new Set<string>();
    bucket.add(uri);
    byFolder.set(folder, bucket);
  }

  // 2. Ищем ассеты в MediaLibrary (только при наличии прав).
  const assetIdByUri = new Map<string, string>();
  if (byFolder.size && (await canReadMediaLibrary())) {
    for (const [folder, wanted] of byFolder) {
      const found = await findAssetIdsInAlbum(folder, wanted);
      for (const [uri, assetId] of found) assetIdByUri.set(uri, assetId);
    }
  }

  // 3. Все найденные ассеты удаляем одним пакетным вызовом.
  const assetIds = Array.from(new Set(assetIdByUri.values()));
  if (assetIds.length) {
    try {
      const removedAll = await MediaLibrary.deleteAssetsAsync(assetIds);
      if (!removedAll && __DEV__) {
        console.warn("deleteLocalMediaFiles: часть ассетов осталась в галерее");
      }
    } catch (error) {
      // Отказ пользователя в системном диалоге — не успех, проверим файлы ниже.
      if (__DEV__) {
        console.warn("deleteLocalMediaFiles deleteAssetsAsync failed:", error);
      }
    }
  }

  // 4. Остальные файлы (не-медиа, не найдены в альбоме, нет прав) — напрямую.
  const rest = unique.filter((uri) => !assetIdByUri.has(uri));
  await runPool(rest, 8, async (uri) => {
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch (error) {
      if (__DEV__) {
        console.warn("deleteLocalMediaFiles file.delete failed:", error);
      }
    }
  });

  // 5. Честный результат — только по фактическому отсутствию файла на диске.
  let deleted = 0;
  let failed = 0;
  await runPool(unique, 8, async (uri) => {
    if (localFileExists(uri)) failed++;
    else deleted++;
  });

  return { deleted, failed };
}
